/**
 * CORE-13.B05 (LC-05) — collapsed role rows get back the grants their
 * sources justify (staff assignment, guardian link, student login), keep
 * their other grants, and an inactive row is left alone. Dry run by default,
 * idempotent, counts only.
 */
import { derivedGrants, dynamoRoleStore, planGrantRepair, readTargets, runGrantRepair, summarize, exitCode, type RoleStore, type Sources } from './core-role-grant-repair';
import { findCollapsedGrants, findStaleRoles } from './identity-roles-consistency';

const T = 'tenant-1';
const NOW = new Date('2026-11-17T00:00:00Z');
const target = { userId: 'u1', schoolId: 'S' };
const src = (over: Partial<Sources> = {}): Sources => ({
  staff: [{ staffId: 'st1', userId: 'u1', employmentStatus: 'active' }],
  assignments: [{ staffId: 'st1', schoolId: 'S', role: 'teacher', assignmentStatus: 'active' }],
  links: [{ userId: 'u1', studentId: 'kid1', schoolId: 'S' }],
  students: [],
  ...over,
});
// The LC-05 victim: a Teacher made Parent-only by a guardian link, before grants.
const collapsed = (over: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: 'USER#u1#ROLE#S', entityType: 'ROLE_ASSIGNMENT', userId: 'u1', schoolId: 'S', role: 'Parent', roles: ['Teacher'],
  isActive: true, assignedBy: 'a', assignedAt: '2026-01-01T00:00:00.000Z', version: 4, ...over,
}) as never;

describe('role grant repair (CORE-13.B05)', () => {
  it('derives staff, guardian and student grants from their sources only', () => {
    const grants = derivedGrants(target, src({
      staff: [{ staffId: 'st1', userId: 'u1', employmentStatus: 'active' }, { staffId: 'st2', userId: 'u1', employmentStatus: 'terminated' }],
      assignments: [
        { staffId: 'st1', schoolId: 'S', role: 'teacher', assignmentStatus: 'active' },
        { staffId: 'st1', schoolId: 'OTHER', role: 'teacher', assignmentStatus: 'active' },
        { staffId: 'st2', schoolId: 'S', role: 'principal', assignmentStatus: 'active' },
      ],
      students: [{ studentId: 'me', primarySchoolId: 'S', portalUserId: 'u1', status: 'active' }, { studentId: 'old', primarySchoolId: 'S', portalUserId: 'u1', status: 'withdrawn' }],
    }), NOW.toISOString());
    expect(grants.map((g) => `${g.role}/${g.source}/${g.sourceId}`).sort()).toEqual(['Parent/guardian/kid1', 'Student/student/me', 'Teacher/staff/st1']);
  });

  it('the collapsed Teacher-Parent row gets both roles back; the result passes both consistency reports', () => {
    const plan = planGrantRepair(collapsed(), target, src(), NOW);
    expect(plan).toMatchObject({ outcome: 'repair', role: 'Teacher', roles: ['Teacher', 'Parent'] });
    if (plan.outcome !== 'repair') throw new Error('expected a repair');
    const repaired = { tenantId: T, userId: 'u1', schoolId: 'S', role: plan.role, roles: plan.roles, isActive: true, grants: plan.grants };
    expect(findStaleRoles([repaired])).toEqual([]);
    expect(findCollapsedGrants([repaired])).toEqual([]);
  });

  it('keeps admin grants, and a legacy grant only for a role nothing else grants', () => {
    const row = collapsed({
      role: 'Counselor', roles: ['Counselor'],
      grants: [
        { role: 'Counselor', source: 'admin', grantedBy: 'a', grantedAt: 't' },
        { role: 'Librarian', source: 'legacy', grantedBy: 'a', grantedAt: 't' },
        { role: 'Teacher', source: 'legacy', grantedBy: 'a', grantedAt: 't' },
      ],
    });
    const plan = planGrantRepair(row, target, src({ links: [] }), NOW);
    if (plan.outcome !== 'repair') throw new Error('expected a repair');
    expect(plan.grants.map((g) => `${g.role}/${g.source}`).sort()).toEqual(['Counselor/admin', 'Librarian/legacy', 'Teacher/staff']);
  });

  it('an inactive row, a missing row and an already-right row are left alone; a repaired row repairs to itself', () => {
    expect(planGrantRepair(collapsed({ isActive: false }), target, src(), NOW).outcome).toBe('inactive');
    expect(planGrantRepair(undefined, target, src(), NOW).outcome).toBe('missing');
    const first = planGrantRepair(collapsed(), target, src(), NOW);
    if (first.outcome !== 'repair') throw new Error('expected a repair');
    const again = planGrantRepair(collapsed({ role: first.role, roles: first.roles, grants: first.grants }), target, src(), NOW);
    expect(again.outcome).toBe('unchanged');
  });

  it('dry run writes nothing; apply writes; counts carry no identifiers', async () => {
    const writes: string[] = [];
    const store: RoleStore = { load: async (t) => (t.userId === 'boom' ? Promise.reject(new Error('x')) : collapsed()), write: async (t) => { writes.push(t.userId); } };
    const dry = await runGrantRepair([target, { userId: 'boom', schoolId: 'S' }], src(), false, store, NOW);
    expect(writes).toEqual([]);
    expect(dry).toMatchObject({ rows: 2, repaired: 1, failed: 1, grantsAdded: { 'Parent/guardian': 1, 'Teacher/staff': 1 } });
    expect(exitCode(dry, false)).toBe(1);
    const wet = await runGrantRepair([target], src(), true, store, NOW);
    expect(writes).toEqual(['u1']);
    expect(exitCode(wet, true)).toBe(0);
    expect(summarize(wet, true).join('\n')).not.toMatch(/u1|kid1|st1/);
  });

  it('reads the (user, school) pairs of either report once each, refusing another tenant', () => {
    const stale = ['tenantId,userId,schoolId,role,roles,isActive', `${T},u1,S,Parent,Teacher,true`, `${T},u1,S,Parent,Teacher,true`].join('\n');
    expect(readTargets(stale, T)).toEqual({ targets: [{ userId: 'u1', schoolId: 'S' }], rows: 2 });
    const grants = ['tenantId,userId,schoolId,isActive,roles,grantRoles', `other,u1,S,true,Teacher,Parent`].join('\n');
    expect(() => readTargets(grants, T)).toThrow('another tenant');
  });
});

describe('dynamoRoleStore (CORE-DEPLOY-11)', () => {
  it('writes the reserved word roles through an attribute name', async () => {
    const send = jest.fn().mockResolvedValue({});
    await dynamoRoleStore({ send } as never, 'table', 'tenant-a').write(
      { userId: 'u1', schoolId: 's1' },
      { version: 2 } as never,
      { outcome: 'repair', grants: [], role: 'Teacher', roles: ['Teacher', 'Parent'] },
    );
    const input = send.mock.calls[0][0].input;
    expect(input.UpdateExpression).toContain('#roles = :roles');
    expect(input.UpdateExpression).not.toMatch(/(^|[ ,])roles =/);
    expect(input.ExpressionAttributeNames['#roles']).toBe('roles');
  });
});
