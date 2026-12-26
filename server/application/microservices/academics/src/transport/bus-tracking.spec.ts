import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { BusTrackingController } from './bus-tracking.controller';
/**
 * #1935 (C4.8) — live bus location: consent, trips, location ingest and who reads it.
 */
import { lapsedPapers } from './vehicle-papers';
import { TransportKeys } from './transport-rules';
import { TripEventKeys } from './trip-events-rules';
import { BusKeys, RIDE_RETENTION_DAYS, TRIP_MAX_HOURS, fixStale, newestUsableFix, rideExpiry, scanTimeUsable, tripExpiry, tripOver } from './bus-tracking-rules';
import { BUS_LOCATION_CONSENT_VERSION, boardingScansSchema, grantBusConsentSchema, tripLocationsSchema } from '@aibrains/shared-types';
import { BusTrackingService } from './bus-tracking.service';
import { gradeMayWalkHome, transportRulesKey } from './transport-school-rules';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const ROUTE = 'bbbbbbbb-0000-4000-8000-000000000001';
const VEHICLE = 'cccccccc-0000-4000-8000-000000000001';
const STUDENT = 'dddddddd-0000-4000-8000-000000000001';
const DRIVER = 'eeeeeeee-0000-4000-8000-000000000001';
const OTHER = 'eeeeeeee-0000-4000-8000-000000000002';
const TRIP = '99999999-0000-4000-8000-000000000001';
const NOW = '2027-01-05T07:00:00.000Z';
const ctx = { tenantId: 't', userId: 'driver-user', jwtToken: 'j', role: 'User', email: '' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
const on = () => flags({ acadTransport: 'on', acadBusTracking: 'on' });
const cancelled = (index: number) => Object.assign(new Error('cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: Array.from({ length: index + 1 }, (_, i) => ({ Code: i === index ? 'ConditionalCheckFailed' : 'None' })),
});
const alertsOf = (service: any) => service.alerts;
const secondsAgo = (s: number) => new Date(Date.parse(NOW) - s * 1000).toISOString();

beforeEach(() => jest.useFakeTimers({ now: new Date(NOW), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }));
afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.useRealTimers(); });

const stops = [{ stopId: 'gate', name: 'School gate' }, { stopId: 'chowk', name: 'Bhanu Chowk', latitude: 28.96, longitude: 80.18 }];
const route = (over: object = {}) => ({ tenantId: 't', entityKey: TransportKeys.route(SCHOOL, ROUTE), schoolId: SCHOOL, routeId: ROUTE, name: 'Route A', stops, vehicleId: VEHICLE, driverStaffId: DRIVER, riderCount: 3, isActive: true, version: 1, ...over });
const consent = (over: object = {}) => ({ tenantId: 't', entityKey: BusKeys.consent(SCHOOL, DRIVER), staffId: DRIVER, consentVersion: BUS_LOCATION_CONSENT_VERSION, status: 'granted', ...over });
const live = (over: object = {}) => ({ tenantId: 't', entityKey: BusKeys.live(SCHOOL, ROUTE), schoolId: SCHOOL, routeId: ROUTE, tripId: TRIP, direction: 'to_school', driverStaffId: DRIVER, driverUserId: 'driver-user', startedAt: secondsAgo(1800), ttl: 0, ...over });
const fix = (over: object = {}) => ({ latitude: 28.97, longitude: 80.19, recordedAt: secondsAgo(5), ...over });

function build(rows: Record<string, any>, opts: { queryByPrefix?: Record<string, unknown[]>; staffId?: string | null; scope?: any; inScope?: boolean; manager?: boolean; commitError?: Error; sendError?: Error; queryItems?: unknown[]; noStudent?: boolean; staffNames?: Record<string, string>; timeZone?: string; calendar?: (query: { from: string; to: string }) => Promise<unknown>; collectors?: any } = {}) {
  const send = jest.fn(async () => { if (opts.sendError) throw opts.sendError; return {}; });
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({ send }),
    getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? (key === `STUDENT#${STUDENT}` && !opts.noStudent ? { guardians: [] } : null)),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: opts.queryByPrefix?.[prefix] ?? opts.queryItems ?? [], hasMore: false })),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.map((k) => rows[k.entityKey]).filter(Boolean)),
  };
  const scope: any = {
    resolveScope: jest.fn().mockResolvedValue(opts.scope ?? { type: 'student', schoolId: SCHOOL, role: 'Parent', studentIds: [STUDENT] }),
    checkStudentInScope: jest.fn().mockResolvedValue(opts.inScope ?? true),
  };
  const audit: any = { commit: jest.fn(async () => { if (opts.commitError) throw opts.commitError; return 'committed'; }) };
  const staffId = opts.staffId === undefined ? DRIVER : opts.staffId;
  const identity: any = {
    getUserRole: jest.fn().mockResolvedValue(staffId === null ? null : { role: 'Staff', staffId }),
    getOwnStaffId: jest.fn().mockResolvedValue({ failed: false }),
    checkPermission: jest.fn().mockResolvedValue({ allowed: !!opts.manager }),
    getTenantTimezone: jest.fn().mockResolvedValue(opts.timeZone ?? null),
    staffNamesAtSchool: jest.fn(async (_school: string, ids: string[]) => new Map(ids.flatMap((id) => (opts.staffNames?.[id] ? [[id, opts.staffNames[id]] as const] : [])))),
  };
  const calendar: any = { range: jest.fn(async (_school: string, query: { from: string; to: string }) => (opts.calendar ? opts.calendar(query) : Promise.reject(new Error('no calendar')))) };
  const alerts: any = { rideRecorded: jest.fn(async () => undefined), rideUndone: jest.fn(async () => undefined), fixKept: jest.fn(async () => undefined) };
  return { service: new BusTrackingService(ddb, scope, audit, identity, alerts, calendar, opts.collectors ?? ({} as any)), ddb, audit, send, identity, scope, alerts };
}

describe('rules and bodies', () => {
  it('keeps the newest fix of a batch from inside the trip, not too old, not from a clock ahead', () => {
    const start = secondsAgo(1800);
    const now = new Date(NOW);
    const a = fix({ recordedAt: secondsAgo(30) });
    const b = fix({ recordedAt: secondsAgo(10), latitude: 1 });
    expect(newestUsableFix([a, b], start, now)).toBe(b);
    expect(newestUsableFix([fix({ recordedAt: secondsAgo(1900) })], start, now)).toBeUndefined();
    expect(newestUsableFix([fix({ recordedAt: secondsAgo(700) })], secondsAgo(3600), now)).toBeUndefined();
    expect(newestUsableFix([fix({ recordedAt: secondsAgo(-120) })], start, now)).toBeUndefined();
    expect(newestUsableFix([fix({ recordedAt: secondsAgo(-30) })], start, now)).toBeDefined();
  });

  it('a trip expires after its maximum length; a position goes stale after two minutes', () => {
    const start = secondsAgo(TRIP_MAX_HOURS * 3600);
    expect(tripExpiry(NOW)).toBe(Date.parse(NOW) / 1000 + TRIP_MAX_HOURS * 3600);
    expect(tripOver(start, new Date(NOW))).toBe(true);
    expect(tripOver(secondsAgo(60), new Date(NOW))).toBe(false);
    expect(fixStale(secondsAgo(30), new Date(NOW))).toBe(false);
    expect(fixStale(secondsAgo(180), new Date(NOW))).toBe(true);
    expect(fixStale(undefined, new Date(NOW))).toBe(true);
  });

  it('consent names the current text and is only ever a yes; a batch holds 1 to 20 fixes', () => {
    expect(grantBusConsentSchema.safeParse({ schoolId: SCHOOL, consentVersion: BUS_LOCATION_CONSENT_VERSION, accepted: true }).success).toBe(true);
    expect(grantBusConsentSchema.safeParse({ schoolId: SCHOOL, consentVersion: 'bus-location-v0', accepted: true }).success).toBe(false);
    expect(grantBusConsentSchema.safeParse({ schoolId: SCHOOL, consentVersion: BUS_LOCATION_CONSENT_VERSION, accepted: false }).success).toBe(false);
    expect(tripLocationsSchema.safeParse({ schoolId: SCHOOL, fixes: [] }).success).toBe(false);
    expect(tripLocationsSchema.safeParse({ schoolId: SCHOOL, fixes: Array(21).fill(fix()) }).success).toBe(false);
    expect(tripLocationsSchema.safeParse({ schoolId: SCHOOL, fixes: [fix({ latitude: 91 })] }).success).toBe(false);
    expect(tripLocationsSchema.safeParse({ schoolId: SCHOOL, fixes: [{ ...fix(), address: 'x' }] }).success).toBe(false);
  });
});

