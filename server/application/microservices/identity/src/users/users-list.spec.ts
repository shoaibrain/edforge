/**
 * CORE-8.B09 (UX-07, UX-09) — `GET /users`: each user with their live
 * roles per school, `mfaEnabled` and a required account status; the
 * account-status filter applied on the server; the school filter reads
 * every page and matches any role a row holds.
 */
import { accountStatusSchema, userListPageSchema, userSummarySchema } from '@aibrains/shared-types';
import { createAccessHarness, PERSONAS, roleTable } from '../../../../test/access-harness';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

const T = 'tenant-a';
const ctx = { tenantId: T, userId: 'admin', jwtToken: 'jwt' } as never;
const NOW = new Date().toISOString();
const old = new Date(Date.now() - 20 * 86_400_000).toISOString();

const user = (id: string, over: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: `USER#${id}`, entityType: 'USER', userId: id, firstName: 'F', lastName: id, email: `${id}@example.test`,
  globalRole: 'TenantUser', status: 'active', mfaEnabled: false, createdAt: NOW, updatedAt: NOW, ...over,
});
const role = (userId: string, schoolId: string, roles: string[], over: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: `USER#${userId}#ROLE#${schoolId}`, entityType: 'ROLE_ASSIGNMENT', userId, schoolId, role: roles[0], roles, isActive: true, ...over,
});

const USERS = [
  user('active', { mfaEnabled: true, lastLoginAt: NOW }),
  user('invited', { status: 'pending', lastInvitedAt: NOW }),
  user('expired', { status: 'pending', createdAt: old }),
  user('off', { status: 'inactive' }),
];
const ROLES = [
  role('active', 's1', ['Teacher', 'Parent']),
  role('active', 's2', ['Teacher']),
  role('invited', 's1', ['Parent']),
  role('off', 's1', ['Teacher'], { expiresAt: old }),
];

function build() {
  const query = jest.fn(async (_c: unknown, _t: string, prefix: string) => {
    if (prefix === 'USER#') return { items: USERS, hasMore: false };
    const userId = prefix.split('#')[1];
    return { items: ROLES.filter((r) => r.userId === userId), hasMore: false };
  });
  const queryGSI = jest.fn()
    .mockResolvedValueOnce({ items: ROLES.filter((r) => r.schoolId === 's1').slice(0, 1), hasMore: true, lastEvaluatedKey: Buffer.from(JSON.stringify({ k: 1 })).toString('base64') })
    .mockResolvedValueOnce({ items: ROLES.filter((r) => r.schoolId === 's1').slice(1), hasMore: false });
  const getItem = jest.fn(async (_c: unknown, _t: string, key: string) => USERS.find((u) => u.entityKey === key) ?? null);
  const ddb = { getClient: jest.fn().mockResolvedValue({}), query, queryGSI, getItem };
  return { svc: new (UsersService as any)(ddb, {}, {}, {}, {}, {}, {}) as UsersService, query, queryGSI };
}
const ids = (r: { items: Array<{ userId: string }> }) => r.items.map((u) => u.userId);

describe('GET /users (CORE-8.B09)', () => {
  it('every user carries school roles (live, unexpired), mfaEnabled and an account status; the page parses (contract)', async () => {
    const { svc } = build();
    const page = await svc.listUsersPage({ limit: 50 }, ctx);
    expect(userListPageSchema.parse(page)).toBeTruthy();
    const byId = Object.fromEntries(page.items.map((u) => [u.userId, u]));
    expect(byId.active).toMatchObject({ mfaEnabled: true, accountStatus: 'active', schoolRoles: [{ schoolId: 's1', roles: ['Teacher', 'Parent'] }, { schoolId: 's2', roles: ['Teacher'] }] });
    expect(byId.invited).toMatchObject({ accountStatus: 'invited', schoolRoles: [{ schoolId: 's1', roles: ['Parent'] }] });
    expect(byId.expired).toMatchObject({ accountStatus: 'expired', schoolRoles: [] });
    expect(byId.off).toMatchObject({ accountStatus: 'disabled', schoolRoles: [] });
  });

  it.each([
    ['invited', ['invited']],
    ['expired', ['expired']],
    ['active', ['active']],
    ['disabled', ['off']],
  ] as const)('accountStatus=%s is applied on the server', async (accountStatus, expected) => {
    const { svc } = build();
    expect(ids(await svc.listUsersPage({ limit: 50, accountStatus }, ctx))).toEqual(expected);
  });

  it('the school filter reads every page and matches any role a row holds (Parent on a Teacher row)', async () => {
    const { svc, queryGSI } = build();
    const page = await svc.listUsersPage({ limit: 50, schoolId: 's1', role: 'Parent' }, ctx);
    expect(queryGSI).toHaveBeenCalledTimes(2);
    expect(ids(page).sort()).toEqual(['active', 'invited']);
  });
});

