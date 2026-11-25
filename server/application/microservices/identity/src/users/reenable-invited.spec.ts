/**
 * #1544 (W1C-1.10): Enable on an account that never signed in stores
 * `pending`, so it reads as invited and Resend works. Cognito is enabled
 * either way; it is only read for the user's status.
 */
import { Logger } from '@nestjs/common';
import { UsersService } from './users.service';

const ctx = { tenantId: 't', userId: 'admin', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

function build(row: Record<string, unknown>, cognitoStatus: string | Error) {
  const user = { tenantId: 't', entityKey: 'USER#u1', entityType: 'USER', userId: 'u1', cognitoUsername: 'u1', email: 'u1@x.test', globalRole: 'TenantUser', version: 1, ...row };
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(user),
    query: jest.fn().mockResolvedValue({ items: [] }),
    updateItem: jest.fn(async () => ({ ...user })),
  };
  const send = jest.fn(async (cmd: { type: string }) => {
    if (cmd.type !== 'AdminGetUserCommand') return {};
    if (cognitoStatus instanceof Error) throw cognitoStatus;
    return { Enabled: false, UserStatus: cognitoStatus };
  });
  const auth = { invalidateAllUserSessions: jest.fn().mockResolvedValue({ revokedCount: 0 }) };
  const svc = new UsersService(ddb as never, noop as never, auth as never, noop as never, noop as never, noop as never, noop as never);
  Object.assign(svc, { cognitoClient: { send }, userPoolId: 'pool', peopleAudit: { record: jest.fn() } });
  const stored = () => (ddb.updateItem.mock.calls[0] as unknown[])[4] as Record<string, unknown>;
  const commands = () => send.mock.calls.map(([c]) => c.type);
  return { svc, stored, commands };
}

describe('Enable keeps an invited account invited (#1544)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('never signed in, Cognito FORCE_CHANGE_PASSWORD: stores pending and enables in Cognito', async () => {
    const { svc, stored, commands } = build({ status: 'inactive' }, 'FORCE_CHANGE_PASSWORD');
    await svc.updateUser('u1', { status: 'active' } as never, ctx);
    expect(stored()[':status']).toBe('pending');
    expect(commands()).toContain('AdminEnableUserCommand');
  });

  it('never signed in and Cognito unreadable: still pending', async () => {
    const { svc, stored } = build({ status: 'inactive' }, Object.assign(new Error('x'), { name: 'ThrottlingException' }));
    await svc.updateUser('u1', { status: 'active' } as never, ctx);
    expect(stored()[':status']).toBe('pending');
  });

  it('has signed in: stores active', async () => {
    const { svc, stored } = build({ status: 'inactive', lastLoginAt: '2026-10-01T00:00:00.000Z' }, 'CONFIRMED');
    await svc.updateUser('u1', { status: 'active' } as never, ctx);
    expect(stored()[':status']).toBe('active');
  });

  it('Cognito already CONFIRMED with no recorded sign-in: stores active', async () => {
    const { svc, stored } = build({ status: 'inactive' }, 'CONFIRMED');
    await svc.updateUser('u1', { status: 'active' } as never, ctx);
    expect(stored()[':status']).toBe('active');
  });

  it('disabling is unchanged', async () => {
    const { svc, stored } = build({ status: 'pending' }, 'FORCE_CHANGE_PASSWORD');
    await svc.updateUser('u1', { status: 'inactive' } as never, ctx);
    expect(stored()[':status']).toBe('inactive');
  });
});
