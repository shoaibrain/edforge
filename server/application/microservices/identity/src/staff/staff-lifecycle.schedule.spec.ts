/**
 * CORE-6.B06 (LC-06) — a transition dated after today is scheduled, not run:
 * nothing changes but one pending schedule (and its audit row); a second one
 * is refused; on the date the identity outbox runs it against the status the
 * staff member has then, recording when it ran; one no longer allowed is
 * skipped, not retried.
 */
import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { LifecycleTable } from './staff-lifecycle-table.fixture';
import { RoleSyncService } from '../roles/role-sync.service';
import { StaffLifecycleService } from './staff-lifecycle.service';
import { IdentityOutbox } from '../common/services/identity-outbox';
import { staffLifecycleOutboxHandlers } from './staff-lifecycle-outbox';
import { STAFF_LIFECYCLE_SCHEDULED } from './staff-lifecycle-schedule';
import { StaffController } from './staff.controller';

const T = 'tenant-1';
const STAFF = 'staff-1';
const admin = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const TODAY = new Date('2026-11-17T10:00:00Z');
const ON_THE_DAY = new Date('2026-12-01T00:05:00Z');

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
  const handlers = (clock: () => Date) => staffLifecycleOutboxHandlers({ effects: () => svc.accountEffects(), lifecycle: () => svc, events: events as never, run: (_t, fn) => fn(), contextFor: () => admin, clock });
  const staff = () => table.rows.get(`${T}|STAFF#${STAFF}`)!;
  const scheduled = () => table.rows.get(`${T}|OUTBOX#lifecycle-${STAFF}`);
  const like = (prefix: string) => [...table.rows.values()].filter((r) => String(r.entityKey).startsWith(prefix));
  return { svc, table, handlers, staff, scheduled, like, events };
}

const dto = (employmentStatus: string, effectiveDate = '2026-12-01') => ({ employmentStatus, effectiveDate }) as never;

describe('future-dated staff transitions (CORE-6.B06)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('a future date is scheduled: the status, roles and history are untouched; one schedule due at midnight UTC on the date, audited', async () => {
    const { svc, staff, scheduled, like, table } = setup();
    await expect(svc.execute(STAFF, dto('terminated'), admin, TODAY)).resolves.toMatchObject({ outcome: 'scheduled', scheduledId: `lifecycle-${STAFF}`, plan: { scheduled: true } });
    expect(staff().employmentStatus).toBe('active');
    expect(table.rows.get(`${T}|USER#u1#ROLE#A`)).toMatchObject({ isActive: true });
    expect(like(`STAFF#${STAFF}#EMPHIST#`)).toHaveLength(0);
    expect(scheduled()).toMatchObject({ kind: STAFF_LIFECYCLE_SCHEDULED, status: 'pending', gsi15pk: 'PENDING#OUTBOX', gsi15sk: '2026-12-01T00:00:00.000Z', nextAttemptAt: '2026-12-01T00:00:00.000Z', payload: { staffId: STAFF, actorUserId: 'admin-1' } });
    expect(like('AUDIT#PEOPLE#').filter((r) => r.action === 'STAFF_EMPLOYMENT_SCHEDULED')).toHaveLength(1);
  });

  it('a second schedule while one is pending is 409', async () => {
    const { svc } = setup();
    await svc.execute(STAFF, dto('terminated'), admin, TODAY);
    const err = await svc.execute(STAFF, dto('resigned', '2026-12-15'), admin, TODAY).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'SCHEDULED_TRANSITION_PENDING' });
  });

  it('on the date the outbox runs it: the transition applies, the history row records when it ran, and a new schedule may follow', async () => {
    const { svc, handlers, staff, scheduled, like, table } = setup();
    await svc.execute(STAFF, dto('terminated'), admin, TODAY);
    await expect(new IdentityOutbox(table as never).deliver(scheduled()! as never, handlers(() => ON_THE_DAY))).resolves.toBe('delivered');
    expect(staff()).toMatchObject({ employmentStatus: 'terminated', status: 'inactive', terminationDate: '2026-12-01' });
    expect(table.rows.get(`${T}|USER#u1#ROLE#A`)).toMatchObject({ isActive: false });
    expect(like(`STAFF#${STAFF}#EMPHIST#`)).toEqual([expect.objectContaining({ newStatus: 'terminated', executedAt: ON_THE_DAY.toISOString() })]);
    expect(scheduled()).toMatchObject({ status: 'delivered' });
    await expect(svc.execute(STAFF, dto('active', '2027-01-10'), admin, ON_THE_DAY)).resolves.toMatchObject({ outcome: 'scheduled' });
  });

  it('a schedule no longer allowed on its date (changed meanwhile) is skipped and completed, not retried', async () => {
    const { svc, handlers, staff, scheduled, table } = setup();
    await svc.execute(STAFF, dto('resigned'), admin, TODAY);
    await svc.execute(STAFF, dto('terminated', '2026-11-17'), admin, TODAY);
    await expect(new IdentityOutbox(table as never).deliver(scheduled()! as never, handlers(() => ON_THE_DAY))).resolves.toBe('delivered');
    expect(staff().employmentStatus).toBe('terminated');
  });

  it('the controller returns the scheduled outcome', async () => {
    const { svc } = setup();
    const controller = new StaffController({} as never, {} as never, {} as never, svc, {} as never, {} as never);
    jest.spyOn(svc, 'execute').mockResolvedValueOnce({ outcome: 'scheduled', plan: { to: 'terminated' } as never, scheduledId: 'lifecycle-staff-1' });
    await expect(controller.updateEmploymentStatus(STAFF, dto('terminated'), { tenantId: T, userId: 'admin-1', globalRole: 'TenantAdmin' } as never, { headers: {} } as never)).resolves.toEqual({
      outcome: 'scheduled', plan: { to: 'terminated' }, scheduledId: 'lifecycle-staff-1',
    });
  });
});