describe('BusTrackingService', () => {
  it('everything is 404 unless both acadTransport and acadBusTracking are on', async () => {
    flags({ acadTransport: 'on' });
    const { service, ddb } = build({});
    expect(await code(service.consent(SCHOOL, ctx))).toBe('BUS_TRACKING_DISABLED');
    expect(await code(service.forStudent(SCHOOL, STUDENT, ctx))).toBe('BUS_TRACKING_DISABLED');
    flags({ acadBusTracking: 'on' });
    expect(await code(service.recordLocations(ROUTE, TRIP, { schoolId: SCHOOL, fixes: [fix()] }, ctx))).toBe('BUS_TRACKING_DISABLED');
    expect(ddb.getClient).not.toHaveBeenCalled();
  });

  it('a staff member gives and withdraws their own consent; withdrawing ends their trips and deletes the position', async () => {
    on();
    const granted = build({});
    const row = await granted.service.grantConsent({ schoolId: SCHOOL, consentVersion: BUS_LOCATION_CONSENT_VERSION, accepted: true }, ctx);
    expect(row).toMatchObject({ entityKey: BusKeys.consent(SCHOOL, DRIVER), staffId: DRIVER, userId: 'driver-user', status: 'granted' });
    expect(granted.audit.commit.mock.calls[0][3][0].action).toBe('TRANSPORT_LOCATION_CONSENT_GRANTED');

    const other = live({ entityKey: BusKeys.live(SCHOOL, 'r2'), tripId: 'x', driverStaffId: OTHER });
    const w = build({ [BusKeys.consent(SCHOOL, DRIVER)]: consent() }, { queryItems: [live(), other] });
    expect(await w.service.withdrawConsent(SCHOOL, ctx)).toMatchObject({ status: 'withdrawn' });
    const items = w.audit.commit.mock.calls[0][2];
    expect(items).toHaveLength(2);
    expect(items[1]).toEqual({ Delete: { TableName: 'edforge-academics-basic', Key: { tenantId: 't', entityKey: BusKeys.live(SCHOOL, ROUTE) } } });
    expect(w.audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'TRANSPORT_LOCATION_CONSENT_WITHDRAWN', after: { tripsEnded: [TRIP] } });
    expect(await code(build({}).service.withdrawConsent(SCHOOL, ctx))).toBe('TRANSPORT_CONSENT_NOT_GIVEN');
  });

  it('only a staff member of the school has a consent', async () => {
    on();
    expect(await code(build({}, { staffId: null }).service.grantConsent({ schoolId: SCHOOL, consentVersion: BUS_LOCATION_CONSENT_VERSION, accepted: true }, ctx))).toBe('TRANSPORT_NOT_STAFF');
  });

  it('the route\'s driver with consent starts a trip that expires on its own', async () => {
    on();
    const { service, audit } = build({ [TransportKeys.route(SCHOOL, ROUTE)]: route(), [BusKeys.consent(SCHOOL, DRIVER)]: consent() });
    const trip = await service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, ctx);
    expect(trip).toMatchObject({ routeId: ROUTE, direction: 'to_school', vehicleId: VEHICLE, stale: true });
    expect(trip.position).toBeUndefined();
    const put = audit.commit.mock.calls[0][2][0].Put;
    expect(put.Item).toMatchObject({ entityKey: BusKeys.live(SCHOOL, ROUTE), driverStaffId: DRIVER, driverUserId: 'driver-user', ttl: tripExpiry(NOW) });
    expect(put.ConditionExpression).toBe('attribute_not_exists(entityKey) OR #ttl <= :now');
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'TRANSPORT_TRIP_STARTED' });
    expect(JSON.stringify(audit.commit.mock.calls[0][3])).not.toContain('latitude');
  });

  it('the vehicle\'s driver drives a route that names none', async () => {
    on();
    const rows = {
      [TransportKeys.route(SCHOOL, ROUTE)]: route({ driverStaffId: undefined }),
      [TransportKeys.vehicle(SCHOOL, VEHICLE)]: { vehicleId: VEHICLE, driverStaffId: DRIVER },
      [BusKeys.consent(SCHOOL, DRIVER)]: consent(),
    };
    expect(await code(build(rows).service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'from_school' }, ctx))).toBe('ok');
  });

  it('refuses a bus with a lapsed paper only under the switch', async () => {
    on();
    const rows = {
      [TransportKeys.route(SCHOOL, ROUTE)]: route(),
      [TransportKeys.vehicle(SCHOOL, VEHICLE)]: { vehicleId: VEHICLE },
      [BusKeys.consent(SCHOOL, DRIVER)]: consent(),
    };
    const lapsed = { schoolId: SCHOOL, documentType: 'vehicle_insurance', expiresOn: '2020-01-01', status: 'ready', isActive: true };
    const queryByPrefix = { [`RECORD_DOCUMENT#vehicle#${VEHICLE}#`]: [lapsed] };
    const body = { schoolId: SCHOOL, direction: 'to_school' as const };
    expect(await code(build(rows, { queryByPrefix }).service.startTrip(ROUTE, body, ctx))).toBe('ok');
    flags({ acadTransport: 'on', acadBusTracking: 'on', acadVehiclePaperGate: 'on' });
    expect(await code(build(rows, { queryByPrefix }).service.startTrip(ROUTE, body, ctx))).toBe('ok');
    flags({ acadTransport: 'on', acadBusTracking: 'on', acadVehiclePaperGate: 'on', acadPaperExpiryWarnings: 'on' });
    expect(await code(build(rows, { queryByPrefix }).service.startTrip(ROUTE, body, ctx))).toBe('TRANSPORT_VEHICLE_PAPER_LAPSED');
  });

  it('start refusals: not the driver, no consent, withdrawn or old consent, a trip running, a retired route', async () => {
    on();
    const rows = { [TransportKeys.route(SCHOOL, ROUTE)]: route(), [BusKeys.consent(SCHOOL, DRIVER)]: consent() };
    const body = { schoolId: SCHOOL, direction: 'to_school' as const };
    expect(await code(build(rows, { staffId: OTHER }).service.startTrip(ROUTE, body, ctx))).toBe('TRANSPORT_NOT_ROUTE_DRIVER');
    expect(await code(build({ [TransportKeys.route(SCHOOL, ROUTE)]: route() }).service.startTrip(ROUTE, body, ctx))).toBe('TRANSPORT_CONSENT_NEEDED');
    expect(await code(build({ ...rows, [BusKeys.consent(SCHOOL, DRIVER)]: consent({ status: 'withdrawn' }) }).service.startTrip(ROUTE, body, ctx))).toBe('TRANSPORT_CONSENT_NEEDED');
    expect(await code(build({ ...rows, [BusKeys.consent(SCHOOL, DRIVER)]: consent({ consentVersion: 'bus-location-v0' }) }).service.startTrip(ROUTE, body, ctx))).toBe('TRANSPORT_CONSENT_NEEDED');
    expect(await code(build(rows, { commitError: cancelled(0) }).service.startTrip(ROUTE, body, ctx))).toBe('TRANSPORT_TRIP_RUNNING');
    expect(await code(build({ ...rows, [TransportKeys.route(SCHOOL, ROUTE)]: route({ isActive: false }) }).service.startTrip(ROUTE, body, ctx))).toBe('TRANSPORT_ROUTE_NOT_FOUND');
  });

  it('the route\'s new driver takes over a trip still running under the old one; the same driver gets 409', async () => {
    on();
    const rows = { [TransportKeys.route(SCHOOL, ROUTE)]: route(), [BusKeys.consent(SCHOOL, DRIVER)]: consent(), [BusKeys.live(SCHOOL, ROUTE)]: live({ driverStaffId: OTHER, driverUserId: 'old-driver' }) };
    const { service, audit } = build(rows);
    const trip = await service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'from_school' }, ctx);
    expect(trip.tripId).not.toBe(TRIP);
    const put = audit.commit.mock.calls[0][2][0].Put;
    expect(put.ConditionExpression).toBe('tripId = :old');
    expect(put.ExpressionAttributeValues).toEqual({ ':old': TRIP });
    expect(put.Item).toMatchObject({ driverStaffId: DRIVER, driverUserId: 'driver-user' });
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'TRANSPORT_TRIP_HANDED_OVER', before: { tripId: TRIP, driverStaffId: OTHER } });
    // The old driver's phone no longer matches the trip.
    const after = build({ [BusKeys.live(SCHOOL, ROUTE)]: put.Item });
    expect(await code(after.service.recordLocations(ROUTE, TRIP, { schoolId: SCHOOL, fixes: [{ latitude: 28, longitude: 80, recordedAt: secondsAgo(5) }] } as any, { ...ctx, userId: 'old-driver' }))).toBe('TRANSPORT_TRIP_ENDED');

    const same = build({ ...rows, [BusKeys.live(SCHOOL, ROUTE)]: live() }, { commitError: cancelled(0) });
    expect(await code(same.service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, ctx))).toBe('TRANSPORT_TRIP_RUNNING');
    expect(same.audit.commit.mock.calls[0][2][0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey) OR #ttl <= :now');
    const expired = build({ ...rows, [BusKeys.live(SCHOOL, ROUTE)]: live({ driverStaffId: OTHER, startedAt: secondsAgo(TRIP_MAX_HOURS * 3600 + 5) }) });
    await expired.service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'to_school' }, ctx);
    expect(expired.audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'TRANSPORT_TRIP_STARTED' });
  });

  it('a ping keeps only the newest fix, conditioned on the trip, the driver and being newer', async () => {
    on();
    const { service, send, audit } = build({ [BusKeys.live(SCHOOL, ROUTE)]: live() });
    const res = await service.recordLocations(ROUTE, TRIP, { schoolId: SCHOOL, fixes: [fix({ recordedAt: secondsAgo(40) }), fix({ recordedAt: secondsAgo(5), accuracyM: 12 })] }, ctx);
    expect(res).toEqual({ kept: true });
    const command = (send.mock.calls[0] as any)[0];
    const input = command.input ?? command.params;
    expect(input.Key).toEqual({ tenantId: 't', entityKey: BusKeys.live(SCHOOL, ROUTE) });
    expect(input.UpdateExpression).toBe('SET latitude = :lat, longitude = :lng, recordedAt = :at, accuracyM = :accuracyM REMOVE headingDeg, speedKmh');
    expect(input.ConditionExpression).toBe('tripId = :trip AND driverUserId = :me AND (attribute_not_exists(recordedAt) OR recordedAt < :at)');
    expect(input.ExpressionAttributeValues).toMatchObject({ ':trip': TRIP, ':me': 'driver-user', ':at': secondsAgo(5), ':accuracyM': 12 });
    expect(audit.commit).not.toHaveBeenCalled();
    expect(alertsOf(service).fixKept).toHaveBeenCalledWith(expect.anything(), ctx, expect.objectContaining({ tripId: TRIP }), expect.objectContaining({ recordedAt: secondsAgo(5) }));
  });

  it('a ping that is older than the kept fix, or has nothing usable, keeps nothing', async () => {
    on();
    const older = build({ [BusKeys.live(SCHOOL, ROUTE)]: live() }, { sendError: Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }) });
    expect(await older.service.recordLocations(ROUTE, TRIP, { schoolId: SCHOOL, fixes: [fix()] }, ctx)).toEqual({ kept: false });
    const stale = build({ [BusKeys.live(SCHOOL, ROUTE)]: live() });
    expect(await stale.service.recordLocations(ROUTE, TRIP, { schoolId: SCHOOL, fixes: [fix({ recordedAt: secondsAgo(1000) })] }, ctx)).toEqual({ kept: false });
    expect(stale.send).not.toHaveBeenCalled();
  });

  it('a ping for an ended, replaced or over-long trip, or from someone else, is refused', async () => {
    on();
    const body = { schoolId: SCHOOL, fixes: [fix()] };
    expect(await code(build({}).service.recordLocations(ROUTE, TRIP, body, ctx))).toBe('TRANSPORT_TRIP_ENDED');
    expect(await code(build({ [BusKeys.live(SCHOOL, ROUTE)]: live({ tripId: 'newer' }) }).service.recordLocations(ROUTE, TRIP, body, ctx))).toBe('TRANSPORT_TRIP_ENDED');
    expect(await code(build({ [BusKeys.live(SCHOOL, ROUTE)]: live({ startedAt: secondsAgo(TRIP_MAX_HOURS * 3600 + 1) }) }).service.recordLocations(ROUTE, TRIP, body, ctx))).toBe('TRANSPORT_TRIP_ENDED');
    expect(await code(build({ [BusKeys.live(SCHOOL, ROUTE)]: live({ driverUserId: 'someone' }) }).service.recordLocations(ROUTE, TRIP, body, ctx))).toBe('TRANSPORT_NOT_TRIP_DRIVER');
  });

  it('the driver or a transport manager ends a trip and the position is deleted', async () => {
    on();
    const rows = { [BusKeys.live(SCHOOL, ROUTE)]: live() };
    const driver = build(rows);
    await driver.service.endTrip(SCHOOL, ROUTE, TRIP, ctx);
    expect(driver.audit.commit.mock.calls[0][2][0].Delete).toMatchObject({ Key: { entityKey: BusKeys.live(SCHOOL, ROUTE) }, ConditionExpression: 'tripId = :trip' });
    expect(driver.audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'TRANSPORT_TRIP_ENDED', after: { endedBy: 'driver' } });
    expect(driver.identity.checkPermission).not.toHaveBeenCalled();

    const office = { ...ctx, userId: 'office' };
    const manager = build(rows, { manager: true });
    await manager.service.endTrip(SCHOOL, ROUTE, TRIP, office);
    expect(manager.identity.checkPermission).toHaveBeenCalledWith('office', 'transport', 'manage', SCHOOL, office);
    expect(manager.audit.commit.mock.calls[0][3][0].after).toMatchObject({ endedBy: 'office' });
    expect(await code(build(rows).service.endTrip(SCHOOL, ROUTE, TRIP, office))).toBe('TRANSPORT_NOT_TRIP_DRIVER');
    expect(await code(build({}).service.endTrip(SCHOOL, ROUTE, TRIP, ctx))).toBe('TRANSPORT_TRIP_ENDED');
  });

  it('a guardian sees their child\'s bus: the route, the child\'s stops and the latest position while a trip runs', async () => {
    on();
    const rows = {
      [TransportKeys.assignment(SCHOOL, STUDENT)]: { routeId: ROUTE, pickupStopId: 'chowk', dropStopId: 'chowk' },
      [TransportKeys.route(SCHOOL, ROUTE)]: route(),
      [BusKeys.live(SCHOOL, ROUTE)]: live({ latitude: 28.97, longitude: 80.19, recordedAt: secondsAgo(20), accuracyM: 8 }),
    };
    const { service, scope } = build(rows);
    const bus = await service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'parent' });
    expect(bus).toMatchObject({ studentId: STUDENT, routeId: ROUTE, routeName: 'Route A', pickupStopId: 'chowk', stops });
    expect(bus!.trip).toEqual({ routeId: ROUTE, tripId: TRIP, direction: 'to_school', startedAt: secondsAgo(1800), position: { latitude: 28.97, longitude: 80.19, accuracyM: 8, recordedAt: secondsAgo(20) }, stale: false });
    expect(JSON.stringify(bus)).not.toContain('driver');
    expect(bus!.ride).toBeNull();
    expect(scope.checkStudentInScope).toHaveBeenCalledWith(expect.anything(), STUDENT, expect.anything());
  });

  it('a guardian marked contactRestricted sees nothing of the child bus, and an unreadable student fails closed', async () => {
    on();
    const rows = (guardians: object[]) => ({
      [TransportKeys.assignment(SCHOOL, STUDENT)]: { routeId: ROUTE, pickupStopId: 'chowk', dropStopId: 'chowk' },
      [TransportKeys.route(SCHOOL, ROUTE)]: route(),
      [BusKeys.live(SCHOOL, ROUTE)]: live({ latitude: 28.97, longitude: 80.19, recordedAt: secondsAgo(20), accuracyM: 8 }),
      [`STUDENT#${STUDENT}`]: { guardians },
    });
    const restricted = [{ userId: 'parent', contactRestricted: true }, { userId: 'other-parent' }];
    const bus = await build(rows(restricted)).service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'parent' });
    expect(bus).toBeNull();
    expect(await build(Object.fromEntries(Object.entries(rows([])).filter(([k]) => !k.startsWith('STUDENT#'))), { noStudent: true }).service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'parent' })).toBeNull();
    const other = await build(rows(restricted)).service.forStudent(SCHOOL, STUDENT, { ...ctx, userId: 'other-parent' });
    expect(other!.trip).not.toBeNull();
  });

  it('a guardian of another child gets 404; no assignment or no trip gives nothing to show', async () => {
    on();
    expect(await code(build({}, { inScope: false }).service.forStudent(SCHOOL, STUDENT, ctx))).toBe('STUDENT_NOT_FOUND');
    expect(await build({}).service.forStudent(SCHOOL, STUDENT, ctx)).toBeNull();
    const overLong = build({
      [TransportKeys.assignment(SCHOOL, STUDENT)]: { routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate' },
      [TransportKeys.route(SCHOOL, ROUTE)]: route(),
      [BusKeys.live(SCHOOL, ROUTE)]: live({ startedAt: secondsAgo(TRIP_MAX_HOURS * 3600 + 5) }),
    });
    expect((await overLong.service.forStudent(SCHOOL, STUDENT, ctx))!.trip).toBeNull();
  });

  it('the school\'s live board is for school-wide staff only and drops over-long trips', async () => {
    on();
    const school = build({}, { scope: { type: 'school', schoolId: SCHOOL, role: 'Principal' }, queryItems: [live(), live({ tripId: 'old', startedAt: secondsAgo(TRIP_MAX_HOURS * 3600 + 5) })] });
    expect((await school.service.liveForSchool(SCHOOL, ctx)).items.map((t) => t.tripId)).toEqual([TRIP]);
    expect(await code(build({}, { scope: { type: 'section', schoolId: SCHOOL, role: 'Teacher' } }).service.liveForSchool(SCHOOL, ctx))).toBe('TRANSPORT_LIVE_SCHOOL_ONLY');
    expect(await code(build({}).service.liveForSchool(SCHOOL, ctx))).toBe('TRANSPORT_LIVE_SCHOOL_ONLY');
  });
});

