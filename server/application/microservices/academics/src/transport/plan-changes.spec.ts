/**
 * #2432 — families' bus plan changes: a child is not riding some trips.
 */
import { createPlanChangeSchema } from '@aibrains/shared-types';
import { TransportKeys } from './transport-rules';
import { BusKeys } from './bus-tracking-rules';
import { PlanKeys, addIsoDays, planChangeId, planExpiry, tripStarted } from './plan-change-rules';
import { PlanChangesService, notRidingForStudent, notRidingOnRoute, otherCollectorsForStudent, otherCollectorsOnRoute } from './plan-changes.service';
import { BusTrackingService } from './bus-tracking.service';
import { TransportService } from './transport.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const ROUTE = 'bbbbbbbb-0000-4000-8000-000000000001';
const STUDENT = 'dddddddd-0000-4000-8000-000000000001';
const MUTATION = 'ffffffff-0000-4000-8000-000000000001';
const STAFF = 'eeeeeeee-0000-4000-8000-000000000001';
// 07:00 UTC is 12:45 in Asia/Kathmandu, the same day.
const NOW = '2027-01-05T07:00:00.000Z';
const TODAY = '2027-01-05';
const TZ = 'Asia/Kathmandu';
const parentCtx = { tenantId: 't', userId: 'parent-user', jwtToken: 'j', role: 'Parent', email: '' } as any;
const staffCtx = { ...parentCtx, userId: 'staff-user', role: 'Principal' };
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
const on = () => flags({ acadTransport: 'on', acadBusTracking: 'on', acadTransportPlanChanges: 'on' });
const cancelled = (index: number) => Object.assign(new Error('cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: Array.from({ length: index + 1 }, (_, i) => ({ Code: i === index ? 'ConditionalCheckFailed' : 'None' })),
});

beforeEach(() => jest.useFakeTimers({ now: new Date(NOW), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }));
afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.useRealTimers(); });

const guardians = [
  { guardianId: 'g1', relationship: 'mother', firstName: 'Ana', lastName: 'Reyes', email: 'not-for-crew@example.test', phone: '000', canPickup: true, userId: 'parent-user' },
  { guardianId: 'g2', relationship: 'father', firstName: 'Ben', lastName: 'Reyes', canPickup: true, userId: 'other-parent', contactRestricted: true },
];
const assignment = { tenantId: 't', entityKey: TransportKeys.assignment(SCHOOL, STUDENT), schoolId: SCHOOL, studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate', startsOn: '2026-09-01' };
const live = (over: object = {}) => ({ tenantId: 't', entityKey: BusKeys.live(SCHOOL, ROUTE), schoolId: SCHOOL, routeId: ROUTE, tripId: 'trip', direction: 'to_school', startedAt: '2027-01-05T06:30:00.000Z', ttl: 0, ...over });
const body = (over: object = {}) => ({ schoolId: SCHOOL, mutationId: MUTATION, kind: 'notRiding' as const, directions: ['from_school' as const], dates: [TODAY], ...over });
const parentScope = { type: 'student', schoolId: SCHOOL, role: 'Parent', studentIds: [STUDENT] };

function build(rows: Record<string, any>, opts: { scope?: any; inScope?: boolean; commitResult?: 'committed' | 'already-recorded'; commitError?: Error; queryItems?: unknown[]; timeZone?: string | null } = {}) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? (key === `STUDENT#${STUDENT}` ? { guardians } : null)),
    query: jest.fn().mockResolvedValue({ items: opts.queryItems ?? [], hasMore: false }),
  };
  const scope: any = {
    resolveScope: jest.fn().mockResolvedValue(opts.scope ?? parentScope),
    checkStudentInScope: jest.fn().mockResolvedValue(opts.inScope ?? true),
  };
  const collectors: any = {
    listCollectorsForRiders: jest.fn(async (_s: string, ids: string[]) => Object.fromEntries(ids.map((id) => [id, { items: [{ collectorId: COLLECTOR, name: 'Pat Moss', relationship: 'Neighbour' }], neverHandTo: [] }]))),
  };
  const audit: any = { commit: jest.fn(async () => { if (opts.commitError) throw opts.commitError; return opts.commitResult ?? 'committed'; }) };
  const identity: any = {
    getTenantTimezone: jest.fn().mockResolvedValue(opts.timeZone === undefined ? TZ : opts.timeZone),
    getUserRole: jest.fn().mockResolvedValue({ role: 'Principal', staffId: STAFF }),
    getOwnStaffId: jest.fn().mockResolvedValue({ failed: false }),
    getStaffIfExists: jest.fn().mockResolvedValue({ staffId: STAFF, firstName: 'Dana', lastSurname: 'Cole' }),
  };
  return { plans: new PlanChangesService(ddb, scope, audit, identity, collectors), ddb, scope, audit, identity, collectors };
}

