/**
 * #2436 — stop reached events, learned stop times and the server closing a trip nobody ended.
 */
import { TransportKeys } from './transport-rules';
import {
  AUTO_CLOSE_MARGIN_MINUTES, BusKeys, TRIP_MAX_HOURS, closeByFor, finalStop, lateMinutes, learnStopTimes, tripDone, tripExpiry,
  type TripStopTimes,
} from './bus-tracking-rules';
import { BUS_LOCATION_CONSENT_VERSION, stopTimesQuerySchema, tripStopEventsSchema } from '@aibrains/shared-types';
import { BusTrackingService } from './bus-tracking.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const ROUTE = 'bbbbbbbb-0000-4000-8000-000000000001';
const STUDENT = 'dddddddd-0000-4000-8000-000000000001';
const DRIVER = 'eeeeeeee-0000-4000-8000-000000000001';
const TRIP = '99999999-0000-4000-8000-000000000001';
const M1 = '11111111-0000-4000-8000-000000000001';
const M2 = '11111111-0000-4000-8000-000000000002';
const NOW = '2027-01-05T07:00:00.000Z';
const ctx = { tenantId: 't', userId: 'driver-user', jwtToken: 'j', role: 'User', email: '' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
const on = () => flags({ acadTransport: 'on', acadBusTracking: 'on', acadTransportStopTimes: 'on' });
const off = () => flags({ acadTransport: 'on', acadBusTracking: 'on' });
const minutesAgo = (m: number) => new Date(Date.parse(NOW) - m * 60000).toISOString();
const plus = (iso: string, m: number) => new Date(Date.parse(iso) + m * 60000).toISOString();

beforeEach(() => jest.useFakeTimers({ now: new Date(NOW), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }));
afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.useRealTimers(); });

const stops = [{ stopId: 'chowk', name: 'Main chowk' }, { stopId: 'bridge', name: 'Bridge' }, { stopId: 'gate', name: 'School gate' }];
const route = () => ({ tenantId: 't', entityKey: TransportKeys.route(SCHOOL, ROUTE), schoolId: SCHOOL, routeId: ROUTE, name: 'Route A', stops, driverStaffId: DRIVER, isActive: true, version: 1 });
const live = (over: object = {}) => ({ tenantId: 't', entityKey: BusKeys.live(SCHOOL, ROUTE), schoolId: SCHOOL, routeId: ROUTE, tripId: TRIP, direction: 'to_school', driverStaffId: DRIVER, driverUserId: 'driver-user', startedAt: minutesAgo(30), ttl: 0, ...over });
/** A past trip that reached chowk after 10 minutes, bridge after 20 and the gate after `gate` minutes. */
const past = (i: number, gate = 40): TripStopTimes => {
  const startedAt = `2027-01-0${(i % 4) + 1}T06:0${i % 10}:00.000Z`;
  return { tripId: `past-${i}`, startedAt, reached: { chowk: plus(startedAt, 10), bridge: plus(startedAt, 20), gate: plus(startedAt, gate) } };
};
const history = [past(1, 38), past(2, 40), past(3, 45)];

function build(rows: Record<string, any>, opts: { scope?: any; history?: TripStopTimes[]; failUpdate?: (input: any) => boolean } = {}) {
  const send = jest.fn(async (command: any) => {
    if (command.type === 'QueryCommand') return { Items: opts.history ?? [] };
    if (opts.failUpdate?.(command.params)) throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
    return {};
  });
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({ send }),
    getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? (key === `STUDENT#${STUDENT}` ? { guardians: [] } : null)),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: Object.values(rows).filter((r) => r?.entityKey?.startsWith(prefix)), hasMore: false })),
  };
  const scope: any = {
    resolveScope: jest.fn().mockResolvedValue(opts.scope ?? { type: 'student', schoolId: SCHOOL, role: 'Parent', studentIds: [STUDENT] }),
    checkStudentInScope: jest.fn().mockResolvedValue(true),
  };
  const audit: any = { commit: jest.fn(async () => 'committed') };
  const identity: any = {
    getUserRole: jest.fn().mockResolvedValue({ role: 'Staff', staffId: DRIVER }),
    getOwnStaffId: jest.fn().mockResolvedValue({ failed: false }),
    checkPermission: jest.fn().mockResolvedValue({ allowed: false }),
  };
  const alerts: any = { rideRecorded: jest.fn(async () => undefined), fixKept: jest.fn(async () => undefined) };
  const updates = () => send.mock.calls.map((c: any[]) => c[0]).filter((c: any) => c.type === 'UpdateCommand').map((c: any) => c.params);
  return { service: new BusTrackingService(ddb, scope, audit, identity, alerts, {} as any, {} as any), ddb, audit, send, updates, identity };
}

