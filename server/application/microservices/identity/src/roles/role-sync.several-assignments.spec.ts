/** Several assignments at one school give the most senior role, whatever order they sync in. */
import { RoleSyncService } from './role-sync.service';

const S = 'bbbbbbbb-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'admin', jwtToken: 'j' } as never;
const assignment = (role: string, assignmentStatus = 'active', schoolId = S) => ({ entityType: 'STAFF_ASSIGNMENT', schoolId, role, assignmentStatus });

function setup(assignments: ReturnType<typeof assignment>[]) {
  let row: Record<string, unknown> | null = null;
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    query: jest.fn(async () => ({ items: assignments })),
    getItem: jest.fn(async () => row),
    putItem: jest.fn(async (_c: unknown, item: Record<string, unknown>) => { if (item.entityType === 'ROLE_ASSIGNMENT') row = item; }),
    updateItem: jest.fn(async (_c: unknown, _t: string, _k: string, expression: string, values: Record<string, unknown>) => {
      if (expression.startsWith('SET #role')) row = { ...row, role: values[':role'], roles: values[':roles'], grants: values[':grants'], isActive: true };
      else if (expression.startsWith('SET isActive')) row = { ...row, isActive: false, grants: values[':grants'] };
    }),
  };
  return { svc: new RoleSyncService(ddb as never), role: () => (row?.isActive === false ? undefined : row?.role) };
}
const PAIRS = [['admin_staff', 'contractor', 'Staff'], ['principal', 'librarian', 'Principal'], ['teacher', 'librarian', 'Teacher'], ['librarian', 'it_staff', 'Librarian']] as const;

describe('role from several assignments', () => {
  it.each(PAIRS)('%s with %s is %s in either order', async (a, b, expected) => {
    for (const order of [[a, b], [b, a]]) {
      const { svc, role } = setup([assignment(a), assignment(b)]);
      for (const r of order) await svc.syncRoleAssignment('u', S, r, ctx, 'staff-1');
      expect(role()).toBe(expected);
    }
  });

  it('ignores ended assignments and other schools', async () => {
    const { svc, role } = setup([assignment('librarian'), assignment('principal', 'ended'), assignment('teacher', 'active', 'other')]);
    await svc.syncRoleAssignment('u', S, 'librarian', ctx, 'staff-1');
    expect(role()).toBe('Librarian');
  });

  it.each([
    ['librarian', 'admin_staff', 'Staff'],
    ['admin_staff', 'librarian', 'Librarian'],
  ] as const)('ending %s leaves the role of %s', async (ended, left, expected) => {
    const rows = [assignment(ended), assignment(left)];
    const { svc, role } = setup(rows);
    await svc.syncRoleAssignment('u', S, ended, ctx, 'staff-1');
    rows[0].assignmentStatus = 'ended';
    await svc.endStaffAssignmentRole('u', S, 'staff-1', ctx);
    expect(role()).toBe(expected);
  });

  it('ending the only assignment ends the role', async () => {
    const rows = [assignment('librarian')];
    const { svc, role } = setup(rows);
    await svc.syncRoleAssignment('u', S, 'librarian', ctx, 'staff-1');
    rows[0].assignmentStatus = 'ended';
    await svc.endStaffAssignmentRole('u', S, 'staff-1', ctx);
    expect(role()).toBeUndefined();
  });
});