const COLLECTOR = 'eeeeeeee-0000-4000-8000-000000000001';

describe('someone else collects', () => {
  const collects = (over: object = {}) => body({ kind: 'otherCollector', directions: ['from_school'], collectorId: COLLECTOR, ...over });

  it('takes a collector for the afternoon only, and never a collector on "not riding"', () => {
    expect(createPlanChangeSchema.safeParse(collects()).success).toBe(true);
    expect(createPlanChangeSchema.safeParse(collects({ directions: ['to_school'] })).success).toBe(false);
    expect(createPlanChangeSchema.safeParse(collects({ collectorId: undefined })).success).toBe(false);
    expect(createPlanChangeSchema.safeParse(body({ collectorId: COLLECTOR })).success).toBe(false);
  });

  it('keeps the collector id on the change, only for someone who may collect on every date', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTransport: 'on', acadTransportPlanChanges: 'on', acadCollectors: 'on' } });
    const rows = { [TransportKeys.assignment(SCHOOL, STUDENT)]: { routeId: ROUTE } };
    const ok = build(rows);
    const out = await ok.plans.create(STUDENT, collects() as any, parentCtx);
    expect(out).toMatchObject({ kind: 'otherCollector', collectorId: COLLECTOR });
    const bad = build(rows);
    bad.collectors.listCollectorsForRiders.mockResolvedValue({ [STUDENT]: { items: [], neverHandTo: [] } });
    await expect(bad.plans.create(STUDENT, collects() as any, parentCtx)).rejects.toMatchObject({ response: { code: 'TRANSPORT_PLAN_COLLECTOR_NOT_ALLOWED' } });
    expect(bad.audit.commit).not.toHaveBeenCalled();
  });

  it('is not "not riding", and drops a collector who may no longer collect', async () => {
    const change = { changeId: 'c1', studentId: STUDENT, routeId: ROUTE, date: TODAY, dates: [TODAY], directions: ['from_school'], kind: 'otherCollector', collectorId: COLLECTOR, by: { name: 'Mara Lind', relation: 'mother' } };
    const ddb: any = { query: jest.fn().mockResolvedValue({ items: [change], hasMore: false }) };
    expect(await notRidingForStudent(ddb, {} as any, 't', SCHOOL, STUDENT, TODAY)).toEqual([]);
    expect(await notRidingOnRoute(ddb, {} as any, 't', SCHOOL, ROUTE, TODAY)).toEqual(new Map());
    const { collectors } = build({});
    const named = await otherCollectorsOnRoute(ddb, {} as any, collectors, SCHOOL, ROUTE, TODAY, parentCtx);
    expect(named.get(STUDENT)).toEqual([{ changeId: 'c1', date: TODAY, collectorId: COLLECTOR, name: 'Pat Moss', relationship: 'Neighbour', by: change.by }]);
    collectors.listCollectorsForRiders.mockResolvedValue({ [STUDENT]: { items: [], neverHandTo: [] } });
    expect(await otherCollectorsOnRoute(ddb, {} as any, collectors, SCHOOL, ROUTE, TODAY, parentCtx)).toEqual(new Map());
    expect(await otherCollectorsForStudent(ddb, {} as any, collectors, SCHOOL, STUDENT, TODAY, parentCtx)).toEqual([]);
  });
});