describe('stop time rules', () => {
  it('learns the median minutes from start per stop, ordered along the route', () => {
    expect(learnStopTimes(history)).toEqual([
      { stopId: 'chowk', medianMinutesFromStart: 10, spreadMinutes: 0, trips: 3 },
      { stopId: 'bridge', medianMinutesFromStart: 20, spreadMinutes: 0, trips: 3 },
      { stopId: 'gate', medianMinutesFromStart: 40, spreadMinutes: 4, trips: 3 },
    ]);
    const evenly = learnStopTimes([past(1, 38), past(2, 41)]);
    expect(evenly.find((s) => s.stopId === 'gate')!.medianMinutesFromStart).toBe(39.5);
    const leftOnly = { tripId: 'x', startedAt: NOW, left: { chowk: plus(NOW, 12) } };
    expect(learnStopTimes([leftOnly])).toEqual([{ stopId: 'chowk', medianMinutesFromStart: 12, spreadMinutes: 0, trips: 1 }]);
  });

  it('the spread is the interquartile range of the minutes from start, in whole minutes', () => {
    expect(learnStopTimes([past(1, 38), past(2, 41)]).find((s) => s.stopId === 'gate')!.spreadMinutes).toBe(2);
    const varied = learnStopTimes([past(1, 30), past(2, 34), past(3, 40), past(4, 46), past(5, 50)]).find((s) => s.stopId === 'gate')!;
    expect(varied).toMatchObject({ medianMinutesFromStart: 40, spreadMinutes: 12, trips: 5 });
  });

  it('a route needs three learned trips before it has a last stop or a lateness', () => {
    expect(finalStop(learnStopTimes(history))!.stopId).toBe('gate');
    expect(finalStop(learnStopTimes(history.slice(0, 2)))).toBeUndefined();
    const trip = { tripId: TRIP, startedAt: minutesAgo(30), reached: { chowk: minutesAgo(30 - 10), bridge: minutesAgo(30 - 27) } };
    expect(lateMinutes(trip, learnStopTimes(history))).toBe(7);
    expect(lateMinutes({ ...trip, reached: { chowk: minutesAgo(30 - 8) } }, learnStopTimes(history))).toBe(-2);
    expect(lateMinutes({ ...trip, reached: { chowk: minutesAgo(30 - 10) } }, learnStopTimes(history))).toBe(0);
    expect(lateMinutes(trip, learnStopTimes(history.slice(0, 2)))).toBeUndefined();
    expect(lateMinutes({ tripId: TRIP, startedAt: NOW }, learnStopTimes(history))).toBeUndefined();
  });

  it('a trip closes at the last stop\'s learned time plus the margin, sooner once it is reached, never after the cap', () => {
    const start = NOW;
    const cap = plus(start, TRIP_MAX_HOURS * 60);
    expect(closeByFor(start, [])).toBe(cap);
    expect(closeByFor(start, learnStopTimes(history))).toBe(plus(start, 40 + AUTO_CLOSE_MARGIN_MINUTES));
    expect(closeByFor(start, learnStopTimes(history), plus(start, 35))).toBe(plus(start, 35 + AUTO_CLOSE_MARGIN_MINUTES));
    const slow = learnStopTimes([past(1, 300), past(2, 300), past(3, 300)]);
    expect(closeByFor(start, slow)).toBe(cap);
    expect(tripDone({ startedAt: start, closeBy: plus(start, 70) }, new Date(plus(start, 69)))).toBe(false);
    expect(tripDone({ startedAt: start, closeBy: plus(start, 70) }, new Date(plus(start, 70)))).toBe(true);
    expect(tripDone({ startedAt: start }, new Date(cap))).toBe(true);
  });

  it('a batch holds 1 to 60 stop events of reached or left, never a position', () => {
    const event = { stopId: 'chowk', kind: 'reached', at: NOW, mutationId: M1 };
    expect(tripStopEventsSchema.safeParse({ schoolId: SCHOOL, events: [event] }).success).toBe(true);
    expect(tripStopEventsSchema.safeParse({ schoolId: SCHOOL, events: [] }).success).toBe(false);
    expect(tripStopEventsSchema.safeParse({ schoolId: SCHOOL, events: Array(61).fill(event) }).success).toBe(false);
    expect(tripStopEventsSchema.safeParse({ schoolId: SCHOOL, events: [{ ...event, kind: 'passed' }] }).success).toBe(false);
    expect(tripStopEventsSchema.safeParse({ schoolId: SCHOOL, events: [{ ...event, latitude: 1 }] }).success).toBe(false);
    expect(stopTimesQuerySchema.safeParse({ schoolId: SCHOOL, direction: 'to_school' }).success).toBe(true);
    expect(stopTimesQuerySchema.safeParse({ schoolId: SCHOOL, direction: 'sideways' }).success).toBe(false);
  });
});

