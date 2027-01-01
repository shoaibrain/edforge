/**
 * CORE-6.B03 (LC-01, LC-02) — the lifecycle command runs the plan over the
 * staff cases: the open assignments end, only staff roles go (a guardian's
 * Parent stays), the status is written last and only from the status the
 * plan was made from, a failure before it leaves the old status so the
 * request can be repeated, and rehire restores no role.
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { LifecycleTable } from './staff-lifecycle-table.fixture';
import { RoleSyncService } from '../roles/role-sync.service';
import { StaffLifecycleService } from './staff-lifecycle.service';

const T = 'tenant-1';
const STAFF = 'staff-1';
const U = 'user-1';
const admin = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const NOW = new Date('2026-11-17T10:00:00Z');

function setup(opts: { status?: string; userId?: string | null; grants?: Array<{ schoolId: string; role: string; source: string; sourceId?: string }>; embedded?: Array<{ schoolId: string; role: string; endDate?: string }> } = {}) {
  const table = new LifecycleTable();
  const userId = opts.userId === null ? undefined : opts.userId ?? U;
  table.rows.set(`${T}|STAFF#${STAFF}`, {
    tenantId: T, entityKey: `STAFF#${STAFF}`, entityType: 'STAFF', staffId: STAFF, firstName: 'Asha', lastSurname: 'Rai',
    employmentStatus: opts.status ?? 'active', status: opts.status && ['terminated', 'resigned', 'retired'].includes(opts.status) ? 'inactive' : 'active',
    ...(opts.status === 'terminated' && { terminationDate: '2026-01-01', terminationReason: 'left' }),
    userId, schoolAssignments: opts.embedded ?? [], version: 1,
  });
  table.rows.set(`${T}|STAFF#${STAFF}#ASSIGN#as-1`, { tenantId: T, entityKey: `STAFF#${STAFF}#ASSIGN#as-1`, entityType: 'STAFF_ASSIGNMENT', assignmentId: 'as-1', schoolId: 'A', role: 'Teacher', assignmentStatus: 'active' });
  if (userId) {
    table.rows.set(`${T}|USER#${userId}`, { tenantId: T, entityKey: `USER#${userId}`, entityType: 'USER', userId, globalRole: 'TenantUser' });
    const bySchool = new Map<string, Array<{ role: string; source: string; sourceId?: string }>>();
    for (const g of opts.grants ?? [{ schoolId: 'A', role: 'Teacher', source: 'staff' }]) bySchool.set(g.schoolId, [...(bySchool.get(g.schoolId) ?? []), g]);
    for (const [schoolId, gs] of bySchool) {
      const roles = gs.map((g) => g.role);
      table.rows.set(`${T}|USER#${userId}#ROLE#${schoolId}`, {
        tenantId: T, entityKey: `USER#${userId}#ROLE#${schoolId}`, entityType: 'ROLE_ASSIGNMENT', userId, schoolId, role: roles[0], roles, isActive: true,
        grants: gs.map((g) => ({ role: g.role, source: g.source, ...(g.sourceId && { sourceId: g.sourceId }), grantedBy: 'a', grantedAt: '2026-01-01T00:00:00.000Z' })), version: 1,
      });
    }
  }
  const roleSync = new RoleSyncService(table as never);
  const assignments = {
    endAssignment: jest.fn(async (staffId: string, id: string, endDate: string) => {
      const key = `${T}|STAFF#${staffId}#ASSIGN#${id}`;
      const row = table.rows.get(key)!;
      if (row.assignmentStatus === 'ended') throw new BadRequestException('Assignment is already ended');
      table.rows.set(key, { ...row, assignmentStatus: 'ended', endDate });
    }),
  };
  const events = { publish: jest.fn().mockResolvedValue(undefined) };
  const svc = new StaffLifecycleService(table as never, roleSync, assignments as never, undefined, events as never);
  const rowsLike = (prefix: string) => [...table.rows.values()].filter((r) => String(r.entityKey).startsWith(prefix));
  const staff = () => table.rows.get(`${T}|STAFF#${STAFF}`)!;
  const role = (schoolId: string) => table.rows.get(`${T}|USER#${U}#ROLE#${schoolId}`);
  const assignment = () => table.rows.get(`${T}|STAFF#${STAFF}#ASSIGN#as-1`)!;
  return { svc, table, roleSync, assignments, events, staff, role, assignment, rowsLike };
}

const dto = (employmentStatus: string, effectiveDate = '2026-11-17', reason?: string) => ({ employmentStatus, effectiveDate, ...(reason && { reason }) }) as never;

describe('staff lifecycle execution (CORE-6.B03)', () => {
  it('Teacher: the assignment ends, the staff role goes and the row deactivates, then the status is written', async () => {
    const { svc, staff, role, assignment, events, rowsLike } = setup();
    await svc.execute(STAFF, dto('terminated', '2026-11-17', 'contract ended'), admin, NOW);
    expect(assignment()).toMatchObject({ assignmentStatus: 'ended', endDate: '2026-11-17' });
    expect(role('A')).toMatchObject({ isActive: false });
    expect(staff()).toMatchObject({ employmentStatus: 'terminated', status: 'inactive', terminationDate: '2026-11-17', terminationReason: 'contract ended', version: 2 });
    expect(rowsLike(`STAFF#${STAFF}#EMPHIST#`)).toHaveLength(1);
    expect(events.publish).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'StaffStatusChanged', previousStatus: 'active', newStatus: 'terminated' }));
  });

  it('Teacher+Parent: only the staff role goes; Parent keeps the row active', async () => {
    const { svc, role } = setup({ grants: [{ schoolId: 'A', role: 'Teacher', source: 'staff' }, { schoolId: 'A', role: 'Parent', source: 'guardian', sourceId: 'child-1' }] });
    await svc.execute(STAFF, dto('resigned'), admin, NOW);
    expect(role('A')).toMatchObject({ isActive: true, role: 'Parent', roles: ['Parent'] });
  });

  it('an admin-granted staff role at another school goes too; a legacy embedded assignment with no row ends in the status write', async () => {
    const { svc, role, staff } = setup({
      grants: [{ schoolId: 'A', role: 'Teacher', source: 'staff' }, { schoolId: 'B', role: 'Counselor', source: 'admin' }],
      embedded: [{ schoolId: 'B', role: 'counselor' }, { schoolId: 'C', role: 'staff', endDate: '2026-01-31' }],
    });
    await svc.execute(STAFF, dto('retired'), admin, NOW);
    expect(role('B')).toMatchObject({ isActive: false });
    expect(staff().schoolAssignments).toEqual([{ schoolId: 'B', role: 'counselor', endDate: '2026-11-17' }, { schoolId: 'C', role: 'staff', endDate: '2026-01-31' }]);
  });

  it('a staff member without a login: assignments and status only', async () => {
    const { svc, staff, assignment } = setup({ userId: null });
    await svc.execute(STAFF, dto('terminated'), admin, NOW);
    expect(assignment().assignmentStatus).toBe('ended');
    expect(staff().employmentStatus).toBe('terminated');
  });

  it('a status changed meanwhile is 409, not overwritten', async () => {
    const { svc, table } = setup();
    const original = table.updateItem.bind(table);
    jest.spyOn(table, 'updateItem').mockImplementation(async (...args: Parameters<typeof original>) => {
      if (args[2] === `STAFF#${STAFF}`) table.rows.set(`${T}|STAFF#${STAFF}`, { ...table.rows.get(`${T}|STAFF#${STAFF}`)!, employmentStatus: 'on_leave' });
      return original(...args);
    });
    const err = await svc.execute(STAFF, dto('terminated'), admin, NOW).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'EMPLOYMENT_STATUS_CHANGED' });
  });

  it('a failure removing roles leaves the old status; repeating the request then completes it', async () => {
    const { svc, roleSync, staff, assignments, role } = setup();
    jest.spyOn(roleSync, 'endStaffRolesForUser').mockRejectedValueOnce(new Error('ProvisionedThroughputExceeded'));
    await expect(svc.execute(STAFF, dto('terminated'), admin, NOW)).rejects.toThrow('ProvisionedThroughputExceeded');
    expect(staff().employmentStatus).toBe('active');
    await svc.execute(STAFF, dto('terminated'), admin, NOW);
    expect(staff().employmentStatus).toBe('terminated');
    expect(role('A')).toMatchObject({ isActive: false });
    // The row ended on the first run, so the retry does not end it again.
    expect(assignments.endAssignment).toHaveBeenCalledTimes(1);
  });

  it('rehire clears the termination and restores no role or assignment', async () => {
    const { svc, staff, role, assignments } = setup({ status: 'terminated', grants: [] });
    await svc.execute(STAFF, dto('active'), admin, NOW);
    expect(staff()).toMatchObject({ employmentStatus: 'active', status: 'active' });
    expect(staff()).not.toHaveProperty('terminationDate');
    expect(staff()).not.toHaveProperty('terminationReason');
    expect(role('A')).toBeUndefined();
    expect(assignments.endAssignment).not.toHaveBeenCalled();
  });

  it('a login already switched off loses its staff role too, so switching it on cannot restore it', async () => {
    const { svc, table, role } = setup({ grants: [{ schoolId: 'A', role: 'Teacher', source: 'staff' }, { schoolId: 'B', role: 'Parent', source: 'guardian', sourceId: 'child-1' }] });
    for (const school of ['A', 'B']) {
      table.rows.set(`${T}|USER#${U}#ROLE#${school}`, { ...role(school)!, isActive: false, deactivationReason: 'User deactivated' });
    }
    await svc.execute(STAFF, dto('terminated'), admin, NOW);
    expect(role('A')).toMatchObject({ isActive: false, grants: [] });
    expect(role('A')).not.toMatchObject({ deactivationReason: 'User deactivated' });
    expect(role('B')).toMatchObject({ isActive: false, deactivationReason: 'User deactivated' });
  });

  it('suspension and leave keep roles and assignments', async () => {
    for (const to of ['suspended', 'on_leave']) {
      const { svc, staff, role, assignment } = setup();
      await svc.execute(STAFF, dto(to), admin, NOW);
      expect(staff().employmentStatus).toBe(to);
      expect(role('A')).toMatchObject({ isActive: true, role: 'Teacher' });
      expect(assignment().assignmentStatus).toBe('active');
    }
  });

  it('a refused transition writes nothing', async () => {
    const { svc, staff, assignments } = setup({ status: 'terminated' });
    await expect(svc.execute(STAFF, dto('suspended'), admin, NOW)).rejects.toBeInstanceOf(ConflictException);
    expect(staff().employmentStatus).toBe('terminated');
    expect(assignments.endAssignment).not.toHaveBeenCalled();
  });

  it('multiple active assignments at the same school all end on termination', async () => {
    const { svc, table, assignments } = setup();
    table.rows.set(`${T}|STAFF#${STAFF}#ASSIGN#as-2`, {
      tenantId: T, entityKey: `STAFF#${STAFF}#ASSIGN#as-2`, entityType: 'STAFF_ASSIGNMENT',
      assignmentId: 'as-2', schoolId: 'A', role: 'DepartmentHead', assignmentStatus: 'active',
    });
    await svc.execute(STAFF, dto('terminated'), admin, NOW);
    expect(assignments.endAssignment).toHaveBeenCalledTimes(2);
    expect(table.rows.get(`${T}|STAFF#${STAFF}#ASSIGN#as-1`)).toMatchObject({ assignmentStatus: 'ended' });
    expect(table.rows.get(`${T}|STAFF#${STAFF}#ASSIGN#as-2`)).toMatchObject({ assignmentStatus: 'ended' });
  });
});