describe('boarding scans (C4.7)', () => {
  const card = (id = STUDENT) => `edforge:student:${id}`;
  const M1 = '11111111-0000-4000-8000-000000000001';
  const M2 = '11111111-0000-4000-8000-000000000002';
  const riderRows = (over: Record<string, any> = {}) => ({
    [BusKeys.live(SCHOOL, ROUTE)]: live(),
    [TransportKeys.rider(SCHOOL, ROUTE, STUDENT)]: { studentId: STUDENT, routeId: ROUTE },
    ...over,
  });
  const scan = (over: object = {}) => ({ code: card(), event: 'boarded' as const, at: secondsAgo(60), mutationId: M1, ...over });

  it('a batch holds 1 to 50 scans of boarded or dropped; a scan time inside the trip is usable', () => {
    expect(boardingScansSchema.safeParse({ schoolId: SCHOOL, scans: [scan()] }).success).toBe(true);
    expect(boardingScansSchema.safeParse({ schoolId: SCHOOL, scans: Array(51).fill(scan()) }).success).toBe(false);
    expect(boardingScansSchema.safeParse({ schoolId: SCHOOL, scans: [scan({ event: 'present' })] }).success).toBe(false);
    expect(boardingScansSchema.safeParse({ schoolId: SCHOOL, scans: [{ ...scan(), latitude: 1 }] }).success).toBe(false);
    const now = new Date(NOW);
    expect(scanTimeUsable(secondsAgo(60), secondsAgo(1800), now)).toBe(true);
    expect(scanTimeUsable(secondsAgo(3000), secondsAgo(1800), now)).toBe(false);
    expect(scanTimeUsable(secondsAgo(-300), secondsAgo(1800), now)).toBe(false);
    expect(rideExpiry(NOW)).toBe(Date.parse(NOW) / 1000 + RIDE_RETENTION_DAYS * 86400);
  });

  it('the trip\'s driver records a rider boarding: first boarding kept, audited, no position, no roll call', async () => {
    on();
    const { service, audit, alerts: alertsOf } = build(riderRows());
    const out = await service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [scan()] }, ctx);
    expect(out.results).toEqual([{ mutationId: M1, studentId: STUDENT, result: 'recorded' }]);
    const [, , items, events] = audit.commit.mock.calls[0];
    const update = items[0].Update;
    expect(update.Key).toEqual({ tenantId: 't', entityKey: BusKeys.ride(SCHOOL, TRIP, STUDENT) });
    expect(update.ExpressionAttributeNames['#f']).toBe('boardedAt');
    expect(update.ConditionExpression).toBe('attribute_not_exists(#f) OR #f > :at');
    expect(update.ExpressionAttributeValues[':ttl']).toBe(rideExpiry(live().startedAt));
    expect(audit.commit.mock.calls[0][3][0].ttl).toBe(rideExpiry(live().startedAt));
    expect(JSON.stringify(items)).not.toMatch(/latitude|longitude/);
    expect(alertsOf.rideRecorded).toHaveBeenCalledWith(expect.anything(), ctx, expect.objectContaining({ tripId: TRIP }), STUDENT, 'boarded', secondsAgo(60));
    expect(events[0]).toMatchObject({ action: 'TRANSPORT_STUDENT_BOARDED', mutationId: M1, target: { type: 'student', id: STUDENT }, after: { tripId: TRIP, direction: 'to_school' } });
  });

  it('a drop keeps the last drop; a scan beaten by the kept time or a replay is kept, not an error', async () => {
    on();
    const drop = build(riderRows());
    await drop.service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [scan({ event: 'dropped', mutationId: M2 })] }, ctx);
    const update = drop.audit.commit.mock.calls[0][2][0].Update;
    expect(update.ExpressionAttributeNames['#f']).toBe('droppedAt');
    expect(update.ConditionExpression).toBe('attribute_not_exists(#f) OR #f < :at');
    expect(drop.audit.commit.mock.calls[0][3][0].action).toBe('TRANSPORT_STUDENT_DROPPED');

    expect((await build(riderRows(), { commitError: cancelled(0) }).service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [scan()] }, ctx)).results[0].result).toBe('kept');
    const replay = build(riderRows());
    replay.audit.commit.mockResolvedValue('already-recorded');
    expect((await replay.service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [scan()] }, ctx)).results[0].result).toBe('kept');
    expect(replay.alerts.rideRecorded).not.toHaveBeenCalled();
  });

  it('a bad card, a child not on this route, or a time outside the trip is refused per scan', async () => {
    on();
    const OFF = 'dddddddd-0000-4000-8000-000000000002';
    const { service, audit, ddb } = build(riderRows());
    const out = await service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [
      scan({ code: 'hello' }),
      scan({ code: card(OFF), mutationId: M2 }),
      scan({ at: secondsAgo(3000) }),
      scan({ code: card(OFF), event: 'dropped' }),
    ] }, ctx);
    expect(out.results.map((r) => r.code)).toEqual(['TRANSPORT_SCAN_CODE_INVALID', 'TRANSPORT_SCAN_NOT_ON_ROUTE', 'TRANSPORT_SCAN_TIME_OUTSIDE_TRIP', 'TRANSPORT_SCAN_NOT_ON_ROUTE']);
    expect(audit.commit).not.toHaveBeenCalled();
    expect(ddb.getItem.mock.calls.filter((c: any[]) => c[2] === TransportKeys.rider(SCHOOL, ROUTE, OFF))).toHaveLength(1);
  });

  it('only the driver of the running trip scans; an ended or replaced trip is refused', async () => {
    on();
    const body = { schoolId: SCHOOL, scans: [scan()] };
    expect(await code(build(riderRows()).service.recordBoarding(ROUTE, TRIP, body, { ...ctx, userId: 'someone' }))).toBe('TRANSPORT_NOT_TRIP_DRIVER');
    expect(await code(build(riderRows({ [BusKeys.live(SCHOOL, ROUTE)]: live({ tripId: 'newer' }) })).service.recordBoarding(ROUTE, TRIP, body, ctx))).toBe('TRANSPORT_TRIP_ENDED');
    expect(await code(build(riderRows({ [BusKeys.live(SCHOOL, ROUTE)]: live({ startedAt: secondsAgo(TRIP_MAX_HOURS * 3600 + 5) }) })).service.recordBoarding(ROUTE, TRIP, body, ctx))).toBe('TRANSPORT_TRIP_ENDED');
    expect(await code(build({}).service.recordBoarding(ROUTE, TRIP, body, ctx))).toBe('TRANSPORT_TRIP_ENDED');
  });

  it('the child\'s bus view shows when they got on and off the running trip, teachers included, never the position to teachers', async () => {
    on();
    const rows = {
      [TransportKeys.assignment(SCHOOL, STUDENT)]: { routeId: ROUTE, pickupStopId: 'chowk', dropStopId: 'gate' },
      [TransportKeys.route(SCHOOL, ROUTE)]: route(),
      [BusKeys.live(SCHOOL, ROUTE)]: live({ latitude: 28.97, longitude: 80.19, recordedAt: secondsAgo(20) }),
      [BusKeys.ride(SCHOOL, TRIP, STUDENT)]: { boardedAt: secondsAgo(600), ttl: 1 },
    };
    expect((await build(rows).service.forStudent(SCHOOL, STUDENT, ctx))!.ride).toEqual({ boardedAt: secondsAgo(600) });
    const teacher = await build(rows, { scope: { type: 'section', schoolId: SCHOOL, role: 'Teacher' } }).service.forStudent(SCHOOL, STUDENT, ctx);
    expect(teacher!.trip).toBeNull();
    expect(teacher!.ride).toEqual({ boardedAt: secondsAgo(600) });
  });
});

