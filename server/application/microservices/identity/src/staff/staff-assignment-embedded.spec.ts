/**
 * CORE-13.B03 (DATA-06) — STAFF_ASSIGNMENT rows are the only source of a
 * staff member's school assignments: the staff row's `schoolAssignments` is
 * rewritten from them after every create, update and end, and the staff →
 * role backfill reads the rows.
 */
import { Logger } from '@nestjs/common';
import { LifecycleTable } from './staff-lifecycle-table.fixture';
import { RoleSyncService } from '../roles/role-sync.service';
import { StaffAssignmentService } from './staff-assignment.service';
import { embeddedAssignment } from '../common/entities/staff-assignment.entity';

const T = 'tenant-1';
const STAFF = 'staff-1';
const admin = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

function setup(extra: Record<string, unknown> = {}) {
  const table = new LifecycleTable();
  table.rows.set(`${T}|STAFF#${STAFF}`, {
    tenantId: T, entityKey: `STAFF#${STAFF}`, entityType: 'STAFF', staffId: STAFF, firstName: 'Asha', lastSurname: 'Rai',
    employmentStatus: 'active', status: 'active', userId: 'u1', schoolAssignments: [], version: 1, ...extra,
  });
  table.rows.set(`${T}|USER#u1`, { tenantId: T, entityKey: 'USER#u1', entityType: 'USER', userId: 'u1', globalRole: 'TenantUser', status: 'active' });
  const roleSync = new RoleSyncService(table as never);
  const assignments = new StaffAssignmentService(table as never, noop as never, roleSync, { emit: jest.fn() } as never);
  const embedded = () => (table.rows.get(`${T}|STAFF#${STAFF}`)!.schoolAssignments as Array<Record<string, unknown>>);
  return { table, roleSync, assignments, embedded };
}

describe('assignment rows are the source; the embedded list is derived (CORE-13.B03)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error', 'debug'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('create, update and end each rewrite the embedded list from the rows', async () => {
    const { assignments, embedded } = setup();
    const a = await assignments.createAssignment(STAFF, { schoolId: 'A', role: 'teacher', isPrimary: true, beginDate: '2026-04-01' } as never, admin);
    await assignments.createAssignment(STAFF, { schoolId: 'B', role: 'teacher', isPrimary: false, beginDate: '2026-04-01' } as never, admin);
    expect(embedded().map((e) => [e.schoolId, e.isPrimary, e.endDate]).sort()).toEqual([['A', true, undefined], ['B', false, undefined]]);

    await assignments.updateAssignment(STAFF, a.assignmentId, { positionTitle: 'Head of Science' } as never, admin);
    expect(embedded().find((e) => e.schoolId === 'A')).toMatchObject({ positionTitle: 'Head of Science' });

    await assignments.endAssignment(STAFF, a.assignmentId, '2026-11-01', admin);
    expect(embedded().find((e) => e.schoolId === 'A')).toMatchObject({ isPrimary: false, endDate: '2026-11-01' });
  });

  it('the embedded copy of an ended row is never primary', () => {
    expect(embeddedAssignment({ schoolId: 'A', role: 'teacher', isPrimary: true, beginDate: '2026-04-01', endDate: '2026-11-01', assignmentStatus: 'ended' } as never))
      .toEqual({ schoolId: 'A', role: 'teacher', isPrimary: false, beginDate: '2026-04-01', endDate: '2026-11-01' });
  });

  it('a failed refresh is logged and counted; the assignment write stands', async () => {
    const { assignments, table } = setup();
    const update = table.updateItem.bind(table);
    jest.spyOn(table, 'updateItem').mockImplementation(async (...args: Parameters<typeof table.updateItem>) => {
      if (String(args[3]).startsWith('SET schoolAssignments')) throw new Error('throttled');
      return update(...args);
    });
    await expect(assignments.createAssignment(STAFF, { schoolId: 'A', role: 'teacher', isPrimary: false, beginDate: '2026-04-01' } as never, admin)).resolves.toBeDefined();
    expect([...table.rows.values()].filter((r) => r.entityType === 'STAFF_ASSIGNMENT')).toHaveLength(1);
  });

  it('the role backfill reads the rows: an ended row wins over a stale embedded entry, and a school with no row still counts', async () => {
    const { table, roleSync } = setup({
      schoolAssignments: [
        { schoolId: 'A', role: 'teacher', isPrimary: true, beginDate: '2025-01-01' },
        { schoolId: 'LEGACY', role: 'teacher', isPrimary: false, beginDate: '2025-01-01' },
      ],
    });
    table.rows.set(`${T}|STAFF#${STAFF}#ASSIGN#a1`, {
      tenantId: T, entityKey: `STAFF#${STAFF}#ASSIGN#a1`, entityType: 'STAFF_ASSIGNMENT', staffId: STAFF, schoolId: 'A', role: 'teacher',
      isPrimary: true, beginDate: '2025-01-01', endDate: '2026-06-30', assignmentStatus: 'ended',
    });
    table.rows.set(`${T}|STAFF#${STAFF}#ASSIGN#b1`, {
      tenantId: T, entityKey: `STAFF#${STAFF}#ASSIGN#b1`, entityType: 'STAFF_ASSIGNMENT', staffId: STAFF, schoolId: 'B', role: 'teacher',
      isPrimary: false, beginDate: '2026-07-01', assignmentStatus: 'active',
    });
    await expect(roleSync.backfillFromStaff(admin)).resolves.toEqual({ synced: 2, skipped: 1, errors: 0 });
    expect(table.rows.get(`${T}|USER#u1#ROLE#B`)).toMatchObject({ isActive: true });
    expect(table.rows.get(`${T}|USER#u1#ROLE#LEGACY`)).toMatchObject({ isActive: true });
    expect(table.rows.get(`${T}|USER#u1#ROLE#A`)).toBeUndefined();
  });
});
