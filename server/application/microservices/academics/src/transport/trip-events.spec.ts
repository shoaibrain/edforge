/**
 * #2435 — driver delay and help events, the stand-in bus, the crew on a
 * family's bus view and the help phone, behind `acadTransportTripEvents`.
 */
import { TransportKeys } from './transport-rules';
import { BusKeys } from './bus-tracking-rules';
import { TripEventKeys, firstNameOf, standInExpiry } from './trip-events-rules';
import { BUS_LOCATION_CONSENT_VERSION, createVehicleSchema, standInSchema, transportSettingsSchema, tripEventSchema, updateVehicleSchema } from '@aibrains/shared-types';
import { BusTrackingService } from './bus-tracking.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const ROUTE = 'bbbbbbbb-0000-4000-8000-000000000001';
const VEHICLE = 'cccccccc-0000-4000-8000-000000000001';
const SPARE = 'cccccccc-0000-4000-8000-000000000002';
const STUDENT = 'dddddddd-0000-4000-8000-000000000001';
const DRIVER = 'eeeeeeee-0000-4000-8000-000000000001';
const RELIEF = 'eeeeeeee-0000-4000-8000-000000000002';
const TRIP = '99999999-0000-4000-8000-000000000001';
const MUTATION = '88888888-0000-4000-8000-000000000001';
const NOW = '2027-01-05T07:00:00.000Z';
const TODAY = '2027-01-05';
const ctx = { tenantId: 't', userId: 'driver-user', jwtToken: 'j', role: 'User', email: '' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
const on = () => flags({ acadTransport: 'on', acadBusTracking: 'on', acadTransportTripEvents: 'on' });
const off = () => flags({ acadTransport: 'on', acadBusTracking: 'on' });
const cancelled = (index: number) => Object.assign(new Error('cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: Array.from({ length: index + 1 }, (_, i) => ({ Code: i === index ? 'ConditionalCheckFailed' : 'None' })),
});
const secondsAgo = (s: number) => new Date(Date.parse(NOW) - s * 1000).toISOString();

beforeEach(() => jest.useFakeTimers({ now: new Date(NOW), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }));
afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.useRealTimers(); });

const stops = [{ stopId: 'gate', name: 'School gate' }];
const route = (over: object = {}) => ({ entityKey: TransportKeys.route(SCHOOL, ROUTE), schoolId: SCHOOL, routeId: ROUTE, name: 'Route A', stops, vehicleId: VEHICLE, driverStaffId: DRIVER, riderCount: 30, isActive: true, version: 1, ...over });
const vehicle = (id: string, over: object = {}) => ({ entityKey: TransportKeys.vehicle(SCHOOL, id), schoolId: SCHOOL, vehicleId: id, registrationNumber: id === VEHICLE ? 'BA 1 KHA 1234' : 'BA 2 KHA 5678', label: id === VEHICLE ? 'Bus 1' : 'Spare bus', seats: 40, isActive: true, ...over });
const consent = (staffId: string) => ({ staffId, consentVersion: BUS_LOCATION_CONSENT_VERSION, status: 'granted' });
const live = (over: object = {}) => ({ tenantId: 't', entityKey: BusKeys.live(SCHOOL, ROUTE), schoolId: SCHOOL, routeId: ROUTE, tripId: TRIP, direction: 'to_school', driverStaffId: DRIVER, driverUserId: 'driver-user', startedAt: secondsAgo(1800), ttl: 0, ...over });
const standIn = (over: object = {}) => ({ entityKey: TripEventKeys.standIn(SCHOOL, ROUTE, TODAY, 'to_school'), schoolId: SCHOOL, routeId: ROUTE, date: TODAY, direction: 'to_school', vehicleId: SPARE, ...over });
const delay = (over: object = {}) => ({ schoolId: SCHOOL, mutationId: MUTATION, at: secondsAgo(60), kind: 'delay', minutes: 15, reason: 'Road works', ...over }) as any;