describe('rules and body', () => {
  it('accepts 1 to 14 distinct dates and each direction once, notRiding only', () => {
    expect(createPlanChangeSchema.safeParse(body()).success).toBe(true);
    expect(createPlanChangeSchema.safeParse(body({ dates: [] })).success).toBe(false);
    expect(createPlanChangeSchema.safeParse(body({ dates: Array.from({ length: 15 }, (_, i) => addIsoDays(TODAY, i)) })).success).toBe(false);
    expect(createPlanChangeSchema.safeParse(body({ dates: [TODAY, TODAY] })).success).toBe(false);
    expect(createPlanChangeSchema.safeParse(body({ directions: ['to_school', 'to_school'] })).success).toBe(false);
    expect(createPlanChangeSchema.safeParse(body({ kind: 'otherCollector' })).success).toBe(false);
    expect(createPlanChangeSchema.safeParse(body({ reason: 'x' })).success).toBe(false);
  });

  it('derives one change id per caller and mutation id', () => {
    const id = planChangeId(SCHOOL, STUDENT, 'parent-user', MUTATION);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(planChangeId(SCHOOL, STUDENT, 'parent-user', MUTATION)).toBe(id);
    expect(planChangeId(SCHOOL, STUDENT, 'other-parent', MUTATION)).not.toBe(id);
  });

  it('expires a change the day after its last date, and sees only a running trip that started that day', () => {
    expect(planExpiry(['2027-01-07', '2027-01-05'])).toBe(Date.parse('2027-01-09T00:00:00Z') / 1000);
    const on = (iso: string) => iso.slice(0, 10);
    const now = new Date(NOW);
    expect(tripStarted(live() as any, TODAY, ['to_school'], on, now)).toBe(true);
    expect(tripStarted(live() as any, TODAY, ['from_school'], on, now)).toBe(false);
    expect(tripStarted(live({ startedAt: '2027-01-04T06:30:00.000Z' }) as any, TODAY, ['to_school'], on, now)).toBe(false);
    expect(tripStarted(null, TODAY, ['to_school'], on, now)).toBe(false);
  });
});

