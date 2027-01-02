/**
 * `DELETE /users/:id?purge=true` — permanently removes an unused (never signed
 * in, unlinked, disabled/pending) user account from Cognito and DynamoDB.
 */
import { Logger, NotFoundException } from '@nestjs/common';
import { UsersService } from './users.service';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'admin-1', email: 'admin@example.test', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const unused = { userId: 'u-dead', cognitoUsername: 'dead@example.test', status: 'pending', globalRole: 'TenantUser', version: 1 };

const account = (over: { status?: string; sub?: string; tenantId?: string } = {}) => ({
  Enabled: true,
  UserStatus: over.status ?? 'FORCE_CHANGE_PASSWORD',
  UserAttributes: [
    { Name: 'sub', Value: over.sub ?? 'u-dead' },
    { Name: 'custom:tenantId', Value: over.tenantId ?? T },
  ],
});

function setup(user: Record<string, unknown> | null, opts: { rows?: Record<string, unknown>[]; cognito?: unknown[]; staff?: unknown } = {}) {
  const reads = [...(opts.cognito ?? [account()])];
  const sent: string[] = [];
  const cognito = {
    send: jest.fn(async (command: { type: string }) => {
      sent.push(command.type);
      if (command.type !== 'AdminGetUserCommand') return {};
      const next = reads.length > 1 ? reads.shift() : reads[0];
      if (next instanceof Error) throw next;
      return next;
    }),
  };
  const ddb = {
    getTableName: () => 'identity',
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(user),
    firstMatch: jest.fn().mockResolvedValue(opts.staff),
    query: jest.fn().mockResolvedValue({ items: opts.rows ?? [], lastEvaluatedKey: undefined }),
    transactWrite: jest.fn().mockResolvedValue(undefined),
  };
  const svc = new UsersService(ddb as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  Object.assign(svc, { cognitoClient: cognito });
  return { svc, sent, ddb };
}

describe('DELETE /users/:id?purge=true', () => {
  beforeEach(() => {
    for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('disables, then deletes the sign-in, and removes the rows with an audit row in one write', async () => {
    const s = setup(unused, { rows: [{ entityKey: 'USER#u-dead#ROLE#sch-1', role: 'Teacher' }] });
    await s.svc.purgeUser('u-dead', ctx);

    expect(s.sent).toEqual(['AdminGetUserCommand', 'AdminDisableUserCommand', 'AdminGetUserCommand', 'AdminDeleteUserCommand']);
    const [, items] = s.ddb.transactWrite.mock.calls[0];
    expect(items.slice(0, 2).map((i: any) => i.Delete.Key.entityKey)).toEqual(['USER#u-dead', 'USER#u-dead#ROLE#sch-1']);
    expect(items[2].Put.Item).toMatchObject({ entityType: 'PEOPLE_AUDIT', action: 'USER_PURGED' });
  });

  it('finishes a retry when the sign-in account is already gone', async () => {
    const s = setup(unused, { cognito: [Object.assign(new Error('gone'), { name: 'UserNotFoundException' })] });
    await s.svc.purgeUser('u-dead', ctx);
    expect(s.ddb.transactWrite).toHaveBeenCalled();
  });

  it.each([
    ['has set a password', account({ status: 'CONFIRMED' }), 'USER_ALREADY_SIGNED_IN'],
    ['is another person', account({ sub: 'someone-else' }), 'USER_LOGIN_MISMATCH'],
    ['is another workspace', account({ tenantId: 'tenant-2' }), 'USER_LOGIN_MISMATCH'],
  ])('deletes nothing when the sign-in account %s', async (_name, found, code) => {
    const s = setup(unused, { cognito: [found] });
    await expect(s.svc.purgeUser('u-dead', ctx)).rejects.toMatchObject({ response: { code } });
    expect(s.sent).not.toContain('AdminDeleteUserCommand');
    expect(s.ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('enables the account again when a sign-in finished before the disable', async () => {
    const s = setup(unused, { cognito: [account(), account({ status: 'CONFIRMED' })] });
    await expect(s.svc.purgeUser('u-dead', ctx)).rejects.toMatchObject({ response: { code: 'USER_ALREADY_SIGNED_IN' } });
    expect(s.sent).toEqual(['AdminGetUserCommand', 'AdminDisableUserCommand', 'AdminGetUserCommand', 'AdminEnableUserCommand']);
  });

  it.each([
    ['signed in', { lastLoginAt: '2026-12-01T00:00:00.000Z' }, {}, 'USER_ALREADY_SIGNED_IN'],
    ['active', { status: 'active' }, {}, 'USER_ACTIVE'],
    ['linked to staff', { staffId: 's1' }, {}, 'USER_LINKED_TO_STAFF'],
    ['named by a staff row', {}, { staff: { staffId: 's1' } }, 'USER_LINKED_TO_STAFF'],
    ['a student login', { studentLoginFor: 'stu-1' }, {}, 'USER_HAS_PORTAL_ACCESS'],
    ['a parent', {}, { rows: [{ entityKey: 'USER#u-dead#ROLE#sch-1', role: 'Parent' }] }, 'USER_HAS_PORTAL_ACCESS'],
  ])('refuses a user who is %s', async (_name, over, opts, code) => {
    const s = setup({ ...unused, ...over }, opts);
    await expect(s.svc.purgeUser('u-dead', ctx)).rejects.toMatchObject({ response: { code } });
    expect(s.sent).toEqual([]);
  });

  it('is 404 for an unknown user', async () => {
    await expect(setup(null).svc.purgeUser('missing', ctx)).rejects.toBeInstanceOf(NotFoundException);
  });
});