function build(rows: Record<string, any>, opts: { staffId?: string; scope?: any; commit?: () => Promise<string>; school?: object; staffNames?: Record<string, string> } = {}) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
    getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? (key === `STUDENT#${STUDENT}` ? { guardians: [] } : null)),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const scope: any = {
    resolveScope: jest.fn().mockResolvedValue(opts.scope ?? { type: 'student', schoolId: SCHOOL, role: 'Parent', studentIds: [STUDENT] }),
    checkStudentInScope: jest.fn().mockResolvedValue(true),
  };
  const audit: any = { commit: jest.fn(opts.commit ?? (async () => 'committed')) };
  const identity: any = {
    getUserRole: jest.fn().mockResolvedValue({ role: 'Staff', staffId: opts.staffId ?? DRIVER }),
    getOwnStaffId: jest.fn().mockResolvedValue({ failed: false }),
    getUserDisplayName: jest.fn().mockResolvedValue('Asha Kumari Thapa'),
    getTenantTimezone: jest.fn().mockResolvedValue(null),
    getSchool: jest.fn().mockResolvedValue(opts.school ?? { phone: '01-5550100' }),
    getStaffIfExists: jest.fn(async (id: string) => (id === RELIEF ? { staffId: id } : null)),
    staffNamesAtSchool: jest.fn(async (_school: string, ids: string[]) => new Map(ids.flatMap((id) => (opts.staffNames?.[id] ? [[id, opts.staffNames[id]] as const] : [])))),
  };
  const alerts: any = { rideRecorded: jest.fn(), fixKept: jest.fn() };
  return { service: new BusTrackingService(ddb, scope, audit, identity, alerts, {} as any, {} as any), audit, identity, alerts };
}