describe('PlanChangesService.create', () => {
  const rows = { [assignment.entityKey]: assignment };

  it('is 404 while the switch is off', async () => {
    flags({ acadTransport: 'on' });
    expect(await code(build(rows).plans.create(STUDENT, body(), parentCtx))).toBe('TRANSPORT_PLAN_CHANGES_DISABLED');
  });

  it('a guardian records it for their own child, named by relationship, with route pointers and an audit row', async () => {
    on();
    const { plans, audit } = build(rows);
    const change = await plans.create(STUDENT, body({ directions: ['from_school', 'to_school'], dates: ['2027-01-07', TODAY] }), parentCtx);
    const changeId = planChangeId(SCHOOL, STUDENT, 'parent-user', MUTATION);
    expect(change).toEqual({ changeId, studentId: STUDENT, routeId: ROUTE, kind: 'notRiding', directions: ['from_school', 'to_school'], dates: [TODAY, '2027-01-07'], by: { name: 'Ana Reyes', relation: 'mother' }, createdAt: NOW });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items.map((i: any) => i.Put.Item.entityKey)).toEqual([
      PlanKeys.change(SCHOOL, STUDENT, changeId),
      PlanKeys.routeDay(SCHOOL, ROUTE, TODAY, STUDENT, changeId),
      PlanKeys.routeDay(SCHOOL, ROUTE, '2027-01-07', STUDENT, changeId),
    ]);
    expect(items[0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(items[0].Put.Item.ttl).toBe(Date.parse('2027-01-09T00:00:00Z') / 1000);
    expect(JSON.stringify(items)).not.toMatch(/example\.test|"000"/);
    expect(events[0]).toMatchObject({ action: 'transport.plan_change_created', mutationId: changeId, target: { id: changeId } });
  });

  it('school leaders record it under their name and role', async () => {
    on();
    const { plans } = build(rows, { scope: { type: 'school', schoolId: SCHOOL, role: 'Principal' } });
    expect((await plans.create(STUDENT, body(), staffCtx)).by).toEqual({ name: 'Dana Cole', relation: 'Principal' });
  });

  it('refuses a child outside the caller\'s scope (another guardian\'s child) with 404', async () => {
    on();
    const { plans, audit } = build(rows, { inScope: false });
    expect(await code(plans.create(STUDENT, body(), { ...parentCtx, userId: 'stranger' }))).toBe('STUDENT_NOT_FOUND');
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('refuses a parent who is not a guardian on the record, a restricted guardian, a teacher and the school\'s other staff', async () => {
    on();
    expect(await code(build(rows).plans.create(STUDENT, body(), { ...parentCtx, userId: 'stranger' }))).toBe('TRANSPORT_PLAN_NOT_ALLOWED');
    expect(await code(build(rows).plans.create(STUDENT, body(), { ...parentCtx, userId: 'other-parent' }))).toBe('TRANSPORT_PLAN_NOT_ALLOWED');
    expect(await code(build(rows, { scope: { type: 'section', schoolId: SCHOOL, role: 'Teacher' } }).plans.create(STUDENT, body(), staffCtx))).toBe('TRANSPORT_PLAN_NOT_ALLOWED');
    expect(await code(build(rows, { scope: { type: 'school', schoolId: SCHOOL, role: 'Accountant' } }).plans.create(STUDENT, body(), staffCtx))).toBe('TRANSPORT_PLAN_NOT_ALLOWED');
  });

  it('refuses past dates, dates past 30 days, and a child with no route', async () => {
    on();
    expect(await code(build(rows).plans.create(STUDENT, body({ dates: ['2027-01-04'] }), parentCtx))).toBe('TRANSPORT_PLAN_DATES_OUT_OF_RANGE');
    expect(await code(build(rows).plans.create(STUDENT, body({ dates: [addIsoDays(TODAY, 31)] }), parentCtx))).toBe('TRANSPORT_PLAN_DATES_OUT_OF_RANGE');
    expect(await code(build(rows).plans.create(STUDENT, body({ dates: [addIsoDays(TODAY, 30)] }), parentCtx))).toBe('ok');
    expect(await code(build({}).plans.create(STUDENT, body(), parentCtx))).toBe('TRANSPORT_NOT_ASSIGNED');
  });

  it('refuses a direction whose trip has started today with 409, and lets the other direction through', async () => {
    on();
    const started = { ...rows, [BusKeys.live(SCHOOL, ROUTE)]: live() };
    expect(await code(build(started).plans.create(STUDENT, body({ directions: ['to_school', 'from_school'] }), parentCtx))).toBe('TRANSPORT_TRIP_STARTED');
    expect(await code(build(started).plans.create(STUDENT, body({ directions: ['from_school'] }), parentCtx))).toBe('ok');
    expect(await code(build(started).plans.create(STUDENT, body({ directions: ['to_school'], dates: ['2027-01-06'] }), parentCtx))).toBe('ok');
  });

  it('a repeat of the same mutation returns the same change', async () => {
    on();
    const changeId = planChangeId(SCHOOL, STUDENT, 'parent-user', MUTATION);
    const stored = { entityKey: PlanKeys.change(SCHOOL, STUDENT, changeId), changeId, studentId: STUDENT, routeId: ROUTE, kind: 'notRiding', directions: ['from_school'], dates: [TODAY], by: { name: 'Ana Reyes', relation: 'mother' }, createdAt: '2027-01-05T06:00:00.000Z' };
    const first = build({ ...rows, [stored.entityKey]: stored });
    expect((await first.plans.create(STUDENT, body(), parentCtx)).createdAt).toBe(stored.createdAt);
    expect(first.audit.commit).not.toHaveBeenCalled();

    // Two retries racing: the second write loses on the row's condition and reads the first back.
    const racing = build(rows, { commitError: cancelled(0) });
    racing.ddb.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => {
      if (key === stored.entityKey) return racing.audit.commit.mock.calls.length ? stored : null;
      return (rows as any)[key] ?? (key === `STUDENT#${STUDENT}` ? { guardians } : null);
    });
    expect((await racing.plans.create(STUDENT, body(), parentCtx)).changeId).toBe(changeId);
  });

  it('a repeat after the change was cancelled is refused', async () => {
    on();
    expect(await code(build(rows, { commitResult: 'already-recorded' }).plans.create(STUDENT, body(), parentCtx))).toBe('TRANSPORT_PLAN_CANCELLED');
  });
});

describe('PlanChangesService.cancel', () => {
  const changeId = planChangeId(SCHOOL, STUDENT, 'parent-user', MUTATION);
  const stored = { entityKey: PlanKeys.change(SCHOOL, STUDENT, changeId), changeId, studentId: STUDENT, routeId: ROUTE, kind: 'notRiding', directions: ['to_school'], dates: [TODAY, '2027-01-06'], by: { name: 'Ana Reyes', relation: 'mother' } };
  const rows = { [stored.entityKey]: stored };

  it('deletes the change and its route pointers, audited', async () => {
    on();
    const { plans, audit } = build(rows);
    await plans.cancel(SCHOOL, STUDENT, changeId, parentCtx);
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items.map((i: any) => i.Delete.Key.entityKey)).toEqual([
      stored.entityKey, PlanKeys.routeDay(SCHOOL, ROUTE, TODAY, STUDENT, changeId), PlanKeys.routeDay(SCHOOL, ROUTE, '2027-01-06', STUDENT, changeId),
    ]);
    expect(events[0].action).toBe('transport.plan_change_cancelled');
  });

  it('is 409 once its trip has started, 404 for no such change, and refused to another family', async () => {
    on();
    expect(await code(build({ ...rows, [BusKeys.live(SCHOOL, ROUTE)]: live() }).plans.cancel(SCHOOL, STUDENT, changeId, parentCtx))).toBe('TRANSPORT_TRIP_STARTED');
    expect(await code(build({}).plans.cancel(SCHOOL, STUDENT, changeId, parentCtx))).toBe('TRANSPORT_PLAN_NOT_FOUND');
    expect(await code(build(rows, { inScope: false }).plans.cancel(SCHOOL, STUDENT, changeId, { ...parentCtx, userId: 'stranger' }))).toBe('STUDENT_NOT_FOUND');
  });

  it('is 404 while the switch is off', async () => {
    flags({ acadTransport: 'on' });
    expect(await code(build(rows).plans.cancel(SCHOOL, STUDENT, changeId, parentCtx))).toBe('TRANSPORT_PLAN_CHANGES_DISABLED');
  });
});

describe('reads', () => {
  const changeId = planChangeId(SCHOOL, STUDENT, 'parent-user', MUTATION);
  const by = { name: 'Ana Reyes', relation: 'mother' };
  const route = { tenantId: 't', entityKey: TransportKeys.route(SCHOOL, ROUTE), schoolId: SCHOOL, routeId: ROUTE, name: 'Route A', stops: [{ stopId: 'gate', name: 'School gate' }], riderCount: 1, isActive: true, version: 1 };

  function busFor(queryItems: unknown[]) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => ({ [assignment.entityKey]: assignment, [route.entityKey]: route, [`STUDENT#${STUDENT}`]: { guardians } } as any)[key] ?? null),
      query: jest.fn().mockResolvedValue({ items: queryItems, hasMore: false }),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue(parentScope), checkStudentInScope: jest.fn().mockResolvedValue(true) };
    const identity: any = { getTenantTimezone: jest.fn().mockResolvedValue(TZ) };
    return { service: new BusTrackingService(ddb, scope, {} as any, identity, {} as any, {} as any, {} as any), ddb };
  }

  it('the student bus view lists the trips from today on the child is not riding', async () => {
    on();
    const { service, ddb } = busFor([{ changeId, directions: ['from_school', 'to_school'], dates: ['2027-01-04', TODAY], by }]);
    const view = await service.forStudent(SCHOOL, STUDENT, parentCtx);
    expect(view?.notRiding).toEqual([
      { changeId, direction: 'to_school', date: TODAY, by },
      { changeId, direction: 'from_school', date: TODAY, by },
    ]);
    expect(ddb.query.mock.calls[0][2]).toBe(PlanKeys.changePrefix(SCHOOL, STUDENT));
  });

  it('the student bus view has no notRiding while the switch is off', async () => {
    flags({ acadTransport: 'on', acadBusTracking: 'on' });
    const { service, ddb } = busFor([]);
    const view = await service.forStudent(SCHOOL, STUDENT, parentCtx);
    expect(view).not.toHaveProperty('notRiding');
    expect(ddb.query).not.toHaveBeenCalled();
  });

  function ridersFor(plan: Array<{ date: string } & Record<string, unknown>>, timeZone: string | null = TZ) {
    const rider = { studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate', startsOn: '2026-09-01' };
    const other = { ...rider, studentId: 'dddddddd-0000-4000-8000-000000000002' };
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === route.entityKey ? route : null)),
      query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: prefix.startsWith('TRANSPORT_PLAN_ROUTE#') ? plan.filter((row) => prefix === PlanKeys.routeDayPrefix(SCHOOL, ROUTE, row.date)) : prefix.startsWith('TRANSPORT_RIDER#') ? [rider, other] : [], hasMore: false })),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: 'Principal' }), checkStudentInScope: jest.fn().mockResolvedValue(true) };
    const identity: any = { getTenantTimezone: jest.fn().mockResolvedValue(timeZone) };
    return { service: new TransportService(ddb, scope, {} as any, identity, {} as any, {} as any, {} as any), ddb };
  }

  it('the route riders read gives each rider today\'s not-riding trips, without contact details', async () => {
    on();
    const { service, ddb } = ridersFor([{ studentId: STUDENT, changeId, date: TODAY, directions: ['to_school'], by }]);
    const { items } = await service.riders(SCHOOL, ROUTE, staffCtx);
    expect(items.map((r) => r.notRiding)).toEqual([[{ changeId, direction: 'to_school', date: TODAY, by }], []]);
    expect(ddb.query.mock.calls.map((c: any[]) => c[2])).toContain(PlanKeys.routeDayPrefix(SCHOOL, ROUTE, TODAY));
    expect(JSON.stringify(items)).not.toMatch(/example\.test|phone|email/);
  });

  it('the route riders read has no notRiding while the switch is off', async () => {
    flags({ acadTransport: 'on' });
    const { service } = ridersFor([]);
    const { items } = await service.riders(SCHOOL, ROUTE, staffCtx);
    expect(items[0]).not.toHaveProperty('notRiding');
  });

  describe('who collects a child', () => {
    const plan = { studentId: STUDENT, changeId, kind: 'otherCollector', collectorId: COLLECTOR, date: TODAY, dates: [TODAY], directions: ['from_school'], by };
    const collectors: any = { listCollectorsForRiders: async () => ({ [STUDENT]: { items: [{ collectorId: COLLECTOR, name: 'Pat Moss', relationship: 'Neighbour' }], neverHandTo: [] } }) };
    const who = [
      ['a leader', 'Principal', 'school', false, true],
      ['the transport office', 'Staff', 'school', true, true],
      ['a guardian', 'Parent', 'student', false, true],
      ['the accountant', 'Accountant', 'school', false, false],
      ['a teacher', 'Teacher', 'section', false, false],
      ['the student', 'Student', 'student', false, false],
    ] as const;

    it.each(who)('%s', async (_label, role, type, edits, sees) => {
      on();
      const rider = { studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate', startsOn: '2026-09-01' };
      const rows: any = { [assignment.entityKey]: assignment, [route.entityKey]: route, [`STUDENT#${STUDENT}`]: { guardians } };
      const ddb: any = {
        getClient: async () => ({}), getTableName: () => 't',
        getItem: async (_c: unknown, _t: string, key: string) => rows[key] ?? null,
        query: async (_c: unknown, _t: string, prefix: string) => ({ items: prefix.startsWith('TRANSPORT_RIDER#') ? [rider] : [plan], hasMore: false }),
      };
      const scope: any = { resolveScope: async () => ({ type, schoolId: SCHOOL, role, studentIds: [STUDENT] }), checkStudentInScope: async () => true };
      const identity: any = { getTenantTimezone: async () => TZ, checkPermission: async () => ({ allowed: edits }) };
      const context = { ...parentCtx, role };

      const view = await new BusTrackingService(ddb, scope, {} as any, identity, {} as any, {} as any, collectors).forStudent(SCHOOL, STUDENT, context);
      const { items } = await new TransportService(ddb, scope, {} as any, identity, {} as any, {} as any, collectors).riders(SCHOOL, ROUTE, context);

      expect(!!view?.otherCollector).toBe(sees);
      expect(!!items[0].otherCollector).toBe(sees);
    });

    it('a restricted guardian gets no name on the riders read', async () => {
      on();
      const rider = { studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate', startsOn: '2026-09-01' };
      const ddb: any = {
        getClient: async () => ({}), getTableName: () => 't',
        getItem: async (_c: unknown, _t: string, key: string) => (key === route.entityKey ? route : { guardians }),
        query: async (_c: unknown, _t: string, prefix: string) => ({ items: prefix.startsWith('TRANSPORT_RIDER#') ? [rider] : [plan], hasMore: false }),
      };
      const scope: any = { resolveScope: async () => parentScope };
      const identity: any = { getTenantTimezone: async () => TZ };
      const { items } = await new TransportService(ddb, scope, {} as any, identity, {} as any, {} as any, collectors).riders(SCHOOL, ROUTE, { ...parentCtx, userId: 'other-parent' });
      expect(items[0]).not.toHaveProperty('otherCollector');
    });
  });

  describe('the route riders read for a date', () => {
    const LATER = addIsoDays(TODAY, 3);
    const OTHER = 'dddddddd-0000-4000-8000-000000000002';
    const plan = [
      { studentId: STUDENT, changeId, date: TODAY, directions: ['to_school'], by },
      { studentId: OTHER, changeId, date: LATER, directions: ['from_school'], by },
    ];
    const todays = [[{ changeId, direction: 'to_school', date: TODAY, by }], []];
    const laters = [[], [{ changeId, direction: 'from_school', date: LATER, by }]];
    const dated = () => flags({ acadTransport: 'on', acadTransportPlanChanges: 'on', acadTransportRiderDays: 'on' });
    const notRiding = async (query: { date?: string }, timeZone: string | null = TZ) =>
      (await ridersFor(plan, timeZone).service.riders(SCHOOL, ROUTE, staffCtx, query)).items.map((r) => r.notRiding);

    it("shows that date's changes and not today's", async () => {
      dated();
      expect(await notRiding({ date: LATER })).toEqual(laters);
      expect(await notRiding({ date: addIsoDays(TODAY, 1) })).toEqual([[], []]);
    });

    it("shows only today's changes when no date is given", async () => {
      dated();
      expect(await notRiding({})).toEqual(todays);
    });

    it('needs no time zone for a given date, and leaves notRiding out without one', async () => {
      dated();
      expect(await notRiding({ date: LATER }, null)).toEqual(laters);
      expect(await notRiding({}, null)).toEqual([undefined, undefined]);
    });

    it('has no notRiding while the plan changes switch is off', async () => {
      flags({ acadTransport: 'on', acadTransportRiderDays: 'on' });
      const { items } = await ridersFor(plan).service.riders(SCHOOL, ROUTE, staffCtx, { date: LATER });
      expect(items[0]).not.toHaveProperty('notRiding');
    });
  });
});