describe('GET /users/summary (#1551)', () => {
  const cursor = (n: number) => Buffer.from(JSON.stringify({ n })).toString('base64');

  it('counts every user the list holds by the account status its filter matches; each count equals that filtered list', async () => {
    const { svc } = build();
    const summary = await svc.summary(ctx);
    expect(userSummarySchema.parse(summary)).toEqual({ total: 4, invited: 1, expired: 1, active: 1, disabled: 1 });
    for (const accountStatus of accountStatusSchema.options) {
      expect((await svc.listUsersPage({ limit: 50, accountStatus }, ctx)).items).toHaveLength(summary[accountStatus]);
    }
  });

  it('reads every page of the population (past 500 users), and never asks Cognito', async () => {
    const many = Array.from({ length: 1234 }, (_, i) => user(`u${i}`, [
      { status: 'pending', lastInvitedAt: NOW },
      { status: 'pending', createdAt: old },
      { status: 'suspended' },
      { lastLoginAt: NOW },
    ][i % 4]));
    const query = jest.fn(async (_c: unknown, _t: string, _p: string, _f: string, _v: unknown, _n: unknown, _l: unknown, startKey?: { n: number }) => {
      const from = startKey?.n ?? 0;
      const next = from + 300 < many.length ? cursor(from + 300) : undefined;
      return { items: many.slice(from, from + 300), lastEvaluatedKey: next, hasMore: !!next };
    });
    const svc = new (UsersService as any)({ getClient: jest.fn().mockResolvedValue({}), query }, {}, {}, {}, {}, {}, {}) as UsersService;
    const cognito = jest.spyOn(svc as any, 'cognitoState');

    await expect(svc.summary(ctx)).resolves.toEqual({ total: 1234, invited: 309, expired: 309, disabled: 308, active: 308 });
    expect(query).toHaveBeenCalledTimes(5);
    expect(query).toHaveBeenNthCalledWith(1, {}, T, 'USER#', 'entityType = :type', { ':type': 'USER' }, undefined, undefined, undefined);
    expect(query).toHaveBeenNthCalledWith(5, {}, T, 'USER#', 'entityType = :type', { ':type': 'USER' }, undefined, undefined, { n: 1200 });
    expect(cognito).not.toHaveBeenCalled();
  });

  it('an invitation older than its validity counts as expired, a disabled row as disabled whatever else it holds', async () => {
    const rows = [
      user('lapsed', { status: 'pending', lastInvitedAt: old }),
      user('reinvited', { status: 'pending', createdAt: old, lastInvitedAt: NOW }),
      user('locked', { status: 'locked', lastLoginAt: NOW }),
      user('inactive', { status: 'inactive' }),
    ];
    const query = jest.fn().mockResolvedValue({ items: rows, hasMore: false });
    const svc = new (UsersService as any)({ getClient: jest.fn().mockResolvedValue({}), query }, {}, {}, {}, {}, {}, {}) as UsersService;
    await expect(svc.summary(ctx)).resolves.toEqual({ total: 4, invited: 1, expired: 1, active: 0, disabled: 2 });
  });

  it('role table: GET /users is TenantAdmin only', async () => {
    const expected = Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' ? 'allow' : 403]));
    const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
    expect(await roleTable(h, { controller: UsersController, handler: UsersController.prototype.listUsers }, async () => undefined)).toEqual(expected);
  });

  describe('the summary route checks its own roles (the presence view is open to any signed-in user)', () => {
    const usersService = { summary: jest.fn().mockResolvedValue({ total: 1 }), presence: jest.fn().mockResolvedValue({ items: [] }) };
    const controller = new (UsersController as any)(usersService, {}, {}) as UsersController;
    const call = (globalRole: string, view?: string, userIds?: string) =>
      controller.getUsersSummary(view, userIds, { tenantId: 't', userId: 'u', globalRole } as never, { headers: {} } as never);

    it('the counts are TenantAdmin only', async () => {
      await expect(call('TenantUser')).rejects.toThrow('Requires one of: TenantAdmin');
      await expect(call('TenantAdmin')).resolves.toEqual({ total: 1 });
    });

    it('?view=presence goes to the scoped read for everyone, flagging admins', async () => {
      await call('TenantUser', 'presence');
      expect(usersService.presence).toHaveBeenLastCalledWith(expect.anything(), false, undefined);
      await call('TenantAdmin', 'presence');
      expect(usersService.presence).toHaveBeenLastCalledWith(expect.anything(), true, undefined);
    });

    it('?userIds= is split, de-duplicated and passed on, and more than 200 are refused', async () => {
      await call('TenantUser', 'presence', 'a, b,a,,c');
      expect(usersService.presence).toHaveBeenLastCalledWith(expect.anything(), false, ['a', 'b', 'c']);
      const many = Array.from({ length: 201 }, (_, i) => `u${i}`).join(',');
      await expect(call('TenantUser', 'presence', many)).rejects.toMatchObject({ response: { code: 'TOO_MANY_USER_IDS' } });
    });

    it('any other view is refused', async () => {
      await expect(call('TenantAdmin', 'bogus')).rejects.toThrow('Use ?view=presence');
    });
  });
});