const tripRows = (over: object = {}) => ({ [BusKeys.live(SCHOOL, ROUTE)]: live(over) });
const startRows = (extra: Record<string, unknown> = {}) => ({
  [TransportKeys.route(SCHOOL, ROUTE)]: route(),
  [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicle(VEHICLE, { busColour: 'Yellow' }),
  [TransportKeys.vehicle(SCHOOL, SPARE)]: vehicle(SPARE, { busColour: 'White' }),
  [BusKeys.consent(SCHOOL, DRIVER)]: consent(DRIVER),
  [BusKeys.consent(SCHOOL, RELIEF)]: consent(RELIEF),
  ...extra,
});
const putItem = (audit: any) => audit.commit.mock.calls[0][2][0].Put.Item;

describe('bodies and rules', () => {
  it('a delay is 1 to 180 minutes with a short reason; help carries no text', () => {
    expect(tripEventSchema.safeParse(delay()).success).toBe(true);
    expect(tripEventSchema.safeParse(delay({ minutes: 0 })).success).toBe(false);
    expect(tripEventSchema.safeParse(delay({ minutes: 181 })).success).toBe(false);
    expect(tripEventSchema.safeParse(delay({ reason: 'x'.repeat(121) })).success).toBe(false);
    expect(tripEventSchema.safeParse({ schoolId: SCHOOL, mutationId: MUTATION, at: NOW, kind: 'help' }).success).toBe(true);
    expect(tripEventSchema.safeParse({ schoolId: SCHOOL, mutationId: MUTATION, at: NOW, kind: 'help', reason: 'x' }).success).toBe(false);
    expect(tripEventSchema.safeParse({ schoolId: SCHOOL, mutationId: MUTATION, at: NOW, kind: 'lost' }).success).toBe(false);
  });

  it('a bus colour is at most 30 characters; a stand-in names a day and direction; a phone is digits', () => {
    const v = { schoolId: SCHOOL, registrationNumber: 'BA 1 KHA 1', label: 'Bus', seats: 30 };
    expect(createVehicleSchema.safeParse({ ...v, busColour: 'Yellow' }).success).toBe(true);
    expect(createVehicleSchema.safeParse({ ...v, busColour: 'x'.repeat(31) }).success).toBe(false);
    expect(updateVehicleSchema.safeParse({ busColour: null, version: 1 }).success).toBe(true);
    expect(standInSchema.safeParse({ schoolId: SCHOOL, date: TODAY, direction: 'to_school', vehicleId: SPARE }).success).toBe(true);
    expect(standInSchema.safeParse({ schoolId: SCHOOL, date: TODAY, direction: 'both', vehicleId: SPARE }).success).toBe(false);
    expect(transportSettingsSchema.safeParse({ schoolId: SCHOOL, transportPhone: '+977 1-555 0100' }).success).toBe(true);
    expect(transportSettingsSchema.safeParse({ schoolId: SCHOOL, transportPhone: 'call me' }).success).toBe(false);
  });

  it('the first name is the first word only; a stand-in row goes two days after its date', () => {
    expect(firstNameOf('Asha Kumari Thapa')).toBe('Asha');
    expect(firstNameOf('  ')).toBeUndefined();
    expect(firstNameOf(undefined)).toBeUndefined();
    expect(standInExpiry('2027-01-05')).toBe(Date.parse('2027-01-08T00:00:00.000Z') / 1000);
  });
});

describe('switch off', () => {
  it('the new routes answer 404 and a trip starts and reads exactly as before, even with a stand-in row left behind', async () => {
    off();
    const { service, audit } = build({ ...startRows({ [TripEventKeys.standIn(SCHOOL, ROUTE, TODAY, 'to_school')]: standIn() }), ...tripRows() });
    expect(await code(service.recordEvent(ROUTE, TRIP, delay(), ctx))).toBe('TRANSPORT_TRIP_EVENTS_DISABLED');
    expect(await code(service.setStandIn(ROUTE, { schoolId: SCHOOL, date: TODAY, direction: 'to_school', vehicleId: SPARE }, ctx))).toBe('TRANSPORT_TRIP_EVENTS_DISABLED');
    expect(await code(service.clearStandIn(ROUTE, { schoolId: SCHOOL, date: TODAY, direction: 'to_school' }, ctx))).toBe('TRANSPORT_TRIP_EVENTS_DISABLED');
    expect(await code(service.saveSettings({ schoolId: SCHOOL, transportPhone: '01-5550199' }, ctx))).toBe('TRANSPORT_TRIP_EVENTS_DISABLED');
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('with the switch off a started trip keeps the route vehicle, snapshots nothing and returns no phone', async () => {
    off();
    const { service, audit, identity } = build(startRows({ [TripEventKeys.standIn(SCHOOL, ROUTE, TODAY, 'to_school')]: standIn() }));
    const trip = await service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, ctx);
    expect(Object.keys(trip).sort()).toEqual(['direction', 'routeId', 'stale', 'startedAt', 'tripId', 'vehicleId']);
    expect(putItem(audit)).not.toHaveProperty('crew');
    expect(putItem(audit).vehicleId).toBe(VEHICLE);
    expect(identity.getUserDisplayName).not.toHaveBeenCalled();
  });

  it('with the switch off the family view has no crew and the trip no event fields', async () => {
    off();
    const rows = {
      [TransportKeys.assignment(SCHOOL, STUDENT)]: { routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate' },
      [TransportKeys.route(SCHOOL, ROUTE)]: route(),
      ...tripRows({ delayMinutes: 10, delayAt: secondsAgo(60), crew: { driverFirstName: 'Asha', plate: 'BA 1 KHA 1234' } }),
    };
    const bus = await build(rows).service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'parent' });
    expect(bus).not.toHaveProperty('crew');
    expect(bus!.trip).not.toHaveProperty('delay');
    expect(bus!.trip).not.toHaveProperty('standIn');
  });
});

describe('delay and help', () => {
  it('records without messaging anyone: no alert is asked for', async () => {
    on();
    const delayed = build(tripRows());
    await delayed.service.recordEvent(ROUTE, TRIP, delay(), ctx);
    const asked = build(tripRows());
    await asked.service.recordEvent(ROUTE, TRIP, { schoolId: SCHOOL, mutationId: MUTATION, at: secondsAgo(30), kind: 'help' }, ctx);
    for (const { alerts } of [delayed, asked]) {
      expect(alerts.rideRecorded).not.toHaveBeenCalled();
      expect(alerts.fixKept).not.toHaveBeenCalled();
    }
  });

  it('the driver reports a delay: kept on the trip, audited with the mutationId, phone returned', async () => {
    on();
    const { service, audit } = build(tripRows({ delayMinutes: 15, delayReason: 'Road works', delayAt: secondsAgo(60) }));
    const out = await service.recordEvent(ROUTE, TRIP, delay(), ctx);
    expect(out.result).toBe('recorded');
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Update.UpdateExpression).toBe('SET delayMinutes = :m, delayAt = :at, delayReason = :r');
    expect(items[0].Update.ConditionExpression).toContain('delayAt < :at');
    expect(events[0]).toMatchObject({ mutationId: MUTATION, action: 'TRANSPORT_DELAY_REPORTED', after: { tripId: TRIP, minutes: 15 } });
    expect(out.trip.delay).toEqual({ minutes: 15, reason: 'Road works', at: secondsAgo(60) });
    expect(out.trip.helpPhone).toBe('01-5550100');
  });

  it('the same mutationId again is a replay; an older delay than the one held is kept out', async () => {
    on();
    const replay = build(tripRows(), { commit: async () => 'already-recorded' });
    expect((await replay.service.recordEvent(ROUTE, TRIP, delay(), ctx)).result).toBe('replayed');
    const older = build(tripRows(), { commit: async () => { throw cancelled(0); } });
    expect((await older.service.recordEvent(ROUTE, TRIP, delay(), ctx)).result).toBe('kept');
  });

  it('help sets help.at, is audited as TRANSPORT_HELP_RAISED and uses the school transport phone first', async () => {
    on();
    const rows = { ...tripRows({ helpAt: secondsAgo(30) }), [TripEventKeys.settings(SCHOOL)]: { transportPhone: '01-5550199' } };
    const { service, audit } = build(rows);
    const out = await service.recordEvent(ROUTE, TRIP, { schoolId: SCHOOL, mutationId: MUTATION, at: secondsAgo(30), kind: 'help' }, ctx);
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Update.UpdateExpression).toBe('SET helpAt = :at');
    expect(events[0]).toMatchObject({ action: 'TRANSPORT_HELP_RAISED', mutationId: MUTATION });
    expect(out.trip.help).toEqual({ at: secondsAgo(30) });
    expect(out.trip.helpPhone).toBe('01-5550199');
  });

  it('a stranger is refused; a time outside the trip is refused; an ended trip is refused', async () => {
    on();
    expect(await code(build(tripRows()).service.recordEvent(ROUTE, TRIP, delay(), { ...ctx, userId: 'someone-else' }))).toBe('TRANSPORT_NOT_TRIP_DRIVER');
    expect(await code(build(tripRows()).service.recordEvent(ROUTE, TRIP, delay({ at: secondsAgo(4000) }), ctx))).toBe('TRANSPORT_EVENT_TIME_OUTSIDE_TRIP');
    expect(await code(build({}).service.recordEvent(ROUTE, TRIP, delay(), ctx))).toBe('TRANSPORT_TRIP_ENDED');
  });
});