describe('bus aides (#2403)', () => {
  const AIDE = 'eeeeeeee-0000-4000-8000-000000000003';
  const ROUTE2 = 'bbbbbbbb-0000-4000-8000-000000000002';
  const VEHICLE2 = 'cccccccc-0000-4000-8000-000000000002';
  const M1 = '11111111-0000-4000-8000-000000000001';
  const aideCtx = { ...ctx, userId: 'aide-user' };
  const aidesOn = () => flags({ acadTransport: 'on', acadBusTracking: 'on', acadBusAides: 'on' });
  const tap = (over: object = {}) => ({ studentId: STUDENT, event: 'boarded' as const, at: secondsAgo(60), mutationId: M1, ...over });
  const rows = (over: Record<string, any> = {}) => ({
    [BusKeys.live(SCHOOL, ROUTE)]: live(),
    [TransportKeys.rider(SCHOOL, ROUTE, STUDENT)]: { studentId: STUDENT, routeId: ROUTE },
    [TransportKeys.route(SCHOOL, ROUTE)]: route({ aideStaffId: AIDE }),
    ...over,
  });

  it('the route\'s aide records a tap; the audit says the aide tapped', async () => {
    aidesOn();
    const { service, audit } = build(rows(), { staffId: AIDE });
    const out = await service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [tap()] }, aideCtx);
    expect(out.results).toEqual([{ mutationId: M1, studentId: STUDENT, result: 'recorded' }]);
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'TRANSPORT_STUDENT_BOARDED', after: { by: 'aide', via: 'tap', tripId: TRIP } });
  });

  it('the vehicle\'s aide works a route that names none; the route\'s own aide wins over the vehicle\'s', async () => {
    aidesOn();
    const viaVehicle = rows({ [TransportKeys.route(SCHOOL, ROUTE)]: route(), [TransportKeys.vehicle(SCHOOL, VEHICLE)]: { vehicleId: VEHICLE, aideStaffId: AIDE } });
    expect((await build(viaVehicle, { staffId: AIDE }).service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [tap()] }, aideCtx)).results[0].result).toBe('recorded');
    const overridden = rows({ [TransportKeys.route(SCHOOL, ROUTE)]: route({ aideStaffId: OTHER }), [TransportKeys.vehicle(SCHOOL, VEHICLE)]: { vehicleId: VEHICLE, aideStaffId: AIDE } });
    expect(await code(build(overridden, { staffId: AIDE }).service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [tap()] }, aideCtx))).toBe('TRANSPORT_NOT_TRIP_DRIVER');
  });

  it('the driver still scans cards and the audit says so; a stranger or a non-staff caller is refused', async () => {
    aidesOn();
    const driver = build(rows());
    const out = await driver.service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [{ code: `edforge:student:${STUDENT}`, event: 'boarded', at: secondsAgo(60), mutationId: M1 }] }, ctx);
    expect(out.results[0].result).toBe('recorded');
    expect(driver.audit.commit.mock.calls[0][3][0].after).toMatchObject({ by: 'driver', via: 'card' });
    expect(await code(build(rows(), { staffId: OTHER }).service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [tap()] }, { ...ctx, userId: 'stranger' }))).toBe('TRANSPORT_NOT_TRIP_DRIVER');
    expect(await code(build(rows(), { staffId: null }).service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [tap()] }, { ...ctx, userId: 'stranger' }))).toBe('TRANSPORT_NOT_TRIP_DRIVER');
  });

  it('a tapped child not on the route is refused per scan', async () => {
    aidesOn();
    const OFF = 'dddddddd-0000-4000-8000-000000000002';
    const out = await build(rows(), { staffId: AIDE }).service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [tap({ studentId: OFF })] }, aideCtx);
    expect(out.results[0]).toMatchObject({ result: 'refused', code: 'TRANSPORT_SCAN_NOT_ON_ROUTE' });
  });

  it('with acadBusAides off the aide is refused, a tap is refused per scan and my-trips is 404', async () => {
    on();
    expect(await code(build(rows(), { staffId: AIDE }).service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [tap()] }, aideCtx))).toBe('TRANSPORT_NOT_TRIP_DRIVER');
    const driver = build(rows());
    const out = await driver.service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [tap()] }, ctx);
    expect(out.results[0]).toMatchObject({ result: 'refused', code: 'TRANSPORT_AIDES_DISABLED' });
    expect(driver.audit.commit).not.toHaveBeenCalled();
    expect(await code(build({}).service.myTrips(SCHOOL, ctx))).toBe('TRANSPORT_AIDES_DISABLED');
  });

  it('my-trips lists only the routes the caller drives or rides as aide, with riders\' names and stops and the running trip\'s rides', async () => {
    aidesOn();
    const STUDENT2 = 'dddddddd-0000-4000-8000-000000000002';
    const mineRoute = route({ aideStaffId: AIDE, name: 'Route A' });
    const viaVehicle = route({ routeId: ROUTE2, entityKey: TransportKeys.route(SCHOOL, ROUTE2), name: 'Route B', vehicleId: VEHICLE2, driverStaffId: OTHER, aideStaffId: undefined });
    const notMine = route({ routeId: 'r3', name: 'Route C', vehicleId: undefined, driverStaffId: OTHER });
    const retired = route({ routeId: 'r4', name: 'Route D', aideStaffId: AIDE, isActive: false });
    const vehicles = [{ vehicleId: VEHICLE, label: 'Bus 1' }, { vehicleId: VEHICLE2, label: 'Bus 2', aideStaffId: AIDE }];
    const { service } = build({
      [BusKeys.live(SCHOOL, ROUTE)]: live({ latitude: 28.97, longitude: 80.19, recordedAt: secondsAgo(20) }),
      [`STUDENT#${STUDENT}`]: { studentId: STUDENT, firstName: 'Ashley', lastName: 'Greene', currentGradeLevel: '7', guardians: [{ phone: 'x' }] },
      [`STUDENT#${STUDENT2}`]: { studentId: STUDENT2, firstName: 'Ryan', lastName: 'Miller' },
    }, {
      staffId: AIDE,
      queryByPrefix: {
        [TransportKeys.routePrefix(SCHOOL)]: [viaVehicle, notMine, retired, mineRoute],
        [TransportKeys.vehiclePrefix(SCHOOL)]: vehicles,
        [TransportKeys.riderPrefix(SCHOOL, ROUTE)]: [
          { studentId: STUDENT2, routeId: ROUTE, pickupStopId: 'chowk', dropStopId: 'gate' },
          { studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate' },
        ],
        [TransportKeys.riderPrefix(SCHOOL, ROUTE2)]: [],
        [BusKeys.ridePrefix(SCHOOL, TRIP)]: [{ studentId: STUDENT, tripId: TRIP, direction: 'to_school', boardedAt: secondsAgo(300), ttl: 1 }],
        [`STUDENT_DOCUMENT#${STUDENT}#`]: [
          { documentId: 'old', documentType: 'photo', status: 'ready', schoolId: SCHOOL, createdAt: '2026-01-01T00:00:00Z' },
          { documentId: 'new', documentType: 'photo', status: 'ready', schoolId: SCHOOL, createdAt: '2026-06-01T00:00:00Z' },
          { documentId: 'scan', documentType: 'photo', status: 'scanning', schoolId: SCHOOL, createdAt: '2026-07-01T00:00:00Z' },
        ],
      },
    });
    const { items } = await service.myTrips(SCHOOL, aideCtx);
    expect(items.map((i) => [i.routeName, i.crewRole])).toEqual([['Route A', 'aide'], ['Route B', 'aide']]);
    expect(items[0]).toMatchObject({ vehicle: { vehicleId: VEHICLE, label: 'Bus 1' }, stops, trip: { tripId: TRIP, position: { latitude: 28.97 } } });
    expect(items[0].riders).toEqual([
      { studentId: STUDENT, name: 'Ashley', gradeLevel: '7', photoVersion: 'new', pickupStopId: 'gate', dropStopId: 'gate' },
      { studentId: STUDENT2, name: 'Ryan', pickupStopId: 'chowk', dropStopId: 'gate' },
    ]);
    expect(items[0].rides).toEqual([{ tripId: TRIP, direction: 'to_school', studentId: STUDENT, boardedAt: secondsAgo(300) }]);
    expect(items[1]).toMatchObject({ trip: null, rides: [], riders: [] });
    expect(JSON.stringify(items)).not.toMatch(/guardians|phone|fee/i);
  });

  it('the student bus view names the route\'s usual bus with no trip running, and null when the route has none', async () => {
    on();
    const assigned = { studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate' };
    const vehicle = { vehicleId: VEHICLE, label: 'Bus 2', registrationNumber: 'SBX 4417', busColour: 'yellow', driverStaffId: DRIVER, seats: 40 };
    const rows = { [TransportKeys.assignment(SCHOOL, STUDENT)]: assigned, [TransportKeys.route(SCHOOL, ROUTE)]: route(), [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicle };
    const view = await build(rows).service.forStudent(SCHOOL, STUDENT, ctx);
    expect(view).toMatchObject({ trip: null, bus: { label: 'Bus 2', plate: 'SBX 4417', busColour: 'yellow' } });
    expect(Object.keys(view!.bus!).sort()).toEqual(['busColour', 'label', 'plate']);
    const without = await build({ ...rows, [TransportKeys.route(SCHOOL, ROUTE)]: route({ vehicleId: undefined }) }).service.forStudent(SCHOOL, STUDENT, ctx);
    expect(without?.bus).toBeNull();
  });

  it('my-trips carries the plate and colour, and the running trip\'s stops, delay, help and school phone', async () => {
    flags({ acadTransport: 'on', acadBusTracking: 'on', acadBusAides: 'on', acadTransportTripEvents: 'on', acadTransportStopTimes: 'on' });
    const running = live({ delayMinutes: 12, delayReason: 'Traffic', delayAt: secondsAgo(60), helpAt: secondsAgo(30) });
    const { service } = build({
      [BusKeys.live(SCHOOL, ROUTE)]: running,
      [TransportKeys.route(SCHOOL, ROUTE)]: route(),
      [TripEventKeys.settings(SCHOOL)]: { transportPhone: '+1 555 0100' },
    }, {
      queryByPrefix: { [TransportKeys.routePrefix(SCHOOL)]: [route()], [TransportKeys.vehiclePrefix(SCHOOL)]: [{ vehicleId: VEHICLE, label: 'Bus 2', registrationNumber: 'SBX 4417', busColour: 'yellow' }] },
    });
    const [item] = (await service.myTrips(SCHOOL, ctx)).items;
    expect(item.vehicle).toEqual({ vehicleId: VEHICLE, label: 'Bus 2', plate: 'SBX 4417', busColour: 'yellow' });
    expect(item.trip).toMatchObject({ nextStopId: 'gate', stops: [{ stopId: 'gate', expectedAt: null }, { stopId: 'chowk', expectedAt: null }], delay: { minutes: 12, reason: 'Traffic' }, help: { at: secondsAgo(30) }, helpPhone: '+1 555 0100' });
  });

  it('my-trips leaves delay, help and the school phone off a running trip with trip events off', async () => {
    flags({ acadTransport: 'on', acadBusTracking: 'on', acadBusAides: 'on' });
    const { service } = build({
      [BusKeys.live(SCHOOL, ROUTE)]: live({ delayMinutes: 12, delayAt: secondsAgo(60), helpAt: secondsAgo(30) }),
      [TripEventKeys.settings(SCHOOL)]: { transportPhone: '+1 555 0100' },
    }, { queryByPrefix: { [TransportKeys.routePrefix(SCHOOL)]: [route()] } });
    const [item] = (await service.myTrips(SCHOOL, ctx)).items;
    expect(item.trip).toEqual(expect.objectContaining({ routeId: ROUTE }));
    for (const field of ['delay', 'help', 'helpPhone']) expect(item.trip).not.toHaveProperty(field);
  });

  it('my-trips names the driver as driver and needs a staff record', async () => {
    aidesOn();
    const { service } = build({}, { queryByPrefix: { [TransportKeys.routePrefix(SCHOOL)]: [route()] } });
    expect((await service.myTrips(SCHOOL, ctx)).items.map((i) => i.crewRole)).toEqual(['driver']);
    const full = build({ [`STUDENT#${STUDENT}`]: { studentId: STUDENT, firstName: 'Ashley', lastName: 'Greene' } }, {
      queryByPrefix: { [TransportKeys.routePrefix(SCHOOL)]: [route()], [TransportKeys.riderPrefix(SCHOOL, ROUTE)]: [{ studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate' }] },
    });
    expect((await full.service.myTrips(SCHOOL, ctx)).items[0].riders[0].name).toBe('Ashley Greene');
    expect(await code(build({}, { staffId: null }).service.myTrips(SCHOOL, ctx))).toBe('TRANSPORT_NOT_STAFF');
  });

  it('my-trips names the driver and the aide by first name only, and leaves out a name it cannot read', async () => {
    aidesOn();
    const prefixes = { [TransportKeys.routePrefix(SCHOOL)]: [route({ aideStaffId: AIDE })] };
    const named = build({}, { queryByPrefix: prefixes, staffNames: { [DRIVER]: 'Robert Turner', [AIDE]: 'Walter Dawson' } });
    expect((await named.service.myTrips(SCHOOL, ctx)).items[0]).toMatchObject({ driverFirstName: 'Robert', aideFirstName: 'Walter' });
    expect(named.identity.staffNamesAtSchool).toHaveBeenCalledWith(SCHOOL, [DRIVER, AIDE], ctx);
    const [item] = (await build({}, { queryByPrefix: prefixes }).service.myTrips(SCHOOL, ctx)).items;
    expect(item).not.toHaveProperty('driverFirstName');
    expect(item).not.toHaveProperty('aideFirstName');
  });

  it('my-trips says whether today is a school day, and the next one when it is closed', async () => {
    aidesOn();
    const days = (closed: boolean) => async ({ from }: { from: string }) => ({
      days: [
        { date: from, isInstructionalDay: !closed, ...(closed && { reason: 'holiday', name: 'Winter break' }) },
        { date: '2027-01-06', isInstructionalDay: false, reason: 'weekend' },
        { date: '2027-01-07', isInstructionalDay: true },
      ],
    });
    const open = build({}, { timeZone: 'UTC', calendar: days(false) });
    expect((await open.service.myTrips(SCHOOL, ctx)).today).toEqual({ date: '2027-01-05', isSchoolDay: true });
    const shut = build({}, { timeZone: 'UTC', calendar: days(true) });
    expect((await shut.service.myTrips(SCHOOL, ctx)).today).toEqual({ date: '2027-01-05', isSchoolDay: false, reason: 'holiday', name: 'Winter break', nextSchoolDate: '2027-01-07' });
  });

  it('my-trips still answers when the calendar or the school clock cannot be read', async () => {
    aidesOn();
    expect(await build({}, { timeZone: 'UTC' }).service.myTrips(SCHOOL, ctx)).toEqual({ items: [] });
    const noClock = build({}, { calendar: async () => ({ days: [] }) });
    expect(await noClock.service.myTrips(SCHOOL, ctx)).toEqual({ items: [] });
  });
});

describe('handovers and the empty-bus check (acadTransportHandovers)', () => {
  const OTHER = '22222222-2222-4222-8222-222222222222';
  const M = '33333333-3333-4333-8333-333333333333';
  const GRAN = 'collector-gran';
  const on2 = () => flags({ acadTransport: 'on', acadBusTracking: 'on', acadBusAides: 'on', acadCollectors: 'on', acadTransportHandovers: 'on' });
  const home = (over: object = {}) => live({ direction: 'from_school', ...over });
  const rider = (studentId: string, over: object = {}) => ({ studentId, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'chowk', ...over });
  const collectors = { listCollectorsForRiders: jest.fn(async (_s: string, ids: string[]) => Object.fromEntries(ids.map((id) => [id, { items: id === STUDENT ? [{ collectorId: GRAN, name: 'Ann Greene', relationship: 'grandparent' }] : [], neverHandTo: [] }]))) };
  const rows = (over: Record<string, any> = {}) => ({
    [BusKeys.live(SCHOOL, ROUTE)]: home(),
    [TransportKeys.rider(SCHOOL, ROUTE, STUDENT)]: rider(STUDENT),
    [TransportKeys.rider(SCHOOL, ROUTE, OTHER)]: rider(OTHER, { mayWalkHome: true }),
    ...over,
  });
  const drop = (over: object = {}) => ({ studentId: STUDENT, event: 'dropped' as const, at: secondsAgo(60), mutationId: M, ...over });
  const send = async (scans: any[], extra: Record<string, any> = {}) => {
    const built = build(rows(extra), { collectors });
    return { ...built, results: (await built.service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans }, ctx)).results };
  };

  it('a drop on the way home names someone allowed, per child, and refuses everyone else', async () => {
    on2();
    const { results, audit } = await send([
      drop(),
      drop({ handedToCollectorId: 'stranger' }),
      drop({ handedTo: 'alone' }),
      drop({ handedTo: 'school' }),
      drop({ studentId: OTHER, handedToCollectorId: GRAN }),
      drop({ handedToCollectorId: GRAN }),
      drop({ studentId: OTHER, handedTo: 'alone' }),
    ]);
    expect(results.map((r) => r.code ?? r.result)).toEqual([
      'TRANSPORT_HANDOVER_NEEDED', 'TRANSPORT_COLLECTOR_NOT_LISTED', 'TRANSPORT_WALK_HOME_NOT_ALLOWED', 'TRANSPORT_HANDOVER_NEEDED',
      'TRANSPORT_COLLECTOR_NOT_LISTED', 'recorded', 'recorded',
    ]);
    expect(audit.commit.mock.calls[0][2][0].Update.ExpressionAttributeValues).toMatchObject({ ':handedTo': 'collector', ':handedToName': 'Ann Greene', ':handedStopId': 'chowk' });
  });

  it('a child back at school after staying on the bus is handed to the school', async () => {
    on2();
    const { results } = await send([drop({ handedTo: 'school' })], { [BusKeys.ride(SCHOOL, TRIP, STUDENT)]: { staysOnBusAt: secondsAgo(600) } });
    expect(results[0].result).toBe('recorded');
  });

  it('an undo removes only a tap made before it, and a late resend of that tap stays undone', async () => {
    on2();
    const boardedAt = secondsAgo(120);
    const { audit, alerts } = await send([drop({ event: 'undo', undoes: 'boarded' })], { [BusKeys.ride(SCHOOL, TRIP, STUDENT)]: { boardedAt } });
    const update = audit.commit.mock.calls[0][2][0].Update;
    expect(update.UpdateExpression).toContain('REMOVE #f');
    expect(update.ConditionExpression).toContain('#f <= :at');
    expect(alerts.rideUndone).toHaveBeenCalled();
    const again = await send([drop()], {});
    expect(again.results[0].code).toBe('TRANSPORT_HANDOVER_NEEDED');
    const boarded = await send([drop({ event: 'boarded' })]);
    expect(boarded.audit.commit.mock.calls[0][2][0].Update.ConditionExpression).toContain('#u < :at');
  });

  it('the new events are refused with the switch off, and notAtStop needs the two-minute wait', async () => {
    on2();
    expect(boardingScansSchema.safeParse({ schoolId: SCHOOL, scans: [drop({ event: 'notAtStop', waitedSeconds: 60 })] }).success).toBe(false);
    expect(boardingScansSchema.safeParse({ schoolId: SCHOOL, scans: [drop({ event: 'notAtStop', waitedSeconds: 120 })] }).success).toBe(true);
    flags({ acadTransport: 'on', acadBusTracking: 'on', acadBusAides: 'on' });
    const { results } = await send([drop({ event: 'staysOnBus' })]);
    expect(results[0].code).toBe('TRANSPORT_HANDOVERS_DISABLED');
  });

  const rides = (list: object[]) => ({ queryByPrefix: { [BusKeys.ridePrefix(SCHOOL, TRIP)]: list }, collectors });
  const check = { schoolId: SCHOOL, checkedAt: secondsAgo(10), mutationId: M };

  it('the bus cannot be checked empty, or the trip ended by its driver, with a child still on it', async () => {
    on2();
    const { service, audit } = build(rows(), rides([{ studentId: STUDENT, routeId: ROUTE, boardedAt: secondsAgo(900) }]));
    expect(await code(service.emptyCheck(ROUTE, TRIP, check, ctx))).toBe('TRANSPORT_RIDERS_UNACCOUNTED');
    expect(await code(service.endTrip(SCHOOL, ROUTE, TRIP, ctx))).toBe('TRANSPORT_EMPTY_CHECK_NEEDED');
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('an unchecked bus cannot be ended by its driver even with no scans; the office can, and checking allows it', async () => {
    on2();
    expect(await code(build(rows(), rides([])).service.endTrip(SCHOOL, ROUTE, TRIP, ctx))).toBe('TRANSPORT_EMPTY_CHECK_NEEDED');
    const checked = build(rows({ [BusKeys.live(SCHOOL, ROUTE)]: home({ emptyCheckedAt: secondsAgo(10) }) }), rides([]));
    expect(await code(checked.service.endTrip(SCHOOL, ROUTE, TRIP, ctx))).toBe('ok');
    const office = build(rows({ [BusKeys.live(SCHOOL, ROUTE)]: home({ driverUserId: 'someone' }) }), { ...rides([]), manager: true });
    expect(await code(office.service.endTrip(SCHOOL, ROUTE, TRIP, ctx))).toBe('ok');
  });

  const log = (over: object = {}) => ({ entityKey: BusKeys.log(SCHOOL, '2027-01-05', TRIP), schoolId: SCHOOL, routeId: ROUTE, tripId: TRIP, direction: 'from_school', startedAt: secondsAgo(1800), driverUserId: 'driver-user', ...over });
  const principal = { type: 'school', schoolId: SCHOOL, role: 'Principal' };

  it('taps and the check queued without signal still land after the trip has closed, but not ones timed after it', async () => {
    on2();
    const closed = { [BusKeys.live(SCHOOL, ROUTE)]: null, [BusKeys.log(SCHOOL, '2027-01-05', TRIP)]: log({ endedAt: secondsAgo(300) }) };
    const late = build(rows(closed), { collectors, timeZone: 'UTC' });
    const { results } = await late.service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [drop({ handedToCollectorId: GRAN, at: secondsAgo(600) }), drop({ handedToCollectorId: GRAN, at: secondsAgo(60) })] }, ctx);
    expect(results.map((r) => r.code ?? r.result)).toEqual(['recorded', 'TRANSPORT_SCAN_TIME_OUTSIDE_TRIP']);
    expect(await code(late.service.emptyCheck(ROUTE, TRIP, { ...check, checkedAt: secondsAgo(400) }, ctx))).toBe('ok');
  });

  it('a trip that ended without the check shows as missed, with who was left on it', async () => {
    on2();
    const { service } = build({}, { scope: principal, timeZone: 'UTC', queryByPrefix: {
      [BusKeys.logPrefix(SCHOOL, '2027-01-05')]: [log({ endedAt: secondsAgo(60), endedBy: 'office' })],
      [BusKeys.ridePrefix(SCHOOL, TRIP)]: [{ studentId: STUDENT, boardedAt: secondsAgo(900) }],
    } });
    expect((await service.tripChecks(SCHOOL, undefined, ctx)).items).toEqual([expect.objectContaining({ status: 'missed', endedBy: 'office', leftOnBoard: [STUDENT] })]);
    expect(await code(build({}, { scope: { type: 'school', schoolId: SCHOOL, role: 'Teacher' } }).service.tripChecks(SCHOOL, undefined, ctx))).toBe('TRANSPORT_LIVE_SCHOOL_ONLY');
  });

  it('the family still sees their own child got off after the trip ended, and nothing of another child', async () => {
    on2();
    const assignment = { studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'chowk' };
    const { service, ddb } = build({
      [TransportKeys.assignment(SCHOOL, STUDENT)]: assignment,
      [TransportKeys.route(SCHOOL, ROUTE)]: route(),
      [BusKeys.ride(SCHOOL, TRIP, STUDENT)]: { droppedAt: secondsAgo(600), handedTo: 'collector', handedToName: 'Ann Greene', handedStopId: 'chowk' },
    }, { collectors, timeZone: 'UTC', queryByPrefix: { [BusKeys.logPrefix(SCHOOL, '2027-01-05')]: [log({ endedAt: secondsAgo(300) })] } });
    const view = await service.forStudent(SCHOOL, STUDENT, ctx);
    expect(view!.trip).toBeNull();
    expect(view!.today).toEqual([expect.objectContaining({ droppedAt: secondsAgo(600), handover: expect.objectContaining({ to: 'collector', name: 'Ann Greene' }) })]);
    expect(ddb.getItem.mock.calls.map((c: unknown[]) => c[2]).filter((k: string) => k.includes(OTHER))).toEqual([]);
  });

  it('a check timed after the trip closed is refused, so a missed bus stays missed', async () => {
    on2();
    const closed = { [BusKeys.live(SCHOOL, ROUTE)]: null, [BusKeys.log(SCHOOL, '2027-01-05', TRIP)]: log({ endedAt: secondsAgo(300), endedBy: 'office' }) };
    const { service, audit } = build(rows(closed), { ...rides([]), timeZone: 'UTC' });
    expect(await code(service.emptyCheck(ROUTE, TRIP, check, ctx))).toBe('TRANSPORT_SCAN_TIME_OUTSIDE_TRIP');
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('a child marked as staying on the bus counts as on board without a boarding scan', async () => {
    on2();
    const { service } = build(rows(), rides([{ studentId: STUDENT, routeId: ROUTE, staysOnBusAt: secondsAgo(300) }]));
    expect(await code(service.emptyCheck(ROUTE, TRIP, check, ctx))).toBe('TRANSPORT_RIDERS_UNACCOUNTED');
    expect(await code(service.endTrip(SCHOOL, ROUTE, TRIP, ctx))).toBe('TRANSPORT_EMPTY_CHECK_NEEDED');
  });

  it('a classroom-scope reader gets no rides of the day', async () => {
    on2();
    const { service } = build({
      [TransportKeys.assignment(SCHOOL, STUDENT)]: { studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'chowk' },
      [TransportKeys.route(SCHOOL, ROUTE)]: route(),
      [BusKeys.ride(SCHOOL, TRIP, STUDENT)]: { droppedAt: secondsAgo(600) },
    }, { collectors, timeZone: 'UTC', scope: { type: 'section', schoolId: SCHOOL, role: 'Teacher' }, queryByPrefix: { [BusKeys.logPrefix(SCHOOL, '2027-01-05')]: [log()] } });
    expect(await service.forStudent(SCHOOL, STUDENT, ctx)).not.toHaveProperty('today');
  });

  it('the office can board a child at the gate with its switch on, and nothing else', async () => {
    const atGate = async (gate: boolean, manager: boolean, scans: any[]) => {
      flags({ acadTransport: 'on', acadBusTracking: 'on', acadTransportHandovers: 'on', ...(gate && { acadTransportGateBoarding: 'on' }) });
      const { service } = build(rows({ [BusKeys.live(SCHOOL, ROUTE)]: home({ driverUserId: 'someone' }) }), { collectors, manager, staffId: null });
      return service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans }, ctx).then((r) => r.results.map((x) => x.code ?? x.result), (e) => e.response.code);
    };
    const scans = [drop({ event: 'boarded' }), drop({ handedToCollectorId: GRAN }), drop({ event: 'undo', undoes: 'dropped' })];
    expect(await atGate(true, true, scans)).toEqual(['recorded', 'TRANSPORT_GATE_BOARDING_ONLY', 'TRANSPORT_GATE_BOARDING_ONLY']);
    expect(await atGate(false, true, scans)).toBe('TRANSPORT_NOT_TRIP_DRIVER');
    expect(await atGate(true, false, scans)).toBe('TRANSPORT_NOT_TRIP_DRIVER');
  });

  it('after a trip is over the office records the missed drop and the check, in its own name', async () => {
    on2();
    const closed = rows({ [BusKeys.live(SCHOOL, ROUTE)]: null, [BusKeys.log(SCHOOL, '2027-01-05', TRIP)]: log({ endedAt: secondsAgo(300), driverUserId: 'someone' }) });
    const office = build(closed, { collectors, timeZone: 'UTC', manager: true, staffId: null });
    const { results } = await office.service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [drop({ event: 'boarded' }), drop({ handedTo: 'school' })] }, ctx);
    expect(results.map((r) => r.code ?? r.result)).toEqual(['TRANSPORT_OFFICE_CORRECTION_ONLY', 'recorded']);
    expect(await code(office.service.emptyCheck(ROUTE, TRIP, check, ctx))).toBe('ok');
    expect(office.audit.commit.mock.calls.at(-1)![3][0].after.by).toBe('office');
    expect(office.audit.commit.mock.calls.at(-1)![2][0].Update.UpdateExpression).toContain('recordedLateAt');
    const items = office.audit.commit.mock.calls.at(-1)![2];
    expect(items.some((i: any) => i.Put?.Item.entityType === 'TRANSPORT_LAST_CHECK')).toBe(false);
    expect(office.alerts.rideRecorded).not.toHaveBeenCalled();
    const lateCrew = build(rows({ [BusKeys.live(SCHOOL, ROUTE)]: null, [BusKeys.log(SCHOOL, '2027-01-05', TRIP)]: log({ endedAt: secondsAgo(300) }) }), { collectors, timeZone: 'UTC' });
    expect(await code(lateCrew.service.emptyCheck(ROUTE, TRIP, { ...check, checkedAt: secondsAgo(600) }, ctx))).toBe('ok');
    expect(lateCrew.audit.commit.mock.calls[0][2][0].Update.UpdateExpression).toContain('recordedLateAt');
    const nobody = build(closed, { collectors, timeZone: 'UTC', staffId: null });
    expect(await code(nobody.service.emptyCheck(ROUTE, TRIP, check, ctx))).toBe('TRANSPORT_NOT_TRIP_DRIVER');
    const stillRunning = build(rows({ [BusKeys.live(SCHOOL, ROUTE)]: home({ driverUserId: 'someone' }) }), { collectors, manager: true, staffId: null });
    expect(await code(stillRunning.service.emptyCheck(ROUTE, TRIP, check, ctx))).toBe('TRANSPORT_NOT_TRIP_DRIVER');
  });

  it('the office takes back only its own boarding, and a crew tap makes it the crew\'s', async () => {
    flags({ acadTransport: 'on', acadBusTracking: 'on', acadTransportHandovers: 'on', acadTransportGateBoarding: 'on' });
    const ride = BusKeys.ride(SCHOOL, TRIP, STUDENT);
    const atGate = (row: object, scans: any[]) => {
      const built = build(rows({ [BusKeys.live(SCHOOL, ROUTE)]: home({ driverUserId: 'someone' }), [ride]: row }), { collectors, manager: true, staffId: null });
      return built.service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans }, ctx).then((r) => ({ results: r.results.map((x) => x.code ?? x.result), audit: built.audit }));
    };
    const undo = [drop({ event: 'undo', undoes: 'boarded' })];
    const crews = await atGate({ boardedAt: secondsAgo(600) }, undo);
    expect(crews.results).toEqual(['TRANSPORT_GATE_OWN_ONLY']);
    expect(crews.audit.commit).not.toHaveBeenCalled();
    const own = await atGate({ boardedAt: secondsAgo(600), officeBoarded: true }, undo);
    expect(own.results).toEqual(['recorded']);
    expect(own.audit.commit.mock.calls[0][2][0].Update.ConditionExpression).toContain('attribute_exists(officeBoarded)');
    const record = await atGate({}, [drop({ event: 'boarded' })]);
    const written = record.audit.commit.mock.calls[0][2][0].Update;
    expect(written.UpdateExpression).toContain('officeBoarded = :yes');
    expect(written.ConditionExpression).toMatch(/^\(attribute_not_exists\(#f\)\) AND /);

    flags({ acadTransport: 'on', acadBusTracking: 'on', acadTransportHandovers: 'on', acadBusAides: 'on' });
    const crew = build(rows({ [BusKeys.live(SCHOOL, ROUTE)]: home(), [ride]: { boardedAt: secondsAgo(600), officeBoarded: true } }), { collectors });
    crew.audit.commit.mockRejectedValueOnce(cancelled(0));
    const said = await crew.service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [drop({ event: 'boarded' })] }, ctx);
    expect(said.results).toEqual([expect.objectContaining({ result: 'kept' })]);
    expect(crew.audit.commit.mock.calls[0][2][0].Update.UpdateExpression).toContain('REMOVE officeBoarded');
    expect(crew.audit.commit.mock.calls[1][2][0].Update).toMatchObject({ UpdateExpression: 'REMOVE officeBoarded' });
  });

  it('the office needs its own mark only to take back a boarding, not a drop', async () => {
    flags({ acadTransport: 'on', acadBusTracking: 'on', acadTransportHandovers: 'on' });
    const closed = rows({ [BusKeys.live(SCHOOL, ROUTE)]: null, [BusKeys.log(SCHOOL, '2027-01-05', TRIP)]: log({ endedAt: secondsAgo(300), driverUserId: 'someone' }), [BusKeys.ride(SCHOOL, TRIP, STUDENT)]: { boardedAt: secondsAgo(900), droppedAt: secondsAgo(600) } });
    for (const [undoes, marked] of [['dropped', false], ['boarded', true]] as const) {
      const office = build(closed, { collectors, timeZone: 'UTC', manager: true, staffId: null });
      await office.service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [drop({ event: 'undo', undoes })] }, ctx);
      const condition: string = office.audit.commit.mock.calls[0][2][0].Update.ConditionExpression;
      expect(condition.includes('attribute_exists(officeBoarded)')).toBe(marked);
    }
  });
});

