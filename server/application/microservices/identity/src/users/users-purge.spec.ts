/**
 * `DELETE /users/:id?purge=true` — permanently removes an unused (never signed
 * in, unlinked, disabled/pending) user account from Cognito and DynamoDB.
 */
import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { AdminDeleteUserCommand } from '@aws-sdk/client-cognito-identity-provider';
import { UsersService } from './users.service';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'admin-1', email: 'admin@example.test', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

function setup(user: Record<string, unknown> | null, childKeys: string[] = []) {
  const cognito = { send: jest.fn().mockResolvedValue({}) };
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(user),
    query: jest.fn().mockResolvedValue({ items: childKeys.map((entityKey) => ({ entityKey })), lastEvaluatedKey: undefined }),
    deleteItem: jest.fn().mockResolvedValue(undefined),
  };
  const peopleAudit = { record: jest.fn().mockResolvedValue(undefined) };
  const svc = new UsersService(
    ddb as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  Object.assign(svc, { peopleAudit, cognitoClient: cognito });
  return { svc, cognito, ddb, peopleAudit };
}

describe('DELETE /users/:id?purge=true', () => {
  beforeEach(() => {
    for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('purges an unused, unlinked, disabled/pending user from Cognito and DynamoDB', async () => {
    const s = setup(
      { userId: 'u-dead', email: 'dead@example.test', cognitoUsername: 'dead@example.test', status: 'pending', globalRole: 'TenantUser' },
      ['USER#u-dead#ROLE#sch-1', 'USER#u-dead#INVITE#1'],
    );
    await s.svc.purgeUser('u-dead', ctx);

    expect(s.cognito.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'AdminDeleteUserCommand', params: expect.objectContaining({ Username: 'dead@example.test' }) }));
    expect(s.ddb.deleteItem.mock.calls.map((c) => c[2])).toEqual([
      'USER#u-dead#ROLE#sch-1',
      'USER#u-dead#INVITE#1',
      'USER#u-dead',
    ]);
    expect(s.peopleAudit.record).toHaveBeenCalledTimes(1);
  });

  it('ignores UserNotFoundException from Cognito when purging', async () => {
    const s = setup({ userId: 'u-dead', email: 'dead@example.test', cognitoUsername: 'dead@example.test', status: 'inactive', globalRole: 'TenantUser' });
    s.cognito.send.mockRejectedValueOnce(Object.assign(new Error('not found'), { name: 'UserNotFoundException' }));
    await expect(s.svc.purgeUser('u-dead', ctx)).resolves.toBeUndefined();
    expect(s.ddb.deleteItem).toHaveBeenCalledWith(expect.anything(), T, 'USER#u-dead');
  });

  it('refuses missing, signed-in, active, or staff-linked users', async () => {
    await expect(setup(null).svc.purgeUser('missing', ctx)).rejects.toBeInstanceOf(NotFoundException);

    await expect(
      setup({ userId: 'u1', status: 'inactive', lastLoginAt: '2026-12-01T00:00:00.000Z', globalRole: 'TenantUser' }).svc.purgeUser('u1', ctx),
    ).rejects.toMatchObject({ response: { code: 'USER_ALREADY_SIGNED_IN' } });

    await expect(
      setup({ userId: 'u1', status: 'active', globalRole: 'TenantUser' }).svc.purgeUser('u1', ctx),
    ).rejects.toMatchObject({ response: { code: 'USER_ACTIVE' } });

    await expect(
      setup({ userId: 'u1', status: 'inactive', staffId: 's1', globalRole: 'TenantUser' }).svc.purgeUser('u1', ctx),
    ).rejects.toMatchObject({ response: { code: 'USER_LINKED_TO_STAFF' } });
  });
});
