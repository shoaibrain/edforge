/**
 * CORE-4.B01 (LC-05): role rows carry grants[]; rows written before grants
 * read as `legacy` grants, and every existing response field reads as before.
 */
import { effectiveGrants, type RoleAssignment } from '../common/entities/role-assignment.entity';
import { RolesService } from './roles.service';

const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const S = 'bbbbbbbb-0000-4000-8000-000000000001';
const AT = '2026-01-01T00:00:00.000Z';

function row(over: Partial<RoleAssignment>): RoleAssignment {
  return {
    tenantId: T, entityKey: `USER#u1#ROLE#${S}`, entityType: 'ROLE_ASSIGNMENT', userId: 'u1', schoolId: S,
    role: 'Teacher', assignedAt: AT, assignedBy: 'admin-1', isActive: true,
    createdAt: AT, createdBy: 'admin-1', updatedAt: AT, updatedBy: 'admin-1', version: 1,
    ...over,
  } as RoleAssignment;
}

describe('effectiveGrants (CORE-4.B01)', () => {
  it('a row with only `role` reads as one legacy grant', () => {
    expect(effectiveGrants(row({}))).toEqual([{ role: 'Teacher', source: 'legacy', grantedBy: 'admin-1', grantedAt: AT }]);
  });

  it('a multi-role row reads as one legacy grant per role', () => {
    expect(effectiveGrants(row({ role: 'Principal', roles: ['Principal', 'Teacher'] })).map((g) => g.role)).toEqual(['Principal', 'Teacher']);
  });

  it('a stale roles[] that lacks `role` grants nothing beyond `role`, as effectiveSchoolRoles reads it', () => {
    expect(effectiveGrants(row({ role: 'Teacher', roles: ['Principal'] })).map((g) => g.role)).toEqual(['Teacher']);
  });

  it('a row that has grants reads them as stored', () => {
    const grants = [
      { role: 'Teacher' as const, source: 'staff' as const, sourceId: 'staff-1', grantedBy: 'admin-1', grantedAt: AT },
      { role: 'Parent' as const, source: 'guardian' as const, grantedBy: 'admin-2', grantedAt: AT },
    ];
    expect(effectiveGrants(row({ roles: ['Teacher', 'Parent'], grants }))).toBe(grants);
  });
});

describe('GET /users/:id/roles reads old rows identically (CORE-4.B01)', () => {
  function service(items: RoleAssignment[]) {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue({ userId: 'u1', globalRole: 'TenantUser' }),
      query: jest.fn().mockResolvedValue({ items, hasMore: false }),
    };
    return new RolesService(ddb as never, {} as never);
  }
  const ctx = { tenantId: T, userId: 'u1', email: '', globalRole: 'TenantUser', jwtToken: 'j' } as never;

  it('every existing field is unchanged; grants are added', async () => {
    const legacy = row({ role: 'Principal', roles: ['Principal', 'Teacher'], departmentId: 'd1', expiresAt: '2099-01-01T00:00:00.000Z' });
    const [got] = (await service([legacy]).getUserRoles('u1', ctx)).schoolRoles;
    const { grants, ...rest } = got;
    expect(rest).toEqual({
      userId: 'u1', schoolId: S, role: 'Principal', roles: ['Principal', 'Teacher'], departmentId: 'd1',
      permissionOverrides: undefined, isActive: true, assignedAt: AT, assignedBy: 'admin-1', expiresAt: '2099-01-01T00:00:00.000Z',
    });
    expect(grants).toEqual([
      { role: 'Principal', source: 'legacy', grantedBy: 'admin-1', grantedAt: AT },
      { role: 'Teacher', source: 'legacy', grantedBy: 'admin-1', grantedAt: AT },
    ]);
  });
});