describe("the school's safety rules (acadTransportRules)", () => {
  const M = '33333333-3333-4333-8333-333333333333';
  const withRules = (rules: object, over: Record<string, any> = {}) => ({
    [transportRulesKey(SCHOOL)]: { schoolId: SCHOOL, rules },
    [TransportKeys.route(SCHOOL, ROUTE)]: route(),
    [BusKeys.consent(SCHOOL, DRIVER)]: consent(),
    ...over,
  });
  const rulesOn = (over: Record<string, string> = {}) => flags({ acadTransport: 'on', acadBusTracking: 'on', acadTransportHandovers: 'on', acadTransportRules: 'on', ...over });
  const alone = (grade: string | undefined, rules: object) => build(withRules(rules, {
    [BusKeys.live(SCHOOL, ROUTE)]: live({ direction: 'from_school' }),
    [TransportKeys.rider(SCHOOL, ROUTE, STUDENT)]: { studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'chowk', mayWalkHome: true },
    [`STUDENT#${STUDENT}`]: { studentId: STUDENT, currentGradeLevel: grade },
  })).service.recordBoarding(ROUTE, TRIP, { schoolId: SCHOOL, scans: [{ studentId: STUDENT, event: 'dropped', handedTo: 'alone', at: secondsAgo(60), mutationId: M }] }, ctx)
    .then((out) => out.results[0].code ?? out.results[0].result);

  it('a child below the walk-home grade, or with no grade, is not let off alone', async () => {
    rulesOn({ acadBusAides: 'on' });
    const rules = { walkHomeFromGrade: '6' };
    expect(await alone('5', rules)).toBe('TRANSPORT_WALK_HOME_GRADE');
    expect(await alone(undefined, rules)).toBe('TRANSPORT_WALK_HOME_GRADE');
    expect(await alone('6', rules)).toBe('recorded');
    rulesOn({ acadBusAides: 'on', acadTransportRules: 'off' });
    expect(await alone('5', rules)).toBe('recorded');
  });

  it('places grades in order, and only the named code inside a shared early band', () => {
    expect(gradeMayWalkHome('Grade 7', '6')).toBe(true);
    expect(gradeMayWalkHome('UKG', '1')).toBe(false);
    expect(gradeMayWalkHome('LKG', 'UKG')).toBe(false);
    expect(gradeMayWalkHome('UKG', 'UKG')).toBe(true);
    expect(gradeMayWalkHome('7', 'not a grade')).toBe(false);
  });

  it('no trip starts without a bus aide where the school requires one', async () => {
    rulesOn();
    const body = { schoolId: SCHOOL, direction: 'from_school' as const };
    const none = build(withRules({ busAideRequired: true }));
    expect(await code(none.service.startTrip(ROUTE, body, ctx))).toBe('TRANSPORT_AIDE_REQUIRED');
    expect(none.audit.commit).not.toHaveBeenCalled();
    const aided = build(withRules({ busAideRequired: true }, { [TransportKeys.route(SCHOOL, ROUTE)]: route({ aideStaffId: OTHER }) }));
    expect(await code(aided.service.startTrip(ROUTE, body, ctx))).toBe('ok');
  });

  const crewList = async (rules: object, routeOver: object = {}, vehicle: object = {}, grade = '5') => {
    rulesOn({ acadBusAides: 'on', acadCollectors: 'on' });
    const { service } = build(withRules(rules, { [`STUDENT#${STUDENT}`]: { studentId: STUDENT, firstName: 'Ada', lastName: 'Greene', currentGradeLevel: grade } }), {
      collectors: { listCollectorsForRiders: jest.fn(async () => ({})) },
      queryByPrefix: {
        [TransportKeys.routePrefix(SCHOOL)]: [route(routeOver)],
        [TransportKeys.vehiclePrefix(SCHOOL)]: [{ vehicleId: VEHICLE, label: 'Bus 2', registrationNumber: 'SBX 4417', ...vehicle }],
        [TransportKeys.riderPrefix(SCHOOL, ROUTE)]: [{ studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'chowk', mayWalkHome: true }],
      },
    });
    return (await service.myTrips(SCHOOL, ctx)).items[0];
  };

  it("the crew's list carries the rules and takes walk home away below the grade", async () => {
    const below = await crewList({ walkHomeFromGrade: '6', noCollectPlace: 'Library' });
    expect(below.riders[0].mayWalkHome).toBe(false);
    expect(below.rules).toEqual({ walkHomeFromGrade: '6', noCollectPlace: 'Library' });
    expect((await crewList({ walkHomeFromGrade: '6' }, {}, {}, '6')).riders[0].mayWalkHome).toBe(true);
  });

  it('says an aide is missing only when neither the route nor its bus has one', async () => {
    const rules = { busAideRequired: true };
    expect((await crewList(rules)).aideMissing).toBe(true);
    expect((await crewList(rules, {}, { aideStaffId: OTHER })).aideMissing).toBeUndefined();
    expect((await crewList(rules, { aideStaffId: OTHER })).aideMissing).toBeUndefined();
  });

  it('a grade that cannot be placed may not walk home, and an aide assigned on the bus counts', async () => {
    expect(gradeMayWalkHome('not a grade', '6')).toBe(false);
    expect(gradeMayWalkHome(undefined, '6')).toBe(false);
    rulesOn();
    const t = build(withRules({ busAideRequired: true }, { [TransportKeys.vehicle(SCHOOL, VEHICLE)]: { vehicleId: VEHICLE, aideStaffId: OTHER } }));
    expect(await code(t.service.startTrip(ROUTE, { schoolId: SCHOOL, direction: 'from_school' }, ctx))).toBe('ok');
  });
});

