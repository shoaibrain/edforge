/**
 * CORE-4.B06 (DATA-11): GET /users/me/permissions returns, per school, every
 * role held and the union of what they allow, and keeps `schoolPermissions`
 * for one release.
 */
import { RolesService, resolveRowPermissions } from './roles.service';
import { PERMISSION_REGISTRY } from '../common/constants/permission-registry';
import { DEFAULT_ROLE_PERMISSIONS, type RoleAssignment } from '../common/entities/role-assignment.entity';
import { matchesPermission } from '../common/utils/permission-matcher';

const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const S1 = 'bbbbbbbb-0000-4000-8000-000000000001';
const S2 = 'bbbbbbbb-0000-4000-8000-000000000002';
const ctx = (globalRole = 'TenantUser') => ({ tenantId: T, userId: 'u1', email: '', globalRole, jwtToken: 'j' }) as never;

function row(schoolId: string, over: Partial<RoleAssignment>): RoleAssignment {
  return {
    tenantId: T, entityKey: `USER#u1#ROLE#${schoolId}`, entityType: 'ROLE_ASSIGNMENT', userId: 'u1', schoolId,
    role: 'Teacher', isActive: true, assignedAt: 't', assignedBy: 'a', createdAt: 't', createdBy: 'a', updatedAt: 't', updatedBy: 'a', version: 1,
    ...over,
  } as RoleAssignment;
}

function service(rows: RoleAssignment[]) {
  const byKey = new Map(rows.map((r) => [r.entityKey, r]));
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    query: jest.fn().mockResolvedValue({ items: rows, hasMore: false }),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => byKey.get(key) ?? null),
  };
  return new RolesService(ddb as never, {} as never);
}

const allows = (role: string, resource: string, action: string) =>
  (DEFAULT_ROLE_PERMISSIONS as Record<string, string[]>)[role].some((p) => matchesPermission(p, resource, action));

describe('GET /users/me/permissions (CORE-4.B06)', () => {
  it('a Teacher+Parent gets both roles, most senior first, and the union of their defaults', async () => {
    const got = await service([row(S1, { role: 'Teacher', roles: ['Parent', 'Teacher'] })]).getUserPermissions('u1', ctx());
    const [school] = got.schools;
    expect(school.roles).toEqual(['Teacher', 'Parent']);
    for (const { resource, actions } of PERMISSION_REGISTRY) {
      for (const action of actions) {
        const either = allows('Teacher', resource, action) || allows('Parent', resource, action);
        expect([`${resource}:${action}`, school.permissions.includes(`${resource}:${action}`)]).toEqual([`${resource}:${action}`, either]);
      }
    }
  });

  it('one entry per school; the old shape is still there with the primary role', async () => {
    const got = await service([row(S1, { role: 'Principal' }), row(S2, { role: 'Parent' })]).getUserPermissions('u1', ctx());
    expect(got.schools.map((s) => [s.schoolId, s.roles])).toEqual([[S1, ['Principal']], [S2, ['Parent']]]);
    expect(got.schoolPermissions.map((s) => [s.schoolId, s.role])).toEqual([[S1, 'Principal'], [S2, 'Parent']]);
  });

  it('a deny override removes a permission every role grants; an allow override adds one', async () => {
    const perms = resolveRowPermissions(row(S1, {
      role: 'Teacher',
      permissionOverrides: [
        { resource: 'students', action: 'view', effect: 'deny' },
        { resource: 'billing', action: 'view', effect: 'allow' },
      ],
    }));
    expect(perms).not.toContain('students:view');
    expect(perms).toContain('billing:view');
  });

  it('TenantAdmin is full access with no school list', async () => {
    expect(await service([]).getUserPermissions('u1', ctx('TenantAdmin'))).toEqual({
      userId: 'u1', globalRole: 'TenantAdmin', isFullAccess: true, schools: [], schoolPermissions: [],
    });
  });

  it('agrees with checkPermission on every registry permission, overrides included', async () => {
    const r = row(S1, {
      role: 'Principal', roles: ['Principal', 'Teacher'],
      permissionOverrides: [{ resource: 'grades', action: '*' as never, effect: 'deny' }, { resource: 'billing', action: 'manage', effect: 'allow' }],
    });
    const svc = service([r]);
    const listed = new Set(resolveRowPermissions(r));
    for (const { resource, actions } of PERMISSION_REGISTRY) {
      for (const action of actions) {
        const { allowed } = await svc.checkPermission({ resource, action: action as never, schoolId: S1 }, ctx());
        expect([`${resource}:${action}`, listed.has(`${resource}:${action}`)]).toEqual([`${resource}:${action}`, allowed]);
      }
    }
  });
});
