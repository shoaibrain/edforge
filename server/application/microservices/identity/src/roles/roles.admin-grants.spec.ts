/**
 * CORE-4.B03 (LC-05): TenantAdmin / Principal role writes record
 * `source: 'admin'` grants under flag `grantsWrite`, and at `on` take
 * role/roles[] from the grants, so an admin change keeps a guardian's Parent.
 */
import { RolesService } from './roles.service';
import { MemoryRoleTable } from './memory-role-table.fixture';
import type { RoleAssignment, RoleGrant } from '../common/entities/role-assignment.entity';

const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const S = 'bbbbbbbb-0000-4000-8000-000000000001';
const U = 'user-1';
const KEY = `USER#${U}#ROLE#${S}`;
const AT = '2026-01-01T00:00:00.000Z';
const admin = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const guardian: RoleGrant = { role: 'Parent', source: 'guardian', sourceId: 'link-1', grantedBy: 'admin-0', grantedAt: AT };
const staffTeacher: RoleGrant = { role: 'Teacher', source: 'staff', sourceId: 'staff-1', grantedBy: 'admin-0', grantedAt: AT };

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
  const events = { publishSchoolRoleChanged: jest.fn().mockResolvedValue(undefined) };
  return { table, roles: new RolesService(table as never, events as never), row: () => table.row(T, KEY) };
}

const state = (r: RoleAssignment) => ({
  isActive: r.isActive,
  role: r.role,
  roles: r.roles,
  grants: (r.grants ?? []).map((g) => `${g.role}:${g.source}`).sort(),
});

afterEach(() => withFlag(undefined));

describe('admin role writes, grantsWrite off (CORE-4.B03)', () => {
  it('assign, change and deactivate write as before, with no grants', async () => {
    withFlag('off');
    const { roles, row } = setup();
    await roles.assignRole(U, { schoolId: S, role: 'Teacher' }, admin);
    await roles.changeRole(U, S, { newRole: 'Counselor' }, admin);
    expect(state(row())).toEqual({ isActive: true, role: 'Counselor', roles: ['Counselor'], grants: [] });
    expect(row().grants).toBeUndefined();
    await roles.deactivateRole(U, S, { reason: 'left' }, admin);
    expect(row().grants).toBeUndefined();
  });
});

describe('admin role writes, grantsWrite dual (CORE-4.B03)', () => {
  beforeEach(() => withFlag('dual'));

  it('a new assignment carries an admin grant', async () => {
    const { roles, row } = setup();
    await roles.assignRole(U, { schoolId: S, role: 'Teacher' }, admin);
    expect(row().grants).toEqual([expect.objectContaining({ role: 'Teacher', source: 'admin', grantedBy: 'admin-1' })]);
  });

  it('adding a role to a legacy row keeps the legacy role as a grant beside the admin one', async () => {
    const { roles, row } = setup({});
    await roles.assignRole(U, { schoolId: S, role: 'Parent' }, admin);
    expect(state(row())).toEqual({ isActive: true, role: 'Teacher', roles: ['Teacher', 'Parent'], grants: ['Parent:admin', 'Teacher:legacy'] });
  });

  it('deactivation and the expired-role cleanup clear the grants', async () => {
    const { roles, row, table } = setup({ grants: [staffTeacher, guardian], roles: ['Teacher', 'Parent'] });
    await roles.deactivateRole(U, S, { reason: 'left' }, admin);
    expect(row()).toMatchObject({ isActive: false, grants: [] });

    table.rows.set(`${T}|${KEY}`, { ...row(), isActive: true, grants: [staffTeacher], expiresAt: '2020-01-01T00:00:00.000Z' });
    await roles.cleanupExpiredRoles(admin);
    expect(row()).toMatchObject({ isActive: false, grants: [], deactivationReason: 'expired' });
  });
});

describe('admin role writes, grantsWrite on (CORE-4.B03)', () => {
  beforeEach(() => withFlag('on'));

  it('adding a role keeps the staff grant and adds an admin one', async () => {
    const { roles, row } = setup({ grants: [staffTeacher] });
    await roles.assignRole(U, { schoolId: S, role: 'Counselor' }, admin);
    expect(state(row())).toEqual({ isActive: true, role: 'Teacher', roles: ['Teacher', 'Counselor'], grants: ['Counselor:admin', 'Teacher:staff'] });
  });

  it('a role change replaces the old primary role\'s grant, and a guardian\'s Parent stays', async () => {
    const { roles, row } = setup({ roles: ['Teacher', 'Parent'], grants: [staffTeacher, guardian] });
    await roles.changeRole(U, S, { newRole: 'Staff' }, admin);
    expect(state(row())).toEqual({ isActive: true, role: 'Staff', roles: ['Staff', 'Parent'], grants: ['Parent:guardian', 'Staff:admin'] });
    expect(row().previousRole).toBe('Teacher');
  });

  it('updateRole with a new role does the same; with only a department it leaves roles and grants alone', async () => {
    const { roles, row } = setup({ roles: ['Teacher', 'Parent'], grants: [staffTeacher, guardian] });
    await roles.updateRole(U, S, { departmentId: 'd1' }, admin);
    expect(state(row())).toEqual({ isActive: true, role: 'Teacher', roles: ['Teacher', 'Parent'], grants: ['Parent:guardian', 'Teacher:staff'] });
    await roles.updateRole(U, S, { role: 'Accountant' }, admin);
    expect(state(row())).toEqual({ isActive: true, role: 'Accountant', roles: ['Accountant', 'Parent'], grants: ['Accountant:admin', 'Parent:guardian'] });
  });

  it('re-assigning on an emptied row that still holds a guardian grant brings both back', async () => {
    const { roles, row } = setup({ isActive: false, grants: [guardian] });
    await roles.assignRole(U, { schoolId: S, role: 'Teacher' }, admin);
    expect(state(row())).toEqual({ isActive: true, role: 'Teacher', roles: ['Teacher', 'Parent'], grants: ['Parent:guardian', 'Teacher:admin'] });
  });

  it('reactivating through updateRole re-grants the row\'s role from the admin', async () => {
    const { roles, row } = setup({ isActive: false });
    await roles.updateRole(U, S, { isActive: true }, admin);
    expect(state(row())).toEqual({ isActive: true, role: 'Teacher', roles: ['Teacher'], grants: ['Teacher:admin'] });
  });

  it('an admin deactivation ends every grant at the school', async () => {
    const { roles, row } = setup({ roles: ['Teacher', 'Parent'], grants: [staffTeacher, guardian] });
    await roles.deactivateRole(U, S, { reason: 'left' }, admin);
    expect(row()).toMatchObject({ isActive: false, grants: [] });
  });
});
