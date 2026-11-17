/**
 * CORE-8.B09 (UX-07, UX-09) — `GET /users`: each user with their live
 * roles per school, `mfaEnabled` and a required account status; the
 * account-status filter applied on the server; the school filter reads
 * every page and matches any role a row holds.
 */
import { userListPageSchema } from '@aibrains/shared-types';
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