describe('stop events', () => {
  const rows = (over: Record<string, any> = {}) => ({ [BusKeys.live(SCHOOL, ROUTE)]: live(), [TransportKeys.route(SCHOOL, ROUTE)]: route(), ...over });
  const event = (over: object = {}) => ({ stopId: 'chowk', kind: 'reached' as const, at: minutesAgo(20), mutationId: M1, ...over });
  const rowKey = BusKeys.stopTimes(SCHOOL, ROUTE, 'to_school', minutesAgo(30), TRIP);

  it('the trip\'s driver records a stop reached: stop and time only, on a row kept as long as the rides, earliest reach wins', async () => {
    on();
    const { service, updates, audit } = build(rows(), { history });
    const out = await service.recordStops(ROUTE, TRIP, { schoolId: SCHOOL, events: [event(), event({ stopId: 'bridge', kind: 'left', mutationId: M2 })] }, ctx);
    expect(out.results).toEqual([
      { mutationId: M1, stopId: 'chowk', result: 'recorded' },
      { mutationId: M2, stopId: 'bridge', result: 'recorded' },
    ]);
    const [ensure, reach, leave] = updates();
    expect(ensure.Key).toEqual({ tenantId: 't', entityKey: rowKey });
    expect(ensure.ExpressionAttributeValues[':ttl']).toBe(Date.parse(minutesAgo(30)) / 1000 + 90 * 86400);
    expect(reach).toMatchObject({ Key: { entityKey: rowKey }, ConditionExpression: 'attribute_not_exists(#m.#s) OR #m.#s > :at', ExpressionAttributeNames: { '#m': 'reached', '#s': 'chowk' } });
    expect(leave).toMatchObject({ ConditionExpression: 'attribute_not_exists(#m.#s) OR #m.#s < :at', ExpressionAttributeNames: { '#m': 'left', '#s': 'bridge' } });
    expect(updates()).toHaveLength(3);
    expect(JSON.stringify(updates())).not.toMatch(/latitude|longitude/);
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('a stop time already beaten is kept, not an error; an unknown stop or a time outside the trip is refused per event', async () => {
    on();
    const kept = build(rows(), { failUpdate: (input) => input.ConditionExpression?.startsWith('attribute_not_exists(#m.#s)') });
    expect((await kept.service.recordStops(ROUTE, TRIP, { schoolId: SCHOOL, events: [event()] }, ctx)).results[0].result).toBe('kept');
    const { service, updates } = build(rows());
    const out = await service.recordStops(ROUTE, TRIP, { schoolId: SCHOOL, events: [event({ stopId: 'elsewhere' }), event({ at: minutesAgo(60) })] }, ctx);
    expect(out.results.map((r) => r.code)).toEqual(['TRANSPORT_STOP_UNKNOWN', 'TRANSPORT_STOP_TIME_OUTSIDE_TRIP']);
    expect(updates()).toHaveLength(0);
  });

  it('only the driver of the running trip sends stops; a stranger is refused, an ended trip is refused', async () => {
    on();
    const body = { schoolId: SCHOOL, events: [event()] };
    const stranger = build(rows());
    expect(await code(stranger.service.recordStops(ROUTE, TRIP, body, { ...ctx, userId: 'someone' }))).toBe('TRANSPORT_NOT_TRIP_DRIVER');
    expect(stranger.updates()).toHaveLength(0);
    expect(await code(build(rows({ [BusKeys.live(SCHOOL, ROUTE)]: live({ tripId: 'newer' }) })).service.recordStops(ROUTE, TRIP, body, ctx))).toBe('TRANSPORT_TRIP_ENDED');
    expect(await code(build(rows({ [BusKeys.live(SCHOOL, ROUTE)]: live({ closeBy: minutesAgo(1) }) })).service.recordStops(ROUTE, TRIP, body, ctx))).toBe('TRANSPORT_TRIP_ENDED');
    expect(await code(build({}).service.recordStops(ROUTE, TRIP, body, ctx))).toBe('TRANSPORT_TRIP_ENDED');
  });

  it('reaching the learned last stop brings the trip\'s close time forward to that reach plus the margin', async () => {
    on();
    const { service, updates } = build(rows(), { history });
    await service.recordStops(ROUTE, TRIP, { schoolId: SCHOOL, events: [event({ stopId: 'gate', at: minutesAgo(2) })] }, ctx);
    const close = updates().find((u: any) => u.UpdateExpression === 'SET closeBy = :close, #ttl = :ttl');
    const closeBy = plus(minutesAgo(2), AUTO_CLOSE_MARGIN_MINUTES);
    expect(close).toMatchObject({ Key: { entityKey: BusKeys.live(SCHOOL, ROUTE) }, ExpressionAttributeValues: { ':close': closeBy, ':trip': TRIP } });
    expect(close.ConditionExpression).toBe('tripId = :trip AND (attribute_not_exists(closeBy) OR closeBy > :close)');
    const early = build(rows(), { history });
    await early.service.recordStops(ROUTE, TRIP, { schoolId: SCHOOL, events: [event()] }, ctx);
    expect(early.updates().some((u: any) => u.UpdateExpression?.startsWith('SET closeBy'))).toBe(false);
  });

  it('the first boarding at a rider\'s pickup stop says the bus reached it; a drop does on the way home', async () => {
    on();
    const rider = { [TransportKeys.rider(SCHOOL, ROUTE, STUDENT)]: { studentId: STUDENT, routeId: ROUTE, pickupStopId: 'chowk', dropStopId: 'bridge' } };
    const scan = (over: object = {}) => ({ code: `edforge:student:${STUDENT}`, event: 'boarded' as const, at: minutesAgo(20), mutationId: M1, ...over });
    const board = build(rows(rider));
    await board.service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [scan()] }, ctx);
    expect(board.updates().find((u: any) => u.ExpressionAttributeNames?.['#m'])).toMatchObject({ ExpressionAttributeNames: { '#m': 'reached', '#s': 'chowk' }, ExpressionAttributeValues: { ':at': minutesAgo(20) } });

    const home = build(rows({ ...rider, [BusKeys.live(SCHOOL, ROUTE)]: live({ direction: 'from_school' }) }));
    await home.service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [scan(), scan({ event: 'dropped', mutationId: M2 })] }, ctx);
    expect(home.updates().filter((u: any) => u.ExpressionAttributeNames?.['#m']).map((u: any) => u.ExpressionAttributeNames['#s'])).toEqual(['bridge']);

    const replay = build(rows(rider));
    replay.audit.commit.mockResolvedValue('already-recorded');
    await replay.service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [scan()] }, ctx);
    expect(replay.updates()).toHaveLength(0);
  });
});

