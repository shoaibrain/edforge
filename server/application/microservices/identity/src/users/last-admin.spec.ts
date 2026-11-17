/**
 * CORE-8.B05 (LC-12) — demoting, disabling or deleting a TenantAdmin needs
 * another TenantAdmin who can sign in to remain, counted over every page of
 * users; an admin who is pending, disabled or never signed in does not
 * count. Nobody does it to their own account.
 */
import { ConflictException, Logger } from '@nestjs/common';
import { UsersService } from './users.service';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
const user = (userId: string, over: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: `USER#${userId}`, entityType: 'USER', userId, cognitoUsername: `${userId}@example.test`, email: `${userId}@example.test`,
  globalRole: 'TenantAdmin', status: 'active', lastLoginAt: '2026-11-01T00:00:00.000Z', version: 1, ...over,
});

/** A table of users read 2 to a page, so the count has to page. */
function build(rows: Array<Record<string, unknown>>) {
  const byKey = new Map(rows.map((r) => [String(r.entityKey), r]));
  const cursor = (n: number) => Buffer.from(JSON.stringify({ n })).toString('base64');
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => byKey.get(key) ?? null),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string, _f: string, values: Record<string, unknown>, _n: unknown, _l: unknown, start?: { n: number }) => {
      const matching = rows.filter((r) => String(r.entityKey).startsWith(prefix) && (!values[':role'] || r.globalRole === values[':role']));
      const i = start?.n ?? 0;
      const more = i + 2 < matching.length;
      return { items: matching.slice(i, i + 2), lastEvaluatedKey: more ? cursor(i + 2) : undefined, hasMore: more };
    }),
    updateItem: jest.fn(async () => ({})),
  };
  const svc = new UsersService(ddb as never, noop as never, { invalidateAllUserSessions: jest.fn().mockResolvedValue({ revokedCount: 0 }) } as never, noop as never, noop as never, noop as never, noop as never);
  const send = jest.fn().mockResolvedValue({});
  Object.assign(svc, { cognitoClient: { send }, peopleAudit: { record: jest.fn() } });
  return { svc, ddb, send };
}

const actions = [
  ['demote', (svc: UsersService, id: string) => svc.changeGlobalRole(id, 'TenantUser', ctx)],
  ['disable', (svc: UsersService, id: string) => svc.updateUser(id, { status: 'inactive' } as never, ctx)],
  ['suspend', (svc: UsersService, id: string) => svc.updateUser(id, { status: 'suspended' } as never, ctx)],
  ['delete', (svc: UsersService, id: string) => svc.deleteUser(id, ctx)],
] as const;

describe('last-admin protection (CORE-8.B05)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it.each(actions)('%s the last admin who can sign in → 409 LAST_TENANT_ADMIN, nothing changes (other admins only pending or disabled, across pages)', async (_n, act) => {
    const { svc, send, ddb } = build([
      user('target'),
      user('teacher', { globalRole: 'TenantUser' }),
      user('invited-admin', { status: 'pending', lastLoginAt: undefined }),
      user('disabled-admin', { status: 'inactive' }),
      user('admin-1', { globalRole: 'TenantUser' }),
    ]);
    const err = await act(svc, 'target').catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'LAST_TENANT_ADMIN' });
    expect(send).not.toHaveBeenCalled();
    expect(ddb.updateItem).not.toHaveBeenCalled();
    expect(ddb.query.mock.calls.length).toBeGreaterThan(1);
  });

  it.each(actions)('%s is allowed while another active admin remains, even on a later page', async (_n, act) => {
    const { svc, send } = build([user('target'), user('invited', { status: 'pending', lastLoginAt: undefined }), user('x', { globalRole: 'TenantUser' }), user('other-admin')]);
    await act(svc, 'target');
    expect(send).toHaveBeenCalled();
  });

  it.each([actions[1], actions[3]])('%s your own account → 409 SELF_DEACTIVATION_FORBIDDEN', async (_n, act) => {
    const { svc, send } = build([user('admin-1'), user('other-admin')]);
    const err = await act(svc, 'admin-1').catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'SELF_DEACTIVATION_FORBIDDEN' });
    expect(send).not.toHaveBeenCalled();
  });

  it('a non-admin is disabled without counting admins', async () => {
    const { svc, ddb } = build([user('teacher', { globalRole: 'TenantUser' })]);
    await svc.updateUser('teacher', { status: 'inactive' } as never, ctx);
    expect(ddb.query).not.toHaveBeenCalled();
  });

  it('a profile edit of the last admin is not blocked', async () => {
    const { svc } = build([user('target')]);
    await expect(svc.updateUser('target', { firstName: 'New' } as never, ctx)).resolves.toBeDefined();
  });
});
