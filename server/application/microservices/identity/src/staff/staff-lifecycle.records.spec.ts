/**
 * CORE-6.B05 — each executed transition writes exactly one history row (with
 * the plan's effects), one people-audit row and one StaffStatusChanged event,
 * in the transaction of the status write; a refused or failed transition
 * writes none of them, and an event the bus refuses stays pending.
 */
import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { LifecycleTable } from './staff-lifecycle-table.fixture';
import { RoleSyncService } from '../roles/role-sync.service';
import { StaffLifecycleService } from './staff-lifecycle.service';

const T = 'tenant-1';
const STAFF = 'staff-1';
const admin = { tenantId: T, userId: 'admin-1', email: 'admin@example.test', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const NOW = new Date('2026-11-17T10:00:00Z');

function setup() {
  const table = new LifecycleTable();
  table.rows.set(`${T}|STAFF#${STAFF}`, {
    tenantId: T, entityKey: `STAFF#${STAFF}`, entityType: 'STAFF', staffId: STAFF, firstName: 'Asha', lastSurname: 'Rai',
    employmentStatus: 'active', status: 'active', userId: 'u1', schoolAssignments: [], version: 1,
  });
  table.rows.set(`${T}|USER#u1`, { tenantId: T, entityKey: 'USER#u1', entityType: 'USER', userId: 'u1', globalRole: 'TenantUser', status: 'active' });
  table.rows.set(`${T}|USER#u1#ROLE#A`, { tenantId: T, entityKey: 'USER#u1#ROLE#A', entityType: 'ROLE_ASSIGNMENT', userId: 'u1', schoolId: 'A', role: 'Teacher', roles: ['Teacher'], isActive: true, grants: [{ role: 'Teacher', source: 'staff', grantedBy: 'a', grantedAt: 't' }], version: 1 });
  const events = { publish: jest.fn().mockResolvedValue(undefined) };
  const svc = new StaffLifecycleService(table as never, new RoleSyncService(table as never), { endAssignment: jest.fn().mockRejectedValue(new BadRequestException('none')) } as never, undefined, events as never);
  const like = (prefix: string, kind?: string) => [...table.rows.values()].filter((r) => String(r.entityKey).startsWith(prefix) && (!kind || r.kind === kind || r.action === kind));
  return { svc, table, events, like };
}

const dto = (employmentStatus: string, reason?: string) => ({ employmentStatus, effectiveDate: '2026-11-17', ...(reason && { reason }) }) as never;

describe('staff lifecycle records (CORE-6.B05)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('exactly one history row (with the effects), one audit row and one event', async () => {
    const { svc, events, like } = setup();
    await svc.execute(STAFF, dto('terminated', 'contract ended'), admin, NOW);

    const history = like(`STAFF#${STAFF}#EMPHIST#`);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      entityType: 'STAFF_EMPLOYMENT_HISTORY', previousStatus: 'active', newStatus: 'terminated', effectiveDate: '2026-11-17', reason: 'contract ended',
      staffName: 'Asha Rai', createdBy: 'admin-1',
      effects: expect.arrayContaining([{ kind: 'remove_staff_grant', schoolId: 'A', role: 'Teacher' }, { kind: 'end_sessions', deferred: true }]),
    });

    const audit = like('AUDIT#PEOPLE#', 'STAFF_EMPLOYMENT_CHANGED');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor: { userId: 'admin-1', kind: 'user' }, target: { type: 'STAFF', id: STAFF }, subject: { staffId: STAFF, userId: 'u1' },
      before: { employmentStatus: 'active' }, after: { employmentStatus: 'terminated', effectiveDate: '2026-11-17' }, reason: 'contract ended',
    });

    expect(events.publish).toHaveBeenCalledTimes(1);
    expect(like('OUTBOX#', 'STAFF_STATUS_CHANGED')).toEqual([expect.objectContaining({ status: 'delivered' })]);
  });

  it('a refused transition, or a status changed meanwhile, writes no history, audit or event', async () => {
    const a = setup();
    await expect(a.svc.execute(STAFF, dto('active'), admin, NOW)).rejects.toBeInstanceOf(ConflictException);
    const b = setup();
    const original = b.table.updateItem.bind(b.table);
    jest.spyOn(b.table, 'updateItem').mockImplementation(async (...args: Parameters<typeof original>) => {
      if (args[2] === `STAFF#${STAFF}`) b.table.rows.set(`${T}|STAFF#${STAFF}`, { ...b.table.rows.get(`${T}|STAFF#${STAFF}`)!, employmentStatus: 'on_leave' });
      return original(...args);
    });
    await expect(b.svc.execute(STAFF, dto('terminated'), admin, NOW)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'EMPLOYMENT_STATUS_CHANGED' }) });
    for (const s of [a, b]) {
      expect(s.like(`STAFF#${STAFF}#EMPHIST#`)).toHaveLength(0);
      expect(s.like('AUDIT#PEOPLE#', 'STAFF_EMPLOYMENT_CHANGED')).toHaveLength(0);
      expect(s.like('OUTBOX#')).toHaveLength(0);
      expect(s.events.publish).not.toHaveBeenCalled();
    }
  });

  it('an event the bus refuses stays pending for the sweep; the transition stands', async () => {
    const { svc, events, like, table } = setup();
    events.publish.mockRejectedValueOnce(new Error('ThrottlingException'));
    await svc.execute(STAFF, dto('on_leave'), admin, NOW);
    expect(table.rows.get(`${T}|STAFF#${STAFF}`)!.employmentStatus).toBe('on_leave');
    expect(like('OUTBOX#', 'STAFF_STATUS_CHANGED')).toEqual([expect.objectContaining({ status: 'pending', attempts: 1, lastError: 'ThrottlingException' })]);
    expect(like(`STAFF#${STAFF}#EMPHIST#`)).toHaveLength(1);
  });
});
