/**
 * CORE-9.B01 (SEC-10) — with `sessionRevoke` on, suspending, deactivating or
 * deleting a user ends their access now: every session row revoked (all
 * pages), Cognito global sign-out, an ACCESS_REVOKED audit row. Off, those
 * paths only disable the account as before. A role change revokes sessions
 * either way.
 */
import { Logger } from '@nestjs/common';
import { UsersService } from './users.service';
import { AuthService } from '../auth/auth.service';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
const flagOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { sessionRevoke: 'on' } }); };
const target = { tenantId: T, entityKey: 'USER#u1', entityType: 'USER', userId: 'u1', cognitoUsername: 'u1@example.test', email: 'u1@example.test', globalRole: 'TenantUser', status: 'active', version: 1 };

function build() {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(target),
    query: jest.fn().mockResolvedValue({ items: [] }),
    updateItem: jest.fn(async () => ({ ...target })),
  };
  const auth = { invalidateAllUserSessions: jest.fn().mockResolvedValue({ revokedCount: 2 }) };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const svc = new UsersService(ddb as never, noop as never, auth as never, noop as never, noop as never, noop as never, noop as never);
  Object.assign(svc, { cognitoClient: { send: jest.fn().mockResolvedValue({}) }, peopleAudit: audit });
  return { svc, auth, audit };
}

describe('revokeAccess (CORE-9.B01)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });

  it.each([
    ['suspend', (s: UsersService) => s.updateUser('u1', { status: 'suspended' } as never, ctx), 'user_suspended'],
    ['deactivate', (s: UsersService) => s.updateUser('u1', { status: 'inactive' } as never, ctx), 'user_inactive'],
    ['delete', (s: UsersService) => s.deleteUser('u1', ctx), 'user_deleted'],
  ] as const)('flag on, %s: sessions revoked, Cognito signs the user out, an ACCESS_REVOKED row', async (_n, act, reason) => {
    flagOn();
    const { svc, auth, audit } = build();
    await act(svc);
    expect(auth.invalidateAllUserSessions).toHaveBeenCalledWith(T, 'u1', 'u1@example.test', reason);
    expect(audit.record).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'ACCESS_REVOKED', reason, after: { sessionsRevoked: 2 } }));
  });

  it.each([
    ['suspend', (s: UsersService) => s.updateUser('u1', { status: 'suspended' } as never, ctx)],
    ['delete', (s: UsersService) => s.deleteUser('u1', ctx)],
  ] as const)('flag off, %s: the account is disabled as before and no session is touched', async (_n, act) => {
    const { svc, auth } = build();
    await act(svc);
    expect(auth.invalidateAllUserSessions).not.toHaveBeenCalled();
  });

  it('re-enabling or editing a profile never revokes', async () => {
    flagOn();
    const { svc, auth } = build();
    await svc.updateUser('u1', { status: 'active' } as never, ctx);
    await svc.updateUser('u1', { firstName: 'New' } as never, ctx);
    expect(auth.invalidateAllUserSessions).not.toHaveBeenCalled();
  });

  it('a role change revokes sessions whatever the flag says', async () => {
    const { svc, auth } = build();
    await svc.changeGlobalRole('u1', 'TenantAdmin', ctx);
    expect(auth.invalidateAllUserSessions).toHaveBeenCalledTimes(1);
  });
});

describe('invalidateAllUserSessions reads every page (CORE-9.B01)', () => {
  it('revokes the active sessions on every page, then signs the user out of Cognito', async () => {
    const cursor = Buffer.from(JSON.stringify({ k: 1 })).toString('base64');
    const ddb = {
      getSystemClient: () => ({}),
      query: jest.fn()
        .mockResolvedValueOnce({ items: [{ entityKey: 'SESSION#a' }], lastEvaluatedKey: cursor })
        .mockResolvedValueOnce({ items: [{ entityKey: 'SESSION#b' }, { entityKey: 'SESSION#c' }] }),
      updateItem: jest.fn().mockResolvedValue({}),
    };
    const svc = new AuthService(ddb as never, {} as never, {} as never);
    const send = jest.fn().mockResolvedValue({});
    Object.assign(svc, { cognitoClient: { send }, userPoolId: 'pool-1' });
    await expect(svc.invalidateAllUserSessions(T, 'u1', 'u1@example.test', 'test')).resolves.toEqual({ revokedCount: 3 });
    expect(ddb.query.mock.calls[1][7]).toEqual({ k: 1 });
    expect(ddb.updateItem.mock.calls.map((c) => c[2])).toEqual(['SESSION#a', 'SESSION#b', 'SESSION#c']);
    expect(send.mock.calls[0][0].params ?? send.mock.calls[0][0].input).toEqual({ UserPoolId: 'pool-1', Username: 'u1@example.test' });
  });
});
