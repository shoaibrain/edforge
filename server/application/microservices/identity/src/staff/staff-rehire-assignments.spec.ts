/**
 * CORE-6.B09 (LC-06) — rehire clears the termination and restores no access
 * until a new assignment; a staff member whose employment ended, is
 * suspended or archived gets no new assignment (409); a staff member has at
 * most one active primary assignment, enforced by a conditional marker, and
 * ending it frees the slot.
 */
import { ConflictException, Logger } from '@nestjs/common';
import { LifecycleTable } from './staff-lifecycle-table.fixture';
import { RoleSyncService } from '../roles/role-sync.service';
import { StaffAssignmentService, assertAssignable } from './staff-assignment.service';
import { primaryMarkerKey } from '../common/entities/staff-assignment.entity';
import { StaffLifecycleService } from './staff-lifecycle.service';

const T = 'tenant-1';
const STAFF = 'staff-1';
const admin = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const NOW = new Date('2026-11-17T10:00:00Z');
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

function setup(employmentStatus = 'active', extra: Record<string, unknown> = {}) {
  const table = new LifecycleTable();
  table.rows.set(`${T}|STAFF#${STAFF}`, {
    tenantId: T, entityKey: `STAFF#${STAFF}`, entityType: 'STAFF', staffId: STAFF, firstName: 'Asha', lastSurname: 'Rai',
    employmentStatus, status: ['terminated', 'resigned', 'retired'].includes(employmentStatus) ? 'inactive' : 'active',
    ...(employmentStatus === 'terminated' && { terminationDate: '2026-06-30', terminationReason: 'contract ended' }),
    userId: 'u1', schoolAssignments: [], version: 1, ...extra,
  });
  table.rows.set(`${T}|USER#u1`, { tenantId: T, entityKey: 'USER#u1', entityType: 'USER', userId: 'u1', globalRole: 'TenantUser', status: 'active' });
  const roleSync = new RoleSyncService(table as never);
  const assignments = new StaffAssignmentService(table as never, noop as never, roleSync, { emit: jest.fn() } as never);
  const lifecycle = new StaffLifecycleService(table as never, roleSync, assignments, undefined, { publish: jest.fn().mockResolvedValue(undefined) } as never);
  const staff = () => table.rows.get(`${T}|STAFF#${STAFF}`)!;
  const marker = () => table.rows.get(`${T}|${primaryMarkerKey(STAFF)}`);
  const assign = (schoolId: string, isPrimary = false) => assignments.createAssignment(STAFF, { schoolId, role: 'teacher', isPrimary, beginDate: '2026-11-17' } as never, admin);
  return { table, lifecycle, assignments, staff, marker, assign };
}

describe('rehire and assignment rules (CORE-6.B09)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error', 'debug'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('rehire clears the termination; access returns only with a new assignment', async () => {
    const { lifecycle, staff, assign, table } = setup('terminated');
    await expect(assign('A')).rejects.toMatchObject({ response: expect.objectContaining({ code: 'STAFF_NOT_ACTIVE' }) });
    await lifecycle.execute(STAFF, { employmentStatus: 'active', effectiveDate: '2026-11-17' } as never, admin, NOW);
    expect(staff()).toMatchObject({ employmentStatus: 'active', status: 'active' });
    expect(staff()).not.toHaveProperty('terminationDate');
    expect(staff()).not.toHaveProperty('terminationReason');
    expect(table.rows.get(`${T}|USER#u1#ROLE#A`)).toBeUndefined();
    await assign('A');
    expect(table.rows.get(`${T}|USER#u1#ROLE#A`)).toMatchObject({ isActive: true, role: 'Teacher' });
  });

  it.each(['terminated', 'resigned', 'retired', 'suspended'])('%s: a new assignment is 409 STAFF_NOT_ACTIVE with the endpoint', async (status) => {
    const { assign } = setup(status);
    const err = await assign('A').catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'STAFF_NOT_ACTIVE', use: 'PATCH /staff/:staffId/employment-status' });
  });

  it('an archived staff member is refused; active and on-leave staff are not', () => {
    expect(() => assertAssignable({ employmentStatus: 'active', archivedAt: '2026-11-01T00:00:00Z' } as never)).toThrow(ConflictException);
    expect(() => assertAssignable({ employmentStatus: 'active' } as never)).not.toThrow();
    expect(() => assertAssignable({ employmentStatus: 'on_leave' } as never)).not.toThrow();
  });

  it('one active primary: a second is 409; a marker already held refuses it too; ending the primary frees the slot', async () => {
    const { assign, assignments, marker, table } = setup();
    const first = await assign('A', true);
    expect(marker()).toMatchObject({ assignmentId: first.assignmentId });
    await expect(assign('B', true)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'PRIMARY_ASSIGNMENT_EXISTS' }) });

    // A concurrent writer holds the marker although no primary row is visible yet.
    table.rows.set(`${T}|STAFF#${STAFF}#ASSIGN#${first.assignmentId}`, { ...table.rows.get(`${T}|STAFF#${STAFF}#ASSIGN#${first.assignmentId}`)!, isPrimary: false });
    await expect(assign('C', true)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'PRIMARY_ASSIGNMENT_EXISTS' }) });
    table.rows.set(`${T}|STAFF#${STAFF}#ASSIGN#${first.assignmentId}`, { ...table.rows.get(`${T}|STAFF#${STAFF}#ASSIGN#${first.assignmentId}`)!, isPrimary: true });

    await assignments.endAssignment(STAFF, first.assignmentId, '2026-11-17', admin);
    expect(marker()).toBeUndefined();
    await expect(assign('D', true)).resolves.toMatchObject({ isPrimary: true });
  });

  it('making an assignment primary: refused while another is primary, allowed after; leaving primary frees the slot', async () => {
    const { assign, assignments, marker } = setup();
    const primary = await assign('A', true);
    const other = await assign('B');
    await expect(assignments.updateAssignment(STAFF, other.assignmentId, { isPrimary: true } as never, admin)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'PRIMARY_ASSIGNMENT_EXISTS' }) });
    await assignments.updateAssignment(STAFF, primary.assignmentId, { isPrimary: false } as never, admin);
    expect(marker()).toBeUndefined();
    await expect(assignments.updateAssignment(STAFF, other.assignmentId, { isPrimary: true } as never, admin)).resolves.toMatchObject({ isPrimary: true });
    expect(marker()).toMatchObject({ assignmentId: other.assignmentId });
  });
});