describe('stand-in bus', () => {
  it('a trip started on the stand-in day and direction runs with the stand-in bus and snapshots the crew', async () => {
    on();
    const { service, audit } = build(startRows({ [TripEventKeys.standIn(SCHOOL, ROUTE, TODAY, 'to_school')]: standIn() }));
    const trip = await service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, ctx);
    expect(trip.vehicleId).toBe(SPARE);
    expect(trip.standIn).toEqual({ vehicleId: SPARE, label: 'Spare bus', registrationNumber: 'BA 2 KHA 5678' });
    expect(trip.helpPhone).toBe('01-5550100');
    expect(putItem(audit).crew).toEqual({ driverFirstName: 'Asha', plate: 'BA 2 KHA 5678', busColour: 'White', busLabel: 'Spare bus' });
    expect(audit.commit.mock.calls[0][3][0].after).toMatchObject({ standInVehicleId: SPARE });
  });

  it('the crew snapshot names the bus and, with acadBusAides on, the aide by first name', async () => {
    on();
    const AIDE = 'eeeeeeee-0000-4000-8000-000000000003';
    const rows = startRows({ [TransportKeys.route(SCHOOL, ROUTE)]: route({ aideStaffId: AIDE }) });
    const off = build(rows, { staffNames: { [AIDE]: 'Walter Dawson' } });
    await off.service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, ctx);
    expect(putItem(off.audit).crew).toEqual({ driverFirstName: 'Asha', plate: 'BA 1 KHA 1234', busColour: 'Yellow', busLabel: 'Bus 1' });
    expect(off.identity.staffNamesAtSchool).not.toHaveBeenCalled();
    flags({ acadTransport: 'on', acadBusTracking: 'on', acadTransportTripEvents: 'on', acadBusAides: 'on' });
    const aides = build(rows, { staffNames: { [AIDE]: 'Walter Dawson' } });
    await aides.service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, ctx);
    expect(putItem(aides.audit).crew).toMatchObject({ aideFirstName: 'Walter', busLabel: 'Bus 1' });
  });

  it('the other direction keeps the route bus; a stand-in driver may start it and the route driver may not', async () => {
    on();
    const other = build(startRows({ [TripEventKeys.standIn(SCHOOL, ROUTE, TODAY, 'to_school')]: standIn() }));
    const back = await other.service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'from_school' }, ctx);
    expect(back.vehicleId).toBe(VEHICLE);
    expect(back.standIn).toBeNull();
    const rows = startRows({ [TripEventKeys.standIn(SCHOOL, ROUTE, TODAY, 'to_school')]: standIn({ driverStaffId: RELIEF }) });
    expect(await code(build(rows).service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, ctx))).toBe('TRANSPORT_NOT_ROUTE_DRIVER');
    expect(await code(build(rows, { staffId: RELIEF }).service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, { ...ctx, userId: 'relief-user' }))).toBe('ok');
  });

  it('a stand-in that cannot seat the riders is refused when set and again when the trip starts', async () => {
    on();
    const small = startRows({ [TransportKeys.vehicle(SCHOOL, SPARE)]: vehicle(SPARE, { seats: 20 }), [TripEventKeys.standIn(SCHOOL, ROUTE, TODAY, 'to_school')]: standIn() });
    const { service, audit } = build(small);
    expect(await code(service.setStandIn(ROUTE, { schoolId: SCHOOL, date: TODAY, direction: 'to_school', vehicleId: SPARE }, ctx))).toBe('TRANSPORT_STANDIN_TOO_SMALL');
    expect(await code(service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, ctx))).toBe('TRANSPORT_STANDIN_TOO_SMALL');
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('setting one writes a row for the day that expires, checks the driver, and refuses a past day', async () => {
    on();
    const { service, audit } = build(startRows());
    const row = await service.setStandIn(ROUTE, { schoolId: SCHOOL, date: TODAY, direction: 'to_school', vehicleId: SPARE, driverStaffId: RELIEF }, ctx);
    expect(row).toMatchObject({ entityKey: TripEventKeys.standIn(SCHOOL, ROUTE, TODAY, 'to_school'), vehicleId: SPARE, driverStaffId: RELIEF, ttl: standInExpiry(TODAY) });
    expect(audit.commit.mock.calls[0][3][0].action).toBe('TRANSPORT_STANDIN_SET');
    expect(await code(service.setStandIn(ROUTE, { schoolId: SCHOOL, date: TODAY, direction: 'to_school', vehicleId: SPARE, driverStaffId: 'ffffffff-0000-4000-8000-000000000009' }, ctx))).toBe('TRANSPORT_STAFF_NOT_FOUND');
    expect(await code(service.setStandIn(ROUTE, { schoolId: SCHOOL, date: '2027-01-04', direction: 'to_school', vehicleId: SPARE }, ctx))).toBe('TRANSPORT_STANDIN_DATE_PAST');
    const missing = build(startRows(), { commit: async () => { throw cancelled(0); } });
    expect(await code(missing.service.clearStandIn(ROUTE, { schoolId: SCHOOL, date: TODAY, direction: 'to_school' }, ctx))).toBe('TRANSPORT_STANDIN_NOT_FOUND');
  });

  it('the help phone can be cleared back to the school phone', async () => {
    on();
    const { service } = build({});
    expect(await service.saveSettings({ schoolId: SCHOOL, transportPhone: null }, ctx)).not.toHaveProperty('transportPhone');
    expect((await service.saveSettings({ schoolId: SCHOOL, transportPhone: '01-5550199' }, ctx)).transportPhone).toBe('01-5550199');
  });
});