describe('staff "today" is the school\'s day (#1545)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  /** 00:30 on 1 December in Kathmandu (UTC+05:45); the UTC day is still 30 November. */
  const KATHMANDU_0030 = new Date('2026-11-30T18:45:00Z');
  const inKathmandu = () => {
    const s = setup();
    s.table.rows.set(`${T}|SETTINGS#WORKSPACE`, { tenantId: T, entityKey: 'SETTINGS#WORKSPACE', regional: { defaultTimezone: 'Asia/Kathmandu' } });
    return s;
  };

  it('a change dated the school\'s today, at 00:30 Kathmandu, applies now instead of being scheduled', async () => {
    const { svc, staff, scheduled } = inKathmandu();
    await expect(svc.execute(STAFF, dto('terminated', '2026-12-01'), admin, KATHMANDU_0030)).resolves.toMatchObject({ outcome: 'applied', plan: { scheduled: false } });
    expect(staff()).toMatchObject({ employmentStatus: 'terminated', terminationDate: '2026-12-01' });
    expect(scheduled()).toBeUndefined();
  });

  it('the dry-run plan agrees', async () => {
    const { svc } = inKathmandu();
    await expect(svc.plan(STAFF, dto('terminated', '2026-12-01'), admin, KATHMANDU_0030)).resolves.toMatchObject({ scheduled: false });
  });

  it('a change dated tomorrow is due at the start of that day in Kathmandu, and runs then', async () => {
    const { svc, handlers, staff, scheduled, table } = inKathmandu();
    await expect(svc.execute(STAFF, dto('terminated', '2026-12-02'), admin, KATHMANDU_0030)).resolves.toMatchObject({ outcome: 'scheduled' });
    expect(scheduled()).toMatchObject({ nextAttemptAt: '2026-12-01T18:15:00.000Z', gsi15sk: '2026-12-01T18:15:00.000Z' });
    await new IdentityOutbox(table as never).deliver(scheduled()! as never, handlers(() => new Date('2026-12-01T18:20:00Z')));
    expect(staff()).toMatchObject({ employmentStatus: 'terminated', terminationDate: '2026-12-02' });
  });

  it('with no tenant timezone, today stays the UTC day', async () => {
    const { svc } = setup();
    await expect(svc.execute(STAFF, dto('terminated', '2026-12-01'), admin, KATHMANDU_0030)).resolves.toMatchObject({ outcome: 'scheduled' });
  });
});