describe('a bus with a lapsed paper', () => {
  const doc = (documentType: string, expiresOn: string, extra: object = {}) => ({ schoolId: SCHOOL, documentType, expiresOn, status: 'ready', isActive: true, ...extra }) as never;

  it('counts the newest dated paper of each kind, and only what is on file', () => {
    expect(lapsedPapers(SCHOOL, [], [], '2027-02-10')).toEqual([]);
    expect(lapsedPapers(SCHOOL, [doc('vehicle_insurance', '2027-02-09')], [], '2027-02-10')).toEqual([{ kind: 'vehicle_insurance', expiredOn: '2027-02-09' }]);
    expect(lapsedPapers(SCHOOL, [doc('vehicle_insurance', '2027-02-09'), doc('vehicle_insurance', '2028-02-09')], [], '2027-02-10')).toEqual([]);
    expect(lapsedPapers(SCHOOL, [doc('vehicle_insurance', '2027-02-10'), doc('vehicle_other', '2020-01-01')], [], '2027-02-10')).toEqual([]);
    expect(lapsedPapers(SCHOOL, [doc('vehicle_permit', '2027-01-01'), doc('vehicle_permit', '2028-01-01', { status: 'quarantined' })], [], '2027-02-10')).toHaveLength(1);
  });

  it('lets an override run until its date', () => {
    const override = { kind: 'vehicle_insurance', until: '2027-02-12' } as never;
    expect(lapsedPapers(SCHOOL, [doc('vehicle_insurance', '2027-02-09')], [override], '2027-02-12')).toEqual([]);
    expect(lapsedPapers(SCHOOL, [doc('vehicle_insurance', '2027-02-09')], [override], '2027-02-13')).toHaveLength(1);
  });

  it('lets one trip go: that route and direction, that day', () => {
    const one = { kind: 'vehicle_insurance', until: '2027-02-12', trip: { routeId: 'r1', direction: 'from_school' } } as never;
    const lapsed = (today: string, routeId: string, direction: string) =>
      lapsedPapers(SCHOOL, [doc('vehicle_insurance', '2027-02-09')], [one], today, { routeId, direction }).length;
    expect([lapsed('2027-02-12', 'r1', 'from_school'), lapsed('2027-02-12', 'r1', 'to_school'), lapsed('2027-02-12', 'r2', 'from_school'), lapsed('2027-02-13', 'r1', 'from_school')]).toEqual([0, 1, 1, 1]);
  });
});

