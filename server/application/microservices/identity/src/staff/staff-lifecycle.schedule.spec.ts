/**
 * CORE-6.B06 (LC-06) — a transition dated after today is scheduled, not run:
 * nothing changes but one pending schedule (and its audit row); a second one
 * is refused; on the date the identity outbox runs it against the status the
 * staff member has then, recording when it ran; one no longer allowed is
 * skipped, not retried.
 */
import { BadRequestException, ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { staffScheduledChangeResponseSchema } from '@aibrains/shared-types';
import { createAccessHarness, PERSONAS, roleTable } from '../../../../test/access-harness';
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

  it('a transient OCC conflict (EMPLOYMENT_STATUS_CHANGED) is retried rather than marked delivered', async () => {
    const { svc, handlers, scheduled, table } = setup();
    await svc.execute(STAFF, dto('terminated'), admin, TODAY);
    jest.spyOn(svc, 'execute').mockRejectedValueOnce(new ConflictException({ code: 'EMPLOYMENT_STATUS_CHANGED' }));
    await expect(new IdentityOutbox(table as never).deliver(scheduled()! as never, handlers(() => ON_THE_DAY))).resolves.toBe('retry');
    expect(scheduled()).toMatchObject({ status: 'pending', attempts: 1 });
  });

  it('the controller returns the scheduled outcome', async () => {
    const { svc } = setup();
    const controller = new StaffController({} as never, {} as never, {} as never, svc, {} as never, {} as never, {} as never, {} as never);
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

describe('read and cancel a scheduled staff change (#1555)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  const controllerFor = (svc: StaffLifecycleService) => new StaffController({} as never, {} as never, {} as never, svc, {} as never, {} as never, {} as never, {} as never);
  const tenant = { tenantId: T, userId: 'admin-1', globalRole: 'TenantAdmin' } as never;
  const req = { headers: {} } as never;
  /** The sparse GSI15 the sweep queries (jest.setup's QueryCommand keeps its input as `params`): rows holding both keys, due by `:now`. */
  const dueIndex = (table: LifecycleTable) => ({
    send: async (cmd: { params: { IndexName: string; ExpressionAttributeValues: Record<string, string> } }) => {
      expect(cmd.params.IndexName).toBe('GSI15');
      const v = cmd.params.ExpressionAttributeValues;
      return { Items: [...table.rows.values()].filter((r) => r.gsi15pk === v[':pk'] && typeof r.gsi15sk === 'string' && r.gsi15sk <= v[':now']) };
    },
  });

  it('a pending schedule reads back with its request and due time', async () => {
    const { svc } = setup();
    await svc.execute(STAFF, { employmentStatus: 'terminated', effectiveDate: '2026-12-01', reason: 'contract ended', notes: 'handover done' } as never, admin, TODAY);
    const body = await controllerFor(svc).getScheduledChange(STAFF, tenant, req);
    expect(staffScheduledChangeResponseSchema.parse(body)).toEqual({
      item: {
        scheduledId: `lifecycle-${STAFF}`, employmentStatus: 'terminated', effectiveDate: '2026-12-01', reason: 'contract ended', notes: 'handover done',
        createdAt: TODAY.toISOString(), dueAt: '2026-12-01T00:00:00.000Z',
      },
    });
  });

  it('nothing scheduled, or a schedule that already ran, reads as { item: null }; an unknown staff member is 404', async () => {
    const { svc, table, handlers, scheduled } = setup();
    await expect(controllerFor(svc).getScheduledChange(STAFF, tenant, req)).resolves.toEqual({ item: null });
    await svc.execute(STAFF, dto('terminated'), admin, TODAY);
    await new IdentityOutbox(table as never).deliver(scheduled()! as never, handlers(() => ON_THE_DAY));
    await expect(controllerFor(svc).getScheduledChange(STAFF, tenant, req)).resolves.toEqual({ item: null });
    await expect(svc.scheduledChange('nobody', admin)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('cancel: one transaction marks the pending row cancelled, takes it out of the due index and writes the audit row', async () => {
    const { svc, table, scheduled, like } = setup();
    await svc.execute(STAFF, dto('terminated'), admin, TODAY);
    const tx = jest.spyOn(table, 'transactWrite');
    await expect(controllerFor(svc).cancelScheduledChange(STAFF, tenant, req)).resolves.toBeUndefined();

    expect(tx).toHaveBeenCalledTimes(1);
    const [update, audit] = tx.mock.calls[0][1] as Array<{ Update?: Record<string, any>; Put?: Record<string, any> }>;
    expect(update.Update).toMatchObject({
      Key: { tenantId: T, entityKey: `OUTBOX#lifecycle-${STAFF}` },
      UpdateExpression: 'SET #status = :cancelled, cancelledAt = :at REMOVE gsi15pk, gsi15sk',
      ConditionExpression: '#status = :pending',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: expect.objectContaining({ ':cancelled': 'cancelled', ':pending': 'pending' }),
    });
    expect(audit.Put).toMatchObject({
      ConditionExpression: 'attribute_not_exists(entityKey)',
      Item: {
        entityType: 'PEOPLE_AUDIT', action: 'STAFF_EMPLOYMENT_SCHEDULE_CANCELLED', target: { type: 'STAFF', id: STAFF },
        subject: { staffId: STAFF, userId: 'u1' }, before: { employmentStatus: 'terminated', effectiveDate: '2026-12-01' }, actor: { userId: 'admin-1' },
      },
    });
    expect(scheduled()).toMatchObject({ status: 'cancelled', cancelledAt: expect.any(String) });
    expect(scheduled()).not.toHaveProperty('gsi15pk');
    expect(scheduled()).not.toHaveProperty('gsi15sk');
    expect(like('AUDIT#PEOPLE#').filter((r) => r.action === 'STAFF_EMPLOYMENT_SCHEDULE_CANCELLED')).toHaveLength(1);
    await expect(svc.scheduledChange(STAFF, admin)).resolves.toBeNull();
  });

  it('the sweep\'s due query never picks a cancelled schedule; it would have run it otherwise', async () => {
    const { svc, table, handlers, staff } = setup();
    jest.spyOn(table, 'getSystemClient').mockReturnValue(dueIndex(table) as never);
    await svc.execute(STAFF, dto('terminated'), admin, TODAY);
    await svc.cancelScheduledChange(STAFF, admin);
    await expect(new IdentityOutbox(table as never).sweep(handlers(() => ON_THE_DAY), ON_THE_DAY))
      .resolves.toEqual({ delivered: 0, 'already-done': 0, retry: 0, dead: 0, unknown: 0 });
    expect(staff().employmentStatus).toBe('active');

    const control = setup();
    jest.spyOn(control.table, 'getSystemClient').mockReturnValue(dueIndex(control.table) as never);
    await control.svc.execute(STAFF, dto('terminated'), admin, TODAY);
    await expect(new IdentityOutbox(control.table as never).sweep(control.handlers(() => ON_THE_DAY), ON_THE_DAY)).resolves.toMatchObject({ delivered: 1 });
    expect(control.staff().employmentStatus).toBe('terminated');
  });

  it('after a cancel a new schedule replaces the row and is pending again', async () => {
    const { svc, scheduled } = setup();
    await svc.execute(STAFF, dto('terminated'), admin, TODAY);
    await svc.cancelScheduledChange(STAFF, admin);
    await expect(svc.execute(STAFF, dto('resigned', '2026-12-15'), admin, TODAY)).resolves.toMatchObject({ outcome: 'scheduled' });
    expect(scheduled()).toMatchObject({ status: 'pending', gsi15pk: 'PENDING#OUTBOX', gsi15sk: '2026-12-15T00:00:00.000Z', payload: { request: { employmentStatus: 'resigned' } } });
    expect(scheduled()).not.toHaveProperty('cancelledAt');
    await expect(svc.scheduledChange(STAFF, admin)).resolves.toMatchObject({ employmentStatus: 'resigned', effectiveDate: '2026-12-15' });
  });

  it('nothing pending is 404 SCHEDULED_CHANGE_NOT_FOUND (none, already cancelled, or already run); an unknown staff member is 404', async () => {
    const { svc, table, handlers, scheduled } = setup();
    const code = (p: Promise<unknown>) => p.catch((e) => [e.constructor, e.getResponse().code]);
    await expect(code(svc.cancelScheduledChange(STAFF, admin))).resolves.toEqual([NotFoundException, 'SCHEDULED_CHANGE_NOT_FOUND']);
    await svc.execute(STAFF, dto('terminated'), admin, TODAY);
    await svc.cancelScheduledChange(STAFF, admin);
    await expect(code(svc.cancelScheduledChange(STAFF, admin))).resolves.toEqual([NotFoundException, 'SCHEDULED_CHANGE_NOT_FOUND']);
    await svc.execute(STAFF, dto('terminated'), admin, TODAY);
    await new IdentityOutbox(table as never).deliver(scheduled()! as never, handlers(() => ON_THE_DAY));
    await expect(code(svc.cancelScheduledChange(STAFF, admin))).resolves.toEqual([NotFoundException, 'SCHEDULED_CHANGE_NOT_FOUND']);
    await expect(svc.cancelScheduledChange('nobody', admin)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a schedule that runs between the read and the cancel is 409 SCHEDULED_CHANGE_ALREADY_APPLIED; one cancelled meanwhile is 404; nothing is written', async () => {
    for (const [raced, expected] of [['delivered', [ConflictException, 'SCHEDULED_CHANGE_ALREADY_APPLIED']], ['cancelled', [NotFoundException, 'SCHEDULED_CHANGE_NOT_FOUND']]] as const) {
      const { svc, table, scheduled, like } = setup();
      await svc.execute(STAFF, dto('terminated'), admin, TODAY);
      const tx = table.transactWrite.bind(table);
      jest.spyOn(table, 'transactWrite').mockImplementationOnce(async (...args: Parameters<typeof table.transactWrite>) => {
        table.rows.set(`${T}|OUTBOX#lifecycle-${STAFF}`, { ...scheduled()!, status: raced });
        return tx(...args);
      });
      const err = await svc.cancelScheduledChange(STAFF, admin).catch((e) => e);
      expect([err.constructor, err.getResponse().code]).toEqual(expected);
      expect(scheduled()).toMatchObject({ status: raced });
      expect(like('AUDIT#PEOPLE#').filter((r) => r.action === 'STAFF_EMPLOYMENT_SCHEDULE_CANCELLED')).toHaveLength(0);
    }
  });

  it('role table: both routes are TenantAdmin only, as the employment-status PATCH', async () => {
    for (const handler of [StaffController.prototype.getScheduledChange, StaffController.prototype.cancelScheduledChange]) {
      const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
      const out = await roleTable(h, { controller: StaffController, handler, params: { staffId: STAFF } }, async () => undefined);
      expect(out).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' ? 'allow' : 403])));
    }
  });
});