describe('reading the transport settings', () => {
  it('answers the stored phone without row internals, and null when none is stored', async () => {
    on();
    const stored = { tenantId: 't', entityKey: 'k', transportPhone: '01-5550199', updatedAt: '2027-02-01T00:00:00.000Z', updatedBy: 'u' };
    expect(await build({ [TripEventKeys.settings(SCHOOL)]: stored }).service.settings(SCHOOL, ctx))
      .toEqual({ schoolId: SCHOOL, transportPhone: '01-5550199', updatedAt: stored.updatedAt });
    expect(await build({}).service.settings(SCHOOL, ctx)).toEqual({ schoolId: SCHOOL, transportPhone: null });
  });
});

describe('crew on the family bus view', () => {
  const rows = (guardians: object[] = []) => ({
    [TransportKeys.assignment(SCHOOL, STUDENT)]: { routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate' },
    [TransportKeys.route(SCHOOL, ROUTE)]: route(),
    ...tripRows({
      delayMinutes: 10, delayAt: secondsAgo(60), helpAt: secondsAgo(30),
      crew: { driverFirstName: 'Asha', plate: 'BA 1 KHA 1234', busColour: 'Yellow' },
    }),
    [`STUDENT#${STUDENT}`]: { guardians },
  });

  it('a guardian sees first names and the plate, the delay, but no help call, phone or staff id', async () => {
    on();
    const bus = await build(rows()).service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'parent' });
    expect(bus!.crew).toEqual({ driverFirstName: 'Asha', plate: 'BA 1 KHA 1234', busColour: 'Yellow' });
    expect(bus!.trip!.delay).toEqual({ minutes: 10, at: secondsAgo(60) });
    expect(bus!.trip).not.toHaveProperty('help');
    const text = JSON.stringify(bus);
    for (const hidden of ['Thapa', 'Kumari', DRIVER, 'driver-user', '01-555', 'helpPhone']) expect(text).not.toContain(hidden);
  });

  it('a restricted guardian gets null; a class teacher gets no crew; school staff see the help call', async () => {
    on();
    expect(await build(rows([{ userId: 'parent', contactRestricted: true }])).service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'parent' })).toBeNull();
    const teacher = await build(rows(), { scope: { type: 'section', schoolId: SCHOOL } }).service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'teacher' });
    expect(teacher!.crew).toBeNull();
    expect(teacher!.trip).toBeNull();
    const office = await build(rows(), { scope: { type: 'school', schoolId: SCHOOL } }).service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'office' });
    expect(office!.trip!.help).toEqual({ at: secondsAgo(30) });
    expect(office!.trip).not.toHaveProperty('helpPhone');
  });
});