describe('who may let a lapsed bus go', () => {
  const OTHER_STAFF = 'dddddddd-0000-4000-8000-0000000000ff';
  const today = () => new Date().toISOString().slice(0, 10);
  const body = (extra: object = {}) => ({ schoolId: SCHOOL, kind: 'vehicle_insurance' as const, until: today(), reason: 'Renewed, not uploaded', ...extra });
  const rows = (vehicle: object = {}, routeRow: object = {}) => ({
    [TransportKeys.vehicle(SCHOOL, VEHICLE)]: { vehicleId: VEHICLE, ...vehicle },
    [TransportKeys.route(SCHOOL, ROUTE)]: route(routeRow),
  });
  const rig = (r: Record<string, unknown>, opts: { manage?: boolean; edit?: boolean; staffRole?: string; staffId?: string; routes?: unknown[] } = {}) => {
    flags({ acadTransport: 'on', acadBusTracking: 'on', acadVehiclePaperGate: 'on', acadPaperExpiryWarnings: 'on' });
    const t = build(r, { staffId: opts.staffId ?? OTHER_STAFF, queryItems: opts.routes ?? [r[TransportKeys.route(SCHOOL, ROUTE)]].filter(Boolean) });
    t.identity.checkPermission = jest.fn(async (_u: string, _r: string, action: string) => ({ allowed: action === 'manage' ? !!opts.manage : opts.edit ?? true }));
    t.identity.getStaffIfExists = jest.fn(async () => ({ role: opts.staffRole ?? 'admin_staff' }));
    return t;
  };
  const tried = (t: ReturnType<typeof build>, b = body()) => code(t.service.overridePaper(VEHICLE, b, ctx));

  it('a leader or office staff, and nobody else who can edit assignments', async () => {
    expect(await tried(rig(rows()))).toBe('ok');
    expect(await tried(rig(rows(), { manage: true, staffRole: 'librarian' }))).toBe('ok');
    for (const staffRole of ['support_staff', 'librarian', 'contractor']) {
      expect(await tried(rig(rows(), { staffRole }))).toBe('TRANSPORT_PAPER_OVERRIDE_NOT_ALLOWED');
    }
    expect(await tried(rig(rows(), { edit: false }))).toBe('TRANSPORT_PAPER_OVERRIDE_NOT_ALLOWED');
  });

  it('never the driver or aide of the bus, of its route or of today\'s stand-in', async () => {
    const own = [
      rows({ driverStaffId: OTHER_STAFF }), rows({ aideStaffId: OTHER_STAFF }),
      rows({}, { driverStaffId: OTHER_STAFF, vehicleId: VEHICLE }), rows({}, { aideStaffId: OTHER_STAFF, vehicleId: VEHICLE }),
      { ...rows({}, { vehicleId: 'another' }), [TripEventKeys.standIn(SCHOOL, ROUTE, today(), 'from_school')]: { vehicleId: VEHICLE, driverStaffId: OTHER_STAFF } },
    ];
    for (const r of own) expect(await tried(rig(r, { manage: true }))).toBe('TRANSPORT_PAPER_OVERRIDE_NOT_ALLOWED');
  });

  it('not another school\'s bus, not past 30 days, and one trip only today', async () => {
    expect(await tried(rig({}, { manage: true, routes: [] }))).toBe('TRANSPORT_VEHICLE_NOT_FOUND');
    const later = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
    expect(await tried(rig(rows(), { manage: true }), body({ until: later }))).toBe('TRANSPORT_PAPER_OVERRIDE_RANGE');
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    expect(await tried(rig(rows(), { manage: true }), body({ until: tomorrow, trip: { routeId: ROUTE, direction: 'to_school' } }))).toBe('TRANSPORT_PAPER_OVERRIDE_RANGE');
  });

  it('asks edit of the route, which view alone does not pass', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, BusTrackingController.prototype.overridePaper)).toMatchObject({ resource: 'transport', action: 'edit' });
  });
});

describe('papers that do not count', () => {
  it('another school\'s paper and a removed one', () => {
    const paper = { schoolId: SCHOOL, documentType: 'vehicle_insurance', expiresOn: '2027-01-01', status: 'ready', isActive: true };
    expect(lapsedPapers(SCHOOL, [{ ...paper, schoolId: 'another' } as never], [], '2027-02-10')).toEqual([]);
    expect(lapsedPapers(SCHOOL, [{ ...paper, isActive: false } as never], [], '2027-02-10')).toEqual([]);
  });
});