describe('trip views and learned times', () => {
  const tripRow = { tripId: TRIP, startedAt: minutesAgo(30), reached: { chowk: minutesAgo(20), bridge: minutesAgo(3) }, left: { chowk: minutesAgo(19) } };
  const rows = (over: Record<string, any> = {}) => ({
    [TransportKeys.assignment(SCHOOL, STUDENT)]: { routeId: ROUTE, pickupStopId: 'chowk', dropStopId: 'chowk' },
    [TransportKeys.route(SCHOOL, ROUTE)]: route(),
    [BusKeys.live(SCHOOL, ROUTE)]: live(),
    [BusKeys.stopTimes(SCHOOL, ROUTE, 'to_school', minutesAgo(30), TRIP)]: tripRow,
    ...over,
  });

  it('a guardian sees the stops of their child\'s trip and how late it runs; a teacher sees no trip', async () => {
    on();
    const { service, send } = build(rows(), { history: [...history, { ...tripRow }] });
    const bus = await service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'parent' });
    expect(bus!.trip!.stops).toEqual([
      { stopId: 'chowk', reachedAt: minutesAgo(20), leftAt: minutesAgo(19), expectedAt: minutesAgo(20) },
      { stopId: 'bridge', reachedAt: minutesAgo(3), expectedAt: minutesAgo(10) },
      { stopId: 'gate', expectedAt: minutesAgo(-10) },
    ]);
    expect(bus!.trip!.nextStopId).toBe('gate');
    expect(bus!.trip!.lateMinutes).toBe(7);
    expect(bus!.trip).not.toHaveProperty('distanceToNextM');
    const query = send.mock.calls.map((c: any[]) => c[0]).find((c: any) => c.type === 'QueryCommand').params;
    expect(query).toMatchObject({ ExpressionAttributeValues: { ':prefix': BusKeys.stopTimesPrefix(SCHOOL, ROUTE, 'to_school') }, ScanIndexForward: false, Limit: 21 });
    const teacher = await build(rows(), { history, scope: { type: 'section', schoolId: SCHOOL, role: 'Teacher' } }).service.forStudent(SCHOOL, STUDENT, ctx);
    expect(teacher!.trip).toBeNull();
  });

  it('the next stop, its distance from the latest fix and the stop order follow the trip', async () => {
    on();
    const placed = [{ stopId: 'chowk', name: 'Main chowk', latitude: 27.7, longitude: 85.3 }, { stopId: 'bridge', name: 'Bridge' }, { stopId: 'gate', name: 'School gate', latitude: 27.71, longitude: 85.3 }];
    const fix = { recordedAt: minutesAgo(1), latitude: 27.7, longitude: 85.3 };
    const morning = build(rows({ [TransportKeys.route(SCHOOL, ROUTE)]: { ...route(), stops: placed }, [BusKeys.live(SCHOOL, ROUTE)]: live(fix) }), { history });
    const trip = (await morning.service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'parent' }))!.trip!;
    expect(trip.nextStopId).toBe('gate');
    expect(trip.distanceToNextM).toBe(1112);

    const afternoonRow = { tripId: TRIP, startedAt: minutesAgo(30), reached: { gate: minutesAgo(25) } };
    const afternoon = build(rows({
      [BusKeys.live(SCHOOL, ROUTE)]: live({ direction: 'from_school' }),
      [BusKeys.stopTimes(SCHOOL, ROUTE, 'from_school', minutesAgo(30), TRIP)]: afternoonRow,
    }));
    const pm = (await afternoon.service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'parent' }))!.trip!;
    expect(pm.stops!.map((s) => s.stopId)).toEqual(['gate', 'bridge', 'chowk']);
    expect(pm.stops!.every((s) => s.expectedAt === null)).toBe(true);
    expect(pm.nextStopId).toBe('bridge');
    expect(pm).not.toHaveProperty('lateMinutes');
  });

  it('the route\'s learned times leave out the running trip and are 404 for an unknown route', async () => {
    on();
    const { service } = build(rows(), { history: [{ ...tripRow, reached: { chowk: minutesAgo(29) } }, ...history] });
    expect((await service.stopTimes(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, ctx)).items[0]).toEqual({ stopId: 'chowk', medianMinutesFromStart: 10, spreadMinutes: 0, trips: 3 });
    expect(await code(build({}).service.stopTimes(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, ctx))).toBe('TRANSPORT_ROUTE_NOT_FOUND');
  });

  it('a trip starts with a close time from the learned last stop, its row expiring then', async () => {
    on();
    const { service, audit } = build({ [TransportKeys.route(SCHOOL, ROUTE)]: route(), [BusKeys.consent(SCHOOL, DRIVER)]: { staffId: DRIVER, consentVersion: BUS_LOCATION_CONSENT_VERSION, status: 'granted' } }, { history });
    await service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, ctx);
    const item = audit.commit.mock.calls[0][2][0].Put.Item;
    expect(item.closeBy).toBe(plus(NOW, 40 + AUTO_CLOSE_MARGIN_MINUTES));
    expect(item.ttl).toBe(Date.parse(plus(NOW, 40 + AUTO_CLOSE_MARGIN_MINUTES)) / 1000);
    expect(item.ttl).toBeLessThan(tripExpiry(NOW));
  });

  it('a trip past its close time is ended by the server when read: the row goes, audited as ended by the server', async () => {
    on();
    const due = live({ closeBy: minutesAgo(1) });
    const { service, audit } = build(rows({ [BusKeys.live(SCHOOL, ROUTE)]: due }), { history });
    const bus = await service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'parent' });
    expect(bus!.trip).toBeNull();
    const [, actor, items, events] = audit.commit.mock.calls[0];
    expect(items[0].Delete).toMatchObject({ Key: { tenantId: 't', entityKey: BusKeys.live(SCHOOL, ROUTE) }, ConditionExpression: 'tripId = :trip' });
    expect(actor.userId).toBe('system');
    expect(events[0]).toMatchObject({ action: 'TRANSPORT_TRIP_ENDED', after: { tripId: TRIP, endedBy: 'server', triggeredBy: 'parent' } });
    expect(items[1].Update).toMatchObject({
      Key: { tenantId: 't', entityKey: BusKeys.stopTimes(SCHOOL, ROUTE, 'to_school', minutesAgo(30), TRIP) },
      ExpressionAttributeValues: { ':by': 'server', ':at': NOW },
    });

    const board = build({ [BusKeys.live(SCHOOL, ROUTE)]: due, [BusKeys.live(SCHOOL, 'r2')]: live({ entityKey: BusKeys.live(SCHOOL, 'r2'), routeId: 'r2', tripId: 'other' }) }, { scope: { type: 'school', schoolId: SCHOOL, role: 'Principal' } });
    expect((await board.service.liveForSchool(SCHOOL, ctx)).items.map((t) => t.tripId)).toEqual(['other']);
    expect(board.audit.commit).toHaveBeenCalledTimes(1);

    const notYet = build(rows({ [BusKeys.live(SCHOOL, ROUTE)]: live({ closeBy: plus(NOW, 1) }) }), { history });
    expect((await notYet.service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'parent' }))!.trip).not.toBeNull();
    expect(notYet.audit.commit).not.toHaveBeenCalled();
  });

  it('a driver or the office ending a trip stamps who ended it on the trip\'s stop row', async () => {
    on();
    const driver = build(rows(), { history });
    await driver.service.endTrip(SCHOOL, ROUTE, TRIP, ctx);
    const [, actor, items, events] = driver.audit.commit.mock.calls[0];
    expect(actor.userId).toBe('driver-user');
    expect(items[1].Update.ExpressionAttributeValues).toMatchObject({ ':by': 'driver' });
    expect(events[0].after).toEqual({ tripId: TRIP, endedBy: 'driver' });
  });

  it('riders who got on and were never marked off stay readable after the server closes the trip, for school-wide staff only', async () => {
    on();
    const ride = (studentId: string, over: object = {}) => ({ entityKey: BusKeys.ride(SCHOOL, TRIP, studentId), entityType: 'TRANSPORT_RIDE', schoolId: SCHOOL, routeId: ROUTE, tripId: TRIP, studentId, direction: 'to_school', ...over });
    const S2 = 'dddddddd-0000-4000-8000-000000000002';
    const S3 = 'dddddddd-0000-4000-8000-000000000003';
    const rideRows = {
      [TransportKeys.route(SCHOOL, ROUTE)]: route(),
      a: ride(STUDENT, { boardedAt: minutesAgo(20) }),
      b: ride(S2, { boardedAt: minutesAgo(25), droppedAt: minutesAgo(2) }),
      c: ride(S3, { boardedAt: minutesAgo(28) }),
      d: ride('elsewhere', { routeId: 'other-route', boardedAt: minutesAgo(10) }),
    };
    const office = build(rideRows, { scope: { type: 'school', schoolId: SCHOOL, role: 'Principal' } });
    expect(await office.service.unaccounted(SCHOOL, ROUTE, TRIP, ctx)).toEqual({
      tripId: TRIP, running: false,
      items: [{ studentId: S3, boardedAt: minutesAgo(28) }, { studentId: STUDENT, boardedAt: minutesAgo(20) }],
    });
    expect(office.ddb.query.mock.calls[0][2]).toBe(BusKeys.ridePrefix(SCHOOL, TRIP));
    const running = build({ ...rideRows, [BusKeys.live(SCHOOL, ROUTE)]: live() }, { scope: { type: 'school', schoolId: SCHOOL, role: 'Principal' } });
    expect((await running.service.unaccounted(SCHOOL, ROUTE, TRIP, ctx)).running).toBe(true);
    expect(await code(build(rideRows).service.unaccounted(SCHOOL, ROUTE, TRIP, ctx))).toBe('TRANSPORT_LIVE_SCHOOL_ONLY');
    // Only the leaders, the transport office and that trip's crew see which children are unaccounted.
    const school = (role: string) => ({ scope: { type: 'school', schoolId: SCHOOL, role } });
    const accountant = build(rideRows, school('Accountant'));
    expect(await code(accountant.service.unaccounted(SCHOOL, ROUTE, TRIP, ctx))).toBe('TRANSPORT_LIVE_SCHOOL_ONLY');
    for (const role of ['TenantAdmin', 'VicePrincipal']) {
      expect((await build(rideRows, school(role)).service.unaccounted(SCHOOL, ROUTE, TRIP, ctx)).items).toHaveLength(2);
    }
    const manager = build(rideRows, school('TransportManager'));
    manager.identity.checkPermission.mockResolvedValue({ allowed: true });
    expect((await manager.service.unaccounted(SCHOOL, ROUTE, TRIP, ctx)).items).toHaveLength(2);
    expect(manager.identity.checkPermission).toHaveBeenCalledWith(ctx.userId, 'transport', 'manage', SCHOOL, ctx);
    const driving = build({ ...rideRows, [BusKeys.live(SCHOOL, ROUTE)]: live() });
    expect((await driving.service.unaccounted(SCHOOL, ROUTE, TRIP, { ...ctx, userId: live().driverUserId })).items).toHaveLength(2);
    // After the trip has ended, the driver who recorded its riders still sees who is left.
    const ended = build({ ...rideRows, a: ride(STUDENT, { boardedAt: minutesAgo(20), driverUserId: 'the-driver' }) });
    expect((await ended.service.unaccounted(SCHOOL, ROUTE, TRIP, { ...ctx, userId: 'the-driver' })).items.length).toBeGreaterThan(0);
    off();
    expect(await code(office.service.unaccounted(SCHOOL, ROUTE, TRIP, ctx))).toBe('TRANSPORT_STOP_TIMES_DISABLED');
  });

  it('with the switch off nothing changes: no new fields, the new routes 404, no close time and no stop writes from scans', async () => {
    off();
    const { service, send } = build(rows(), { history });
    const bus = await service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'parent' });
    expect(bus!.trip).not.toHaveProperty('stops');
    expect(bus!.trip).not.toHaveProperty('lateMinutes');
    expect(bus!.trip).not.toHaveProperty('nextStopId');
    expect(bus!.trip).not.toHaveProperty('distanceToNextM');
    expect(send).not.toHaveBeenCalled();
    expect(await code(service.recordStops(ROUTE, TRIP, { schoolId: SCHOOL, events: [{ stopId: 'chowk', kind: 'reached', at: minutesAgo(20), mutationId: M1 }] }, ctx))).toBe('TRANSPORT_STOP_TIMES_DISABLED');
    expect(await code(service.stopTimes(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, ctx))).toBe('TRANSPORT_STOP_TIMES_DISABLED');

    const ended = build(rows(), { history });
    await ended.service.endTrip(SCHOOL, ROUTE, TRIP, ctx);
    expect(ended.audit.commit.mock.calls[0][2]).toHaveLength(1);

    const start = build({ [TransportKeys.route(SCHOOL, ROUTE)]: route(), [BusKeys.consent(SCHOOL, DRIVER)]: { staffId: DRIVER, consentVersion: BUS_LOCATION_CONSENT_VERSION, status: 'granted' } }, { history });
    await start.service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, ctx);
    const item = start.audit.commit.mock.calls[0][2][0].Put.Item;
    expect(item).not.toHaveProperty('closeBy');
    expect(item.ttl).toBe(tripExpiry(NOW));

    const rider = { [TransportKeys.rider(SCHOOL, ROUTE, STUDENT)]: { studentId: STUDENT, routeId: ROUTE, pickupStopId: 'chowk', dropStopId: 'bridge' } };
    const scans = build(rows(rider));
    await scans.service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [{ code: `edforge:student:${STUDENT}`, event: 'boarded', at: minutesAgo(20), mutationId: M1 }] }, ctx);
    expect(scans.updates()).toHaveLength(0);
  });
});
