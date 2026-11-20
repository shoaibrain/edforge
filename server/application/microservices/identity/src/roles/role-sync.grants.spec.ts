/**
 * CORE-4.B02 (LC-05): role sync derives role/roles[] from the grants, so
 * ending a staff assignment leaves a guardian's Parent role. The
 * `grantsWrite` flag that staged it was removed in CORE-5.B99.
 */
import { RoleSyncService } from './role-sync.service';
import { MemoryRoleTable } from './memory-role-table.fixture';
import type { RoleAssignment, RoleGrant } from '../common/entities/role-assignment.entity';

const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const S = 'bbbbbbbb-0000-4000-8000-000000000001';
const U = 'user-1';
const KEY = `USER#${U}#ROLE#${S}`;
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

class MemoryTable extends MemoryRoleTable {
  row(): RoleAssignment {
    return super.row(T, KEY);
  }
}

const AT = '2026-01-01T00:00:00.000Z';
const guardian: RoleGrant = { role: 'Parent', source: 'guardian', sourceId: 'link-1', grantedBy: 'admin-0', grantedAt: AT };

function seed(table: MemoryTable, over: Partial<RoleAssignment>) {
  table.rows.set(`${T}|${KEY}`, {
    tenantId: T, entityKey: KEY, entityType: 'ROLE_ASSIGNMENT', userId: U, schoolId: S,
    role: 'Parent', roles: ['Parent'], isActive: true, assignedAt: AT, assignedBy: 'admin-0', version: 1, ...over,
  });
}

const state = (r: RoleAssignment) => ({
  isActive: r.isActive,
  role: r.role,
  roles: r.roles,
  grants: (r.grants ?? []).map((g) => `${g.role}:${g.source}`).sort(),
});

describe('role sync from grants (CORE-4.B02)', () => {
  it('a Parent who becomes a Teacher keeps Parent; Teacher is primary', async () => {
    const table = new MemoryTable();
    seed(table, { grants: [guardian] });
    await new RoleSyncService(table as never).syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    expect(state(table.row())).toEqual({ isActive: true, role: 'Teacher', roles: ['Teacher', 'Parent'], grants: ['Parent:guardian', 'Teacher:staff'] });
    expect(table.row().gsi3sk).toContain('Teacher');
  });

  it('ending employment leaves [Parent]; the row stays active', async () => {
    const table = new MemoryTable();
    seed(table, { grants: [guardian] });
    const sync = new RoleSyncService(table as never);
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    await sync.deactivateAllRoleAssignments(U, 'employment_terminated', ctx);
    expect(state(table.row())).toEqual({ isActive: true, role: 'Parent', roles: ['Parent'], grants: ['Parent:guardian'] });
    expect(table.row().previousRole).toBe('Teacher');
  });

  it('ending the last grant deactivates the row with the reason', async () => {
    const table = new MemoryTable();
    const sync = new RoleSyncService(table as never);
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    await sync.deactivateRoleAssignment(U, S, 'staff_assignment_ended', ctx);
    expect(table.row()).toMatchObject({ isActive: false, deactivationReason: 'staff_assignment_ended', grants: [] });
  });

  it('a legacy staff role is replaced by the staff sync (a demotion demotes); a legacy Parent is kept', async () => {
    const table = new MemoryTable();
    seed(table, { role: 'Principal', roles: ['Principal', 'Parent'] });
    await new RoleSyncService(table as never).syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    expect(state(table.row())).toEqual({ isActive: true, role: 'Teacher', roles: ['Teacher', 'Parent'], grants: ['Parent:legacy', 'Teacher:staff'] });
  });

  it('a repeated sync is a no-op that keeps the original grant date', async () => {
    const table = new MemoryTable();
    const sync = new RoleSyncService(table as never);
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    const before = structuredClone(table.row());
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    expect(table.row()).toEqual(before);
  });

  it('re-hiring after the row was emptied reactivates it without reviving the old role', async () => {
    const table = new MemoryTable();
    const sync = new RoleSyncService(table as never);
    await sync.syncRoleAssignment(U, S, 'principal', ctx, 'staff-1');
    await sync.deactivateRoleAssignment(U, S, 'staff_assignment_ended', ctx);
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    expect(state(table.row())).toEqual({ isActive: true, role: 'Teacher', roles: ['Teacher'], grants: ['Teacher:staff'] });
    expect(table.row()).toMatchObject({ reactivatedFrom: 'Principal', deactivatedAt: null });
  });

  it('a row without a version attribute still updates', async () => {
    const table = new MemoryTable();
    seed(table, { grants: [guardian], version: undefined });
    await new RoleSyncService(table as never).syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    expect(table.row()).toMatchObject({ role: 'Teacher', version: 1 });
  });
});

describe('the grantsWrite flag is gone (CORE-5.B99)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('a leftover off or dual value changes nothing: the row is still written from its grants', async () => {
    for (const mode of ['off', 'dual']) {
      process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { grantsWrite: mode } });
      const table = new MemoryTable();
      seed(table, { grants: [guardian] });
      await new RoleSyncService(table as never).syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
      expect(state(table.row())).toEqual({ isActive: true, role: 'Teacher', roles: ['Teacher', 'Parent'], grants: ['Parent:guardian', 'Teacher:staff'] });
    }
  });
});
