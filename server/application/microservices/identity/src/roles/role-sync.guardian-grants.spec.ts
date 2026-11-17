/**
 * CORE-4.B04 (LC-05): parent and student provisioning write `guardian` and
 * `student` grants under flag `grantsWrite`. At `on`, a Teacher granted Parent
 * keeps Teacher, and a Parent+Teacher whose employment ends keeps Parent.
 */
import { RoleSyncService } from './role-sync.service';
import { MemoryRoleTable } from './memory-role-table.fixture';
import type { RoleAssignment } from '../common/entities/role-assignment.entity';

const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const S = 'bbbbbbbb-0000-4000-8000-000000000001';
const U = 'user-1';
const KEY = `USER#${U}#ROLE#${S}`;
const AT = '2026-01-01T00:00:00.000Z';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { grantsWrite: mode } });
};

function setup(seed?: Partial<RoleAssignment>) {
  const table = new MemoryRoleTable();
  if (seed) {
    table.rows.set(`${T}|${KEY}`, {
      tenantId: T, entityKey: KEY, entityType: 'ROLE_ASSIGNMENT', userId: U, schoolId: S,
      role: 'Teacher', roles: ['Teacher'], isActive: true, assignedAt: AT, assignedBy: 'admin-0', version: 1, ...seed,
    });
  }
  return { sync: new RoleSyncService(table as never), row: () => table.row(T, KEY) };
}

const state = (r: RoleAssignment) => ({
  isActive: r.isActive,
  role: r.role,
  roles: r.roles,
  grants: (r.grants ?? []).map((g) => `${g.role}:${g.source}${g.sourceId ? `:${g.sourceId}` : ''}`).sort(),
});

afterEach(() => withFlag(undefined));

describe('guardian and student grants, grantsWrite on (CORE-4.B04)', () => {
  beforeEach(() => withFlag('on'));

  it('a Teacher granted parent access keeps Teacher', async () => {
    const { sync, row } = setup();
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-1');
    expect(state(row())).toEqual({
      isActive: true, role: 'Teacher', roles: ['Teacher', 'Parent'],
      grants: ['Parent:guardian:student-1', 'Teacher:staff:staff-1'],
    });
  });

  it('a Parent+Teacher whose employment ends keeps Parent', async () => {
    const { sync, row } = setup();
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-1');
    await sync.deactivateAllRoleAssignments(U, 'employment_terminated', ctx);
    expect(state(row())).toEqual({ isActive: true, role: 'Parent', roles: ['Parent'], grants: ['Parent:guardian:student-1'] });
  });

  it('a guardian of two children holds one grant per child; repeating a child changes nothing', async () => {
    const { sync, row } = setup();
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-1');
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-2');
    const before = structuredClone(row());
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-1');
    expect(row()).toEqual(before);
    expect(state(row())).toEqual({ isActive: true, role: 'Parent', roles: ['Parent'], grants: ['Parent:guardian:student-1', 'Parent:guardian:student-2'] });
  });

  it('a guardian grant replaces a legacy Parent and leaves a legacy Teacher', async () => {
    const { sync, row } = setup({ role: 'Teacher', roles: ['Teacher', 'Parent'] });
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-1');
    expect(state(row()).grants).toEqual(['Parent:guardian:student-1', 'Teacher:legacy']);
  });

  it('a student row holds one Student grant; re-provisioning replaces it', async () => {
    const { sync, row } = setup();
    await sync.assignSchoolRole(U, S, 'Student', ctx, 'student-1');
    await sync.assignSchoolRole(U, S, 'Student', ctx, 'student-9');
    expect(state(row())).toEqual({ isActive: true, role: 'Student', roles: ['Student'], grants: ['Student:student:student-9'] });
  });
});

describe('guardian and student grants, grantsWrite dual and off (CORE-4.B04)', () => {
  it('dual: the old write still replaces Teacher with Parent; grants record both', async () => {
    withFlag('dual');
    const { sync, row } = setup();
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-1');
    expect(state(row())).toEqual({
      isActive: true, role: 'Parent', roles: ['Teacher'],
      grants: ['Parent:guardian:student-1', 'Teacher:staff:staff-1'],
    });
  });

  it('off: no grants are written', async () => {
    withFlag('off');
    const { sync, row } = setup();
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-1');
    expect(row()).toMatchObject({ role: 'Parent', isActive: true });
    expect(row().grants).toBeUndefined();
  });
});
