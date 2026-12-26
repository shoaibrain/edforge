/**
 * #1935 (C4.2, slice 1) — transport rules and the service's writes against a mocked table.
 */
import { TransportKeys, checkStops, normaliseRegistration } from './transport-rules';
import { assignTransportSchema, createRouteSchema, createVehicleSchema } from '@aibrains/shared-types';
import { TransportService } from './transport.service';
import { FinanceFeeReader } from './finance-fee-reader';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const ROUTE = 'bbbbbbbb-0000-4000-8000-000000000001';
const ROUTE2 = 'bbbbbbbb-0000-4000-8000-000000000002';
const VEHICLE = 'cccccccc-0000-4000-8000-000000000001';
const STUDENT = 'dddddddd-0000-4000-8000-000000000001';
const STAFF = 'eeeeeeee-0000-4000-8000-000000000001';
const FEE = 'ffffffff-0000-4000-8000-000000000001';
const OTHER_SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000002';
const ctx = { tenantId: 't', userId: 'office-1', jwtToken: 'j', role: 'User', email: '' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
const cancelled = (index: number) => Object.assign(new Error('cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: Array.from({ length: index + 1 }, (_, i) => ({ Code: i === index ? 'ConditionalCheckFailed' : 'None' })),
});
afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.useRealTimers(); });

const stops = [{ stopId: 'gate', name: 'School gate' }, { stopId: 'chowk', name: 'Bhanu Chowk', pickupTime: '07:10' }];
const routeRow = (over: object = {}) => ({ tenantId: 't', entityKey: TransportKeys.route(SCHOOL, ROUTE), entityType: 'TRANSPORT_ROUTE', schoolId: SCHOOL, routeId: ROUTE, name: 'Route A', stops, vehicleId: VEHICLE, riderCount: 0, isActive: true, version: 1, ...over });
const vehicleRow = (over: object = {}) => ({ tenantId: 't', entityKey: TransportKeys.vehicle(SCHOOL, VEHICLE), entityType: 'TRANSPORT_VEHICLE', schoolId: SCHOOL, vehicleId: VEHICLE, registrationNumber: 'BA 2 KHA 1234', label: 'Bus 1', seats: 30, isActive: true, version: 1, ...over });

describe('rules and bodies', () => {
  it('registration numbers, stops and bodies', () => {
    expect(normaliseRegistration(' ba-2  kha 1234 ')).toBe('BA 2 KHA 1234');
    expect(normaliseRegistration('बा २ ख १२३४')).toBe('बा २ ख १२३४');
    expect(() => normaliseRegistration('x')).toThrow();
    expect(checkStops(stops)).toBeNull();
    expect(checkStops([...stops, { stopId: 'gate', name: 'Other' }])).toContain('twice');
    expect(checkStops([...stops, { stopId: 'x', name: 'school GATE' }])).toContain('twice');
    expect(checkStops([{ stopId: 'a', name: 'A', latitude: 27.7 }])).toContain('latitude');
    expect(createVehicleSchema.safeParse({ schoolId: SCHOOL, registrationNumber: 'BA 1', label: 'Bus', seats: 0 }).success).toBe(false);
    expect(createRouteSchema.safeParse({ schoolId: SCHOOL, name: 'A', stops: [{ stopId: 'Gate', name: 'G' }] }).success).toBe(false);
    expect(createRouteSchema.safeParse({ schoolId: SCHOOL, name: 'A', stops: [{ stopId: 'gate', name: 'G', pickupTime: '25:00' }] }).success).toBe(false);
    expect(assignTransportSchema.safeParse({ schoolId: SCHOOL, routeId: ROUTE, pickupStopId: 'gate', extra: 1 }).success).toBe(false);
  });
});

describe('TransportService', () => {
  function build(rows: Record<string, any>, opts: { commitError?: Error; inScope?: boolean; scope?: any; queryItems?: unknown[]; staff?: boolean | 'elsewhere' | 'assigned' | 'down'; fee?: any; timeZone?: string | null; sendOk?: boolean; checkError?: Error } = {}) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
      query: jest.fn().mockResolvedValue({ items: opts.queryItems ?? [], hasMore: false }),
      updateItem: jest.fn().mockResolvedValue({}),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue(opts.scope ?? { type: 'school', schoolId: SCHOOL, role: 'Principal' }), checkStudentInScope: jest.fn().mockResolvedValue(opts.inScope ?? true) };
    const audit: any = { commit: jest.fn(async () => { if (opts.commitError) throw opts.commitError; return 'committed'; }) };
    const identity: any = {
      getTenantTimezone: jest.fn().mockResolvedValue(opts.timeZone === undefined ? 'Asia/Kathmandu' : opts.timeZone),
      getStaffIfExists: jest.fn(async () => {
        if (opts.staff === 'down') throw new Error('identity down');
        if (opts.staff === false) return null;
        if (opts.staff === 'elsewhere') return { staffId: STAFF, primarySchoolId: OTHER_SCHOOL };
        if (opts.staff === 'assigned') return { staffId: STAFF, primarySchoolId: OTHER_SCHOOL, schoolAssignments: [{ schoolId: SCHOOL }] };
        return { staffId: STAFF, primarySchoolId: SCHOOL };
      }),
    };
    const fees: any = { feeStructure: jest.fn().mockResolvedValue(opts.fee ?? null) };
    const feeSync: any = { check: jest.fn(async () => { if (opts.checkError) throw opts.checkError; }), send: jest.fn().mockResolvedValue(opts.sendOk ?? true) };
    return { service: new TransportService(ddb, scope, audit, identity, fees, feeSync, {} as any), ddb, scope, audit, fees, feeSync };
  }
  const at = (iso: string) => { jest.useFakeTimers({ now: new Date(iso), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }); };

  it('a driver or aide must work at the school: another school is 400, an assignment there counts, identity down is 503', async () => {
    flags({ acadTransport: 'on', acadBusAides: 'on' });
    const rows = { [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow(), [TransportKeys.route(SCHOOL, ROUTE)]: routeRow() };
    const driverBody = { schoolId: SCHOOL, registrationNumber: 'BA 9', label: 'Bus 9', seats: 30, driverStaffId: STAFF };
    expect(await code(build({}, { staff: 'elsewhere' }).service.createVehicle(driverBody, ctx))).toBe('TRANSPORT_STAFF_NOT_AT_SCHOOL');
    expect(await code(build({}, { staff: 'assigned' }).service.createVehicle(driverBody, ctx))).toBe('ok');
    expect(await code(build({}, { staff: 'down' }).service.createVehicle(driverBody, ctx))).toBe('STAFF_LOOKUP_UNAVAILABLE');
    expect(await code(build(rows, { staff: 'elsewhere' }).service.updateRoute(SCHOOL, ROUTE, { driverStaffId: STAFF, version: 1 }, ctx))).toBe('TRANSPORT_STAFF_NOT_AT_SCHOOL');
    expect(await code(build(rows, { staff: 'elsewhere' }).service.updateRoute(SCHOOL, ROUTE, { aideStaffId: STAFF, version: 1 }, ctx))).toBe('TRANSPORT_STAFF_NOT_AT_SCHOOL');
    expect(await code(build(rows, { staff: 'elsewhere' }).service.updateVehicle(SCHOOL, VEHICLE, { aideStaffId: STAFF, version: 1 }, ctx))).toBe('TRANSPORT_STAFF_NOT_AT_SCHOOL');
    expect(await code(build(rows, { staff: 'assigned' }).service.updateRoute(SCHOOL, ROUTE, { aideStaffId: STAFF, version: 1 }, ctx))).toBe('ok');
    expect(await code(build(rows, { staff: 'down' }).service.updateRoute(SCHOOL, ROUTE, { aideStaffId: STAFF, version: 1 }, ctx))).toBe('STAFF_LOOKUP_UNAVAILABLE');
  });

  it('everything is refused while acadTransport is off', async () => {
    flags({});
    const { service, ddb } = build({});
    expect(await code(service.vehicles(SCHOOL, ctx))).toBe('TRANSPORT_DISABLED');
    expect(await code(service.assign(STUDENT, { schoolId: SCHOOL, routeId: ROUTE, pickupStopId: 'gate' }, ctx))).toBe('TRANSPORT_DISABLED');
    expect(ddb.getClient).not.toHaveBeenCalled();
  });

  it('a bus colour is refused while acadTransportTripEvents is off, kept and cleared while it is on (#2435)', async () => {
    flags({ acadTransport: 'on' });
    expect(await code(build({}).service.createVehicle({ schoolId: SCHOOL, registrationNumber: 'BA 1', label: 'B', seats: 3, busColour: 'Yellow' }, ctx))).toBe('TRANSPORT_TRIP_EVENTS_DISABLED');
    expect(await code(build({ [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow() }).service.updateVehicle(SCHOOL, VEHICLE, { busColour: 'Yellow', version: 1 }, ctx))).toBe('TRANSPORT_TRIP_EVENTS_DISABLED');
    flags({ acadTransport: 'on', acadTransportTripEvents: 'on' });
    expect((await build({}).service.createVehicle({ schoolId: SCHOOL, registrationNumber: 'BA 1', label: 'B', seats: 3, busColour: 'Yellow' }, ctx)).busColour).toBe('Yellow');
    const cleared = await build({ [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow({ busColour: 'Yellow' }) }).service.updateVehicle(SCHOOL, VEHICLE, { busColour: null, version: 1 }, ctx);
    expect(cleared).not.toHaveProperty('busColour');
  });

  it('a vehicle claims its registration at the school; a taken one is a conflict; the driver must exist', async () => {
    flags({ acadTransport: 'on' });
    const { service, audit } = build({});
    const v = await service.createVehicle({ schoolId: SCHOOL, registrationNumber: 'ba 2 kha 1234', label: 'Bus 1', seats: 30, driverStaffId: STAFF }, ctx);
    expect(v.registrationNumber).toBe('BA 2 KHA 1234');
    expect(audit.commit.mock.calls[0][2][0].Put.Item.entityKey).toBe(TransportKeys.registration(SCHOOL, 'BA 2 KHA 1234'));
    expect(await code(build({}, { commitError: cancelled(0) }).service.createVehicle({ schoolId: SCHOOL, registrationNumber: 'BA 1', label: 'B', seats: 3 }, ctx))).toBe('TRANSPORT_REGISTRATION_TAKEN');
    expect(await code(build({}, { staff: false }).service.createVehicle({ schoolId: SCHOOL, registrationNumber: 'BA 1', label: 'B', seats: 3, driverStaffId: STAFF }, ctx))).toBe('TRANSPORT_STAFF_NOT_FOUND');
  });

  it('a route links only an active transport fee that finance shows', async () => {
    flags({ acadTransport: 'on' });
    const rows = { [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow() };
    const body = { schoolId: SCHOOL, name: 'Route A', stops, vehicleId: VEHICLE, feeStructureId: FEE };
    const ok = build(rows, { fee: { id: FEE, name: 'Bus', feeType: 'transport', isActive: true } });
    expect(await ok.service.createRoute(body, ctx)).toMatchObject({ riderCount: 0, feeStructureId: FEE, isActive: true });
    expect(ok.fees.feeStructure).toHaveBeenCalledWith(SCHOOL, FEE, ctx);
    expect(await code(build(rows).service.createRoute(body, ctx))).toBe('TRANSPORT_FEE_NOT_FOUND');
    expect(await code(build(rows, { fee: { id: FEE, feeType: 'tuition', isActive: true } }).service.createRoute(body, ctx))).toBe('TRANSPORT_FEE_NOT_TRANSPORT');
    expect(await code(build({ [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow({ isActive: false }) }).service.createRoute({ ...body, feeStructureId: undefined }, ctx))).toBe('TRANSPORT_VEHICLE_RETIRED');
    expect(await code(build(rows).service.createRoute({ ...body, feeStructureId: undefined, stops: [...stops, stops[0]] }, ctx))).toBe('TRANSPORT_STOPS_INVALID');
  });

  it('assign: a new rider raises the route count under the vehicle seats, on the school\'s today', async () => {
    flags({ acadTransport: 'on' });
    at('2026-12-16T20:00:00Z');
    const { service, audit } = build({ [TransportKeys.route(SCHOOL, ROUTE)]: routeRow(), [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow() });
    const a = await service.assign(STUDENT, { schoolId: SCHOOL, routeId: ROUTE, pickupStopId: 'chowk' }, ctx);
    expect(a).toMatchObject({ routeId: ROUTE, pickupStopId: 'chowk', dropStopId: 'chowk', startsOn: '2026-12-17' });
    const items = audit.commit.mock.calls[0][2];
    expect(items[0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(items[1].Put.Item.entityKey).toBe(TransportKeys.rider(SCHOOL, ROUTE, STUDENT));
    expect(items[2].Update).toMatchObject({ ConditionExpression: 'isActive = :yes AND riderCount < :seats', ExpressionAttributeValues: { ':seats': 30 } });
    expect(items[3].Update).toMatchObject({ Key: { entityKey: `STUDENT#${STUDENT}` }, UpdateExpression: 'SET transportRouteId = :route, #version = if_not_exists(#version, :zero) + :inc', ExpressionAttributeValues: { ':route': ROUTE, ':inc': 1 } });
    expect(audit.commit.mock.calls[0][3][0].action).toBe('transport.rider_assigned');
  });

  it('assign refusals: full, unknown stop, retired route, out of scope, a race, no time zone', async () => {
    flags({ acadTransport: 'on' });
    const rows = { [TransportKeys.route(SCHOOL, ROUTE)]: routeRow(), [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow() };
    const body = { schoolId: SCHOOL, routeId: ROUTE, pickupStopId: 'gate' };
    expect(await code(build(rows, { commitError: cancelled(2) }).service.assign(STUDENT, body, ctx))).toBe('TRANSPORT_ROUTE_FULL');
    expect(await code(build(rows, { commitError: cancelled(0) }).service.assign(STUDENT, body, ctx))).toBe('TRANSPORT_ASSIGNMENT_CHANGED');
    expect(await code(build(rows).service.assign(STUDENT, { ...body, dropStopId: 'nowhere' }, ctx))).toBe('TRANSPORT_STOP_NOT_ON_ROUTE');
    expect(await code(build({ ...rows, [TransportKeys.route(SCHOOL, ROUTE)]: routeRow({ isActive: false }) }).service.assign(STUDENT, body, ctx))).toBe('TRANSPORT_ROUTE_RETIRED');
    expect(await code(build(rows, { inScope: false }).service.assign(STUDENT, body, ctx))).toBe('STUDENT_NOT_IN_SCOPE');
    expect(await code(build(rows, { timeZone: null }).service.assign(STUDENT, body, ctx))).toBe('TRANSPORT_TIMEZONE_UNAVAILABLE');
    expect(await code(build(rows, { commitError: cancelled(3) }).service.assign(STUDENT, body, ctx))).toBe('TRANSPORT_STUDENT_NOT_FOUND');
    expect(await code(build({}).service.unassign(SCHOOL, STUDENT, ctx))).toBe('TRANSPORT_ASSIGNMENT_NOT_FOUND');
  });

  it('moving routes leaves the old roster and lowers its count in the same write; a stop change on the same route does not count twice', async () => {
    flags({ acadTransport: 'on' });
    const current = { tenantId: 't', entityKey: TransportKeys.assignment(SCHOOL, STUDENT), studentId: STUDENT, routeId: ROUTE2, pickupStopId: 'old', dropStopId: 'old', startsOn: '2026-11-01', version: 4, createdAt: 'c', createdBy: 'u' };
    const rows = {
      [TransportKeys.route(SCHOOL, ROUTE)]: routeRow(), [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow(),
      [TransportKeys.route(SCHOOL, ROUTE2)]: routeRow({ entityKey: TransportKeys.route(SCHOOL, ROUTE2), routeId: ROUTE2, riderCount: 5 }),
      [TransportKeys.assignment(SCHOOL, STUDENT)]: current,
    };
    const { service, audit } = build(rows);
    await service.assign(STUDENT, { schoolId: SCHOOL, routeId: ROUTE, pickupStopId: 'gate', startsOn: '2026-12-20' }, ctx);
    const items = audit.commit.mock.calls[0][2];
    expect(items[0].Put).toMatchObject({ ConditionExpression: '#v = :v', ExpressionAttributeValues: { ':v': 4 } });
    expect(items[3].Delete.Key.entityKey).toBe(TransportKeys.rider(SCHOOL, ROUTE2, STUDENT));
    expect(items[4].Update).toMatchObject({ Key: { entityKey: TransportKeys.route(SCHOOL, ROUTE2) }, UpdateExpression: 'ADD riderCount :minus' });
    expect(audit.commit.mock.calls[0][3][0].action).toBe('transport.rider_moved');

    const same = build({ ...rows, [TransportKeys.assignment(SCHOOL, STUDENT)]: { ...current, routeId: ROUTE } });
    await same.service.assign(STUDENT, { schoolId: SCHOOL, routeId: ROUTE, pickupStopId: 'chowk' }, ctx);
    expect(same.audit.commit.mock.calls[0][2].map((i: any) => Object.keys(i)[0])).toEqual(['Put', 'Put', 'Update']);
    expect(same.audit.commit.mock.calls[0][3][0].action).toBe('transport.rider_stops_changed');

    // the old route's count dropped to 0 between the read and the write: a retryable 409, not a 500
    expect(await code(build(rows, { commitError: cancelled(4) }).service.assign(STUDENT, { schoolId: SCHOOL, routeId: ROUTE, pickupStopId: 'gate' }, ctx))).toBe('TRANSPORT_ASSIGNMENT_CHANGED');
  });

  it('unassign removes the rider; a zero count is never lowered', async () => {
    flags({ acadTransport: 'on' });
    const current = { entityKey: TransportKeys.assignment(SCHOOL, STUDENT), studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate', version: 2 };
    const { service, audit } = build({ [TransportKeys.assignment(SCHOOL, STUDENT)]: current, [TransportKeys.route(SCHOOL, ROUTE)]: routeRow({ riderCount: 0 }) });
    await service.unassign(SCHOOL, STUDENT, ctx);
    expect(audit.commit.mock.calls[0][2].map((i: any) => Object.keys(i)[0])).toEqual(['Delete', 'Delete', 'Update']);
    expect(audit.commit.mock.calls[0][2][2].Update).toMatchObject({ UpdateExpression: 'SET #version = if_not_exists(#version, :zero) + :inc REMOVE transportRouteId', ConditionExpression: 'attribute_exists(entityKey)' });
    expect(await code(build({}).service.unassign(SCHOOL, STUDENT, ctx))).toBe('TRANSPORT_ASSIGNMENT_NOT_FOUND');
  });

  it('route changes guard riders: a used stop, retiring with riders, a smaller vehicle', async () => {
    flags({ acadTransport: 'on' });
    const rider = { studentId: STUDENT, routeId: ROUTE, pickupStopId: 'chowk', dropStopId: 'gate', startsOn: '2026-12-01' };
    const rows = { [TransportKeys.route(SCHOOL, ROUTE)]: routeRow({ riderCount: 12 }), [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow({ seats: 10 }) };
    expect(await code(build(rows, { queryItems: [rider] }).service.updateRoute(SCHOOL, ROUTE, { stops: [stops[0]], version: 1 }, ctx))).toBe('TRANSPORT_STOP_IN_USE');
    expect(await code(build(rows).service.updateRoute(SCHOOL, ROUTE, { isActive: false, version: 1 }, ctx))).toBe('TRANSPORT_ROUTE_HAS_RIDERS');
    expect(await code(build(rows).service.updateRoute(SCHOOL, ROUTE, { vehicleId: VEHICLE, version: 1 }, ctx))).toBe('TRANSPORT_SEATS_BELOW_RIDERS');
    const ok = build({ ...rows, [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow({ seats: 40 }) });
    const r = await ok.service.updateRoute(SCHOOL, ROUTE, { name: 'Route A (east)', feeStructureId: null, version: 1 }, ctx);
    expect(r).toMatchObject({ name: 'Route A (east)', version: 2 });
    expect(ok.audit.commit.mock.calls[0][2][0].Put).toMatchObject({ ConditionExpression: '#v = :v AND #riders = :riders', ExpressionAttributeValues: { ':riders': 12 } });
  });

  it('a vehicle cannot shrink below a route\'s riders or retire while a route uses it', async () => {
    flags({ acadTransport: 'on' });
    const rows = { [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow() };
    const routes = [routeRow({ riderCount: 25 })];
    expect(await code(build(rows, { queryItems: routes }).service.updateVehicle(SCHOOL, VEHICLE, { seats: 20, version: 1 }, ctx))).toBe('TRANSPORT_SEATS_BELOW_RIDERS');
    expect(await code(build(rows, { queryItems: routes }).service.updateVehicle(SCHOOL, VEHICLE, { isActive: false, version: 1 }, ctx))).toBe('TRANSPORT_VEHICLE_IN_USE');
    expect((await build(rows, { queryItems: routes }).service.updateVehicle(SCHOOL, VEHICLE, { seats: 26, driverStaffId: null, version: 1 }, ctx)).seats).toBe(26);
  });

  it('the roster is ordered by stop and a teacher sees only their own students', async () => {
    flags({ acadTransport: 'on' });
    const riders = [
      { studentId: 'other', routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate' },
      { studentId: STUDENT, routeId: ROUTE, pickupStopId: 'chowk', dropStopId: 'gate' },
      { studentId: 'aaa', routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate' },
    ];
    const rows = { [TransportKeys.route(SCHOOL, ROUTE)]: routeRow() };
    expect((await build(rows, { queryItems: riders }).service.riders(SCHOOL, ROUTE, ctx)).items.map((r) => r.studentId)).toEqual(['aaa', 'other', STUDENT]);
    const teacher = { type: 'section', schoolId: SCHOOL, role: 'Teacher', studentIds: [STUDENT] };
    expect((await build(rows, { queryItems: riders, scope: teacher }).service.riders(SCHOOL, ROUTE, ctx)).items.map((r) => r.studentId)).toEqual([STUDENT]);
  });

  describe("a rider's directions and days (acadTransportRiderDays)", () => {
    const routeKey = TransportKeys.route(SCHOOL, ROUTE);
    const base = { [routeKey]: routeRow({ riderCount: 4 }), [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow({ seats: 5 }) };
    const body = { schoolId: SCHOOL, routeId: ROUTE, pickupStopId: 'gate' };
    const week = (n: number, over: Record<number, number> = {}) => [0, 1, 2, 3, 4, 5, 6].map((d) => over[d] ?? n);
    const counted = (to: number[], from: number[], riderCount = Math.max(...to, ...from)) => routeRow({
      riderCount, ridersByDirection: { to_school: Math.max(...to), from_school: Math.max(...from) }, ridersByDay: { to_school: to, from_school: from },
    });

    it('with the switch off, directions, days and the riders filters are refused, and routes carry no counts', async () => {
      flags({ acadTransport: 'on' });
      expect(await code(build(base).service.assign(STUDENT, { ...body, directions: ['to_school'] }, ctx))).toBe('TRANSPORT_RIDER_DAYS_DISABLED');
      expect(await code(build(base).service.assign(STUDENT, { ...body, days: [1] }, ctx))).toBe('TRANSPORT_RIDER_DAYS_DISABLED');
      expect(await code(build(base).service.riders(SCHOOL, ROUTE, ctx, { direction: 'to_school' }))).toBe('TRANSPORT_RIDER_DAYS_DISABLED');
      const route = await build({ ...base, [routeKey]: counted(week(4), week(4)) }).service.route(SCHOOL, ROUTE, ctx);
      expect(route).not.toHaveProperty('ridersByDirection');
      expect(route).not.toHaveProperty('ridersByDay');
      expect(route.riderCount).toBe(4);
    });

    it('a morning rider on some days is stored with them and takes a seat only on those direction and weekday slots', async () => {
      flags({ acadTransport: 'on', acadTransportRiderDays: 'on' });
      const { service, audit } = build({ ...base, [routeKey]: counted(week(4), week(2)) });
      const a = await service.assign(STUDENT, { ...body, directions: ['to_school'], days: [5, 1] }, ctx);
      expect(a).toMatchObject({ directions: ['to_school'], days: [1, 5] });
      const items = audit.commit.mock.calls[0][2];
      expect(items[1].Put.Item).toMatchObject({ directions: ['to_school'], days: [1, 5] });
      expect(items[2].Update).toMatchObject({
        UpdateExpression: 'SET ridersByDirection.to_school = ridersByDirection.to_school + :up, ridersByDay.to_school[1] = ridersByDay.to_school[1] + :up, ridersByDay.to_school[5] = ridersByDay.to_school[5] + :up ADD riderCount :total',
        ConditionExpression: 'isActive = :yes AND ridersByDay.to_school[1] < :seats AND ridersByDay.to_school[5] < :seats',
        ExpressionAttributeValues: { ':yes': true, ':up': 1, ':total': 1, ':seats': 5 },
      });
    });

    it('both directions and every day are stored as nothing, the same as a rider from before', async () => {
      flags({ acadTransport: 'on', acadTransportRiderDays: 'on' });
      const { service } = build({ ...base, [routeKey]: counted(week(1), week(1)) });
      const a = await service.assign(STUDENT, { ...body, directions: ['from_school', 'to_school'], days: [0, 1, 2, 3, 4, 5, 6] }, ctx);
      expect(a).not.toHaveProperty('directions');
      expect(a).not.toHaveProperty('days');
    });

    it('riders on different days share a seat: a full Monday refuses a Monday rider but takes a Tuesday one', async () => {
      flags({ acadTransport: 'on', acadTransportRiderDays: 'on' });
      const rows = { ...base, [routeKey]: counted(week(2, { 1: 5 }), week(2, { 1: 5 }), 7) };
      const monday = build(rows, { commitError: cancelled(2) });
      expect(await code(monday.service.assign(STUDENT, { ...body, days: [1] }, ctx))).toBe('TRANSPORT_ROUTE_FULL');
      expect(monday.audit.commit.mock.calls[0][2][2].Update.ConditionExpression)
        .toBe('isActive = :yes AND ridersByDay.to_school[1] < :seats AND ridersByDay.from_school[1] < :seats');
      const tuesday = build(rows);
      await tuesday.service.assign(STUDENT, { ...body, days: [2] }, ctx);
      expect(tuesday.audit.commit.mock.calls[0][2][2].Update.ConditionExpression)
        .toBe('isActive = :yes AND ridersByDay.to_school[2] < :seats AND ridersByDay.from_school[2] < :seats');
    });

    it('a route without counts reads as every rider on both directions every day and starts them from the total it was read with', async () => {
      flags({ acadTransport: 'on', acadTransportRiderDays: 'on' });
      const { service, audit } = build(base);
      expect(await service.route(SCHOOL, ROUTE, ctx)).toMatchObject({ riderCount: 4, ridersByDirection: { to_school: 4, from_school: 4 }, ridersByDay: { to_school: week(4), from_school: week(4) } });
      await service.assign(STUDENT, { ...body, directions: ['from_school'], days: [3] }, ctx);
      expect(audit.commit.mock.calls[0][2][2].Update).toMatchObject({
        UpdateExpression: 'SET ridersByDirection = :byDir, ridersByDay = :byDay ADD riderCount :total',
        ConditionExpression: 'isActive = :yes AND attribute_not_exists(ridersByDirection) AND riderCount = :read AND riderCount < :seats',
        ExpressionAttributeValues: { ':byDir': { to_school: 4, from_school: 5 }, ':byDay': { to_school: week(4), from_school: week(4, { 3: 5 }) }, ':read': 4, ':total': 1 },
      });
    });

    it('changing directions or days on the same route moves the rider between slots; leaving frees the slots it held', async () => {
      flags({ acadTransport: 'on', acadTransportRiderDays: 'on' });
      const current = { tenantId: 't', entityKey: TransportKeys.assignment(SCHOOL, STUDENT), studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate', startsOn: '2026-11-01', directions: ['to_school'], days: [1], version: 2, createdAt: 'c', createdBy: 'u' };
      const rows = { ...base, [routeKey]: counted(week(4), week(2)), [TransportKeys.assignment(SCHOOL, STUDENT)]: current };
      const same = build(rows);
      await same.service.assign(STUDENT, { ...body, directions: ['to_school'], days: [2] }, ctx);
      expect(same.audit.commit.mock.calls[0][2][2].Update).toMatchObject({
        UpdateExpression: 'SET ridersByDay.to_school[1] = ridersByDay.to_school[1] + :down, ridersByDay.to_school[2] = ridersByDay.to_school[2] + :up',
        ConditionExpression: 'isActive = :yes AND ridersByDay.to_school[2] < :seats',
        ExpressionAttributeValues: { ':up': 1, ':down': -1 },
      });
      const unchanged = build(rows);
      await unchanged.service.assign(STUDENT, { ...body, directions: ['to_school'], days: [1] }, ctx);
      expect(unchanged.audit.commit.mock.calls[0][2]).toHaveLength(3);
      const off = build(rows);
      await off.service.unassign(SCHOOL, STUDENT, ctx);
      expect(off.audit.commit.mock.calls[0][2][2].Update).toMatchObject({
        UpdateExpression: 'SET ridersByDirection.to_school = ridersByDirection.to_school + :down, ridersByDay.to_school[1] = ridersByDay.to_school[1] + :down ADD riderCount :total',
        ConditionExpression: 'riderCount > :zero',
        ExpressionAttributeValues: { ':total': -1, ':down': -1 },
      });
    });

    it('the riders read filters by direction and by the weekday of a date, and returns each rider\'s plan', async () => {
      flags({ acadTransport: 'on', acadTransportRiderDays: 'on' });
      const riders = [
        { studentId: 'legacy', routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate' },
        { studentId: 'am-mon', routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate', directions: ['to_school'], days: [1] },
        { studentId: 'pm-wed', routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate', directions: ['from_school'], days: [3] },
      ];
      const read = (q: object) => build(base, { queryItems: riders }).service.riders(SCHOOL, ROUTE, ctx, q);
      const ids = async (q: object) => (await read(q)).items.map((r) => r.studentId);
      expect(await ids({ direction: 'to_school' })).toEqual(['am-mon', 'legacy']);
      // 21 Dec 2026 is a Monday, weekday 1; the 23rd a Wednesday, 3.
      expect(await ids({ date: '2026-12-21' })).toEqual(['am-mon', 'legacy']);
      expect(await ids({ direction: 'from_school', date: '2026-12-23' })).toEqual(['legacy', 'pm-wed']);
      expect((await read({})).items.find((r) => r.studentId === 'am-mon')).toMatchObject({ directions: ['to_school'], days: [1] });
    });

    it('a vehicle shrinks only to its route\'s fullest direction and weekday', async () => {
      flags({ acadTransport: 'on' });
      const rows = { [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow() };
      const routes = [counted(week(10, { 2: 15 }), week(12), 25)];
      expect((await build(rows, { queryItems: routes }).service.updateVehicle(SCHOOL, VEHICLE, { seats: 15, version: 1 }, ctx)).seats).toBe(15);
      expect(await code(build(rows, { queryItems: routes }).service.updateVehicle(SCHOOL, VEHICLE, { seats: 14, version: 1 }, ctx))).toBe('TRANSPORT_SEATS_BELOW_RIDERS');
    });

    it('bodies: directions are the trip directions given once, days are 0 (Sunday) to 6 given once', () => {
      expect(assignTransportSchema.safeParse({ ...body, directions: ['am'] }).success).toBe(false);
      expect(assignTransportSchema.safeParse({ ...body, directions: ['to_school', 'to_school'] }).success).toBe(false);
      expect(assignTransportSchema.safeParse({ ...body, days: [7] }).success).toBe(false);
      expect(assignTransportSchema.safeParse({ ...body, days: [1, 1] }).success).toBe(false);
      expect(assignTransportSchema.safeParse({ ...body, directions: ['from_school'], days: [0, 5] }).success).toBe(true);
    });
  });

  it('an aide on a vehicle or route needs acadBusAides and a real staff member; null clears it', async () => {
    flags({ acadTransport: 'on' });
    const vBody = { schoolId: SCHOOL, registrationNumber: 'BA 1', label: 'Bus', seats: 30, aideStaffId: STAFF };
    expect(await code(build({}).service.createVehicle(vBody, ctx))).toBe('TRANSPORT_AIDES_DISABLED');
    const rows = { [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow({ aideStaffId: STAFF }), [TransportKeys.route(SCHOOL, ROUTE)]: routeRow({ aideStaffId: STAFF }) };
    expect(await code(build(rows).service.updateRoute(SCHOOL, ROUTE, { aideStaffId: STAFF, version: 1 }, ctx))).toBe('TRANSPORT_AIDES_DISABLED');
    expect((await build(rows).service.updateVehicle(SCHOOL, VEHICLE, { aideStaffId: null, version: 1 }, ctx)).aideStaffId).toBeUndefined();
    expect((await build(rows).service.updateRoute(SCHOOL, ROUTE, { aideStaffId: null, version: 1 }, ctx)).aideStaffId).toBeUndefined();

    flags({ acadTransport: 'on', acadBusAides: 'on' });
    expect(await build({}).service.createVehicle(vBody, ctx)).toMatchObject({ aideStaffId: STAFF });
    expect(await build(rows).service.createRoute({ schoolId: SCHOOL, name: 'Route A', stops, vehicleId: VEHICLE, aideStaffId: STAFF }, ctx)).toMatchObject({ aideStaffId: STAFF });
    expect(await build(rows).service.updateRoute(SCHOOL, ROUTE, { aideStaffId: STAFF, version: 1 }, ctx)).toMatchObject({ aideStaffId: STAFF, version: 2 });
    expect(await code(build({}, { staff: false }).service.createVehicle(vBody, ctx))).toBe('TRANSPORT_STAFF_NOT_FOUND');
    expect(await code(build(rows, { staff: false }).service.updateRoute(SCHOOL, ROUTE, { aideStaffId: STAFF, version: 1 }, ctx))).toBe('TRANSPORT_STAFF_NOT_FOUND');
  });

  describe('transport fee periods (acadTransportFees)', () => {
    const PERIOD = '99999999-0000-4000-8000-000000000001';
    const withFee = (over: object = {}) => routeRow({ feeStructureId: FEE, ...over });
    const body = { schoolId: SCHOOL, routeId: ROUTE, pickupStopId: 'chowk', startsOn: '2026-12-17' };
    const rows = (route: object) => ({ [TransportKeys.route(SCHOOL, ROUTE)]: route, [TransportKeys.vehicle(SCHOOL, VEHICLE)]: vehicleRow() });
    const pendingRow = (over: object = {}) => ({ entityKey: TransportKeys.feePeriod(SCHOOL, STUDENT, PERIOD), periodId: PERIOD, studentId: STUDENT, routeId: ROUTE, feeStructureId: FEE, from: '2026-12-17', sync: 'pending', updatedAt: 'u1', ...over });

    it('with the flag off a route fee bills nothing', async () => {
      flags({ acadTransport: 'on' });
      const { service, audit, feeSync } = build(rows(withFee()));
      const a = await service.assign(STUDENT, body, ctx);
      expect(a.fee).toBeUndefined();
      expect(audit.commit.mock.calls[0][2].some((i: any) => i.Put?.Item?.entityType === 'TRANSPORT_FEE')).toBe(false);
      expect(feeSync.check).not.toHaveBeenCalled();
    });

    it('opens a pending period from the start day in the same write, checks the fee with finance and sends it', async () => {
      flags({ acadTransport: 'on', acadTransportFees: 'on' });
      const { service, audit, feeSync, ddb } = build(rows(withFee()));
      ddb.query.mockImplementation(async () => {
        const put = audit.commit.mock.calls[0]?.[2].find((i: any) => i.Put?.Item?.entityType === 'TRANSPORT_FEE');
        return { items: put ? [{ ...put.Put.Item, updatedAt: 'u1' }] : [], hasMore: false };
      });
      const a = await service.assign(STUDENT, body, ctx);
      expect(feeSync.check).toHaveBeenCalledWith(SCHOOL, FEE, ctx);
      const put = audit.commit.mock.calls[0][2].find((i: any) => i.Put?.Item?.entityType === 'TRANSPORT_FEE').Put;
      expect(put.Item).toMatchObject({ feeStructureId: FEE, from: '2026-12-17', sync: 'pending', routeId: ROUTE, studentId: STUDENT });
      expect(put.Item.entityKey).toBe(TransportKeys.feePeriod(SCHOOL, STUDENT, put.Item.periodId));
      expect(a.fee).toEqual({ periodId: put.Item.periodId, feeStructureId: FEE, from: '2026-12-17' });
      expect(feeSync.send).toHaveBeenCalledWith(SCHOOL, [expect.objectContaining({ periodId: put.Item.periodId })], ctx);
      expect(ddb.updateItem.mock.calls[0][4]).toEqual({ ':done': 'done', ':was': 'u1' });
      expect(a.feeSync).toBe('done');
    });

    it('a failed send leaves the period pending and the assignment standing', async () => {
      flags({ acadTransport: 'on', acadTransportFees: 'on' });
      const { service, ddb } = build(rows(withFee()), { queryItems: [pendingRow()], sendOk: false });
      const a = await service.assign(STUDENT, body, ctx);
      expect(a.routeId).toBe(ROUTE);
      expect(ddb.updateItem).not.toHaveBeenCalled();
    });

    it('a fee finance refuses stops the assignment before anything is written', async () => {
      flags({ acadTransport: 'on', acadTransportFees: 'on' });
      const err = Object.assign(new Error('x'), { response: { code: 'TRANSPORT_FEE_INVALID' } });
      const { service, audit } = build(rows(withFee()), { checkError: err });
      expect(await code(service.assign(STUDENT, body, ctx))).toBe('TRANSPORT_FEE_INVALID');
      expect(audit.commit).not.toHaveBeenCalled();
    });

    it('a move to a route with another fee closes the old period the day before and opens a new one', async () => {
      flags({ acadTransport: 'on', acadTransportFees: 'on' });
      const current = { entityKey: TransportKeys.assignment(SCHOOL, STUDENT), studentId: STUDENT, routeId: ROUTE2, pickupStopId: 'gate', dropStopId: 'gate', startsOn: '2026-12-01', createdAt: 'c', createdBy: 'u', version: 1, fee: { periodId: PERIOD, feeStructureId: 'old-fee', from: '2026-12-01' } };
      const r = { ...rows(withFee()), [TransportKeys.assignment(SCHOOL, STUDENT)]: current, [TransportKeys.route(SCHOOL, ROUTE2)]: routeRow({ routeId: ROUTE2, entityKey: TransportKeys.route(SCHOOL, ROUTE2), feeStructureId: 'old-fee' }) };
      const { service, audit } = build(r);
      await service.assign(STUDENT, { ...body, startsOn: '2026-12-10' }, ctx);
      const items = audit.commit.mock.calls[0][2];
      const close = items.find((i: any) => i.Update?.Key?.entityKey === TransportKeys.feePeriod(SCHOOL, STUDENT, PERIOD)).Update;
      expect(close.ExpressionAttributeValues).toMatchObject({ ':to': '2026-12-09', ':pending': 'pending' });
      expect(items.some((i: any) => i.Put?.Item?.entityType === 'TRANSPORT_FEE' && i.Put.Item.from === '2026-12-10')).toBe(true);
    });

    it('a move to a route with the same fee keeps the period; a change on or before its first day is refused', async () => {
      flags({ acadTransport: 'on', acadTransportFees: 'on' });
      const current = { entityKey: TransportKeys.assignment(SCHOOL, STUDENT), studentId: STUDENT, routeId: ROUTE2, pickupStopId: 'gate', dropStopId: 'gate', startsOn: '2026-12-01', createdAt: 'c', createdBy: 'u', version: 1, fee: { periodId: PERIOD, feeStructureId: FEE, from: '2026-12-01' } };
      const r = { ...rows(withFee()), [TransportKeys.assignment(SCHOOL, STUDENT)]: current, [TransportKeys.route(SCHOOL, ROUTE2)]: routeRow({ routeId: ROUTE2, entityKey: TransportKeys.route(SCHOOL, ROUTE2), feeStructureId: FEE }) };
      const same = build(r);
      const a = await same.service.assign(STUDENT, { ...body, startsOn: '2026-12-10' }, ctx);
      expect(a.fee).toEqual(current.fee);
      expect(same.audit.commit.mock.calls[0][2].some((i: any) => i.Put?.Item?.entityType === 'TRANSPORT_FEE' || i.Update?.Key?.entityKey?.startsWith('TRANSPORT_FEE#'))).toBe(false);
      const other = build({ ...r, [TransportKeys.route(SCHOOL, ROUTE)]: withFee({ feeStructureId: 'new-fee' }) });
      expect(await code(other.service.assign(STUDENT, { ...body, startsOn: '2026-12-01' }, ctx))).toBe('TRANSPORT_FEE_PERIOD_STARTED');
    });

    it('taking a student off closes the period through today, even with the flag off', async () => {
      flags({ acadTransport: 'on' });
      at('2026-12-16T20:00:00Z');
      const current = { entityKey: TransportKeys.assignment(SCHOOL, STUDENT), studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate', startsOn: '2026-12-01', createdAt: 'c', createdBy: 'u', version: 1, fee: { periodId: PERIOD, feeStructureId: FEE, from: '2026-12-01' } };
      const { service, audit, feeSync } = build({ ...rows(withFee()), [TransportKeys.assignment(SCHOOL, STUDENT)]: current }, { queryItems: [pendingRow({ to: '2026-12-17' })] });
      await service.unassign(SCHOOL, STUDENT, ctx);
      const close = audit.commit.mock.calls[0][2].find((i: any) => i.Update?.Key?.entityKey === TransportKeys.feePeriod(SCHOOL, STUDENT, PERIOD)).Update;
      expect(close.ExpressionAttributeValues[':to']).toBe('2026-12-17');
      expect(feeSync.send).toHaveBeenCalled();
    });

    it('taking a student off before the period begins bills no day at all', async () => {
      flags({ acadTransport: 'on' });
      at('2026-12-16T20:00:00Z');
      const current = { entityKey: TransportKeys.assignment(SCHOOL, STUDENT), studentId: STUDENT, routeId: ROUTE, pickupStopId: 'gate', dropStopId: 'gate', startsOn: '2026-12-25', createdAt: 'c', createdBy: 'u', version: 1, fee: { periodId: PERIOD, feeStructureId: FEE, from: '2026-12-25' } };
      const { service, audit } = build({ ...rows(withFee()), [TransportKeys.assignment(SCHOOL, STUDENT)]: current });
      await service.unassign(SCHOOL, STUDENT, ctx);
      const close = audit.commit.mock.calls[0][2].find((i: any) => i.Update?.Key?.entityKey === TransportKeys.feePeriod(SCHOOL, STUDENT, PERIOD)).Update;
      expect(close.ExpressionAttributeValues[':to']).toBe('2026-12-24');
    });

    it('putting a student back on the same fee reopens the closed period instead of starting a second one', async () => {
      flags({ acadTransport: 'on', acadTransportFees: 'on' });
      const closed = pendingRow({ sync: 'done', from: '2026-12-17', to: '2026-12-17' });
      const { service, audit } = build(rows(withFee()), { queryItems: [closed] });
      const a = await service.assign(STUDENT, body, ctx);
      const items = audit.commit.mock.calls[0][2];
      expect(items.some((i: any) => i.Put?.Item?.entityType === 'TRANSPORT_FEE')).toBe(false);
      const reopen = items.find((i: any) => i.Update?.Key?.entityKey === closed.entityKey).Update;
      expect(reopen.UpdateExpression).toContain('REMOVE #to');
      expect(a.fee).toEqual({ periodId: PERIOD, feeStructureId: FEE, from: '2026-12-17' });
      const early = build(rows(withFee()), { queryItems: [pendingRow({ sync: 'done', from: '2026-12-25', to: '2026-12-24' })] });
      const e = await early.service.assign(STUDENT, { ...body, startsOn: '2026-12-20' }, ctx);
      expect(e.fee).toEqual({ periodId: PERIOD, feeStructureId: FEE, from: '2026-12-20' });
      expect(early.audit.commit.mock.calls[0][2].find((i: any) => i.Update?.Key?.entityKey === closed.entityKey).Update.ExpressionAttributeValues[':from']).toBe('2026-12-20');
      const gap = build(rows(withFee()), { queryItems: [{ ...closed, to: '2026-12-10' }] });
      await gap.service.assign(STUDENT, body, ctx);
      expect(gap.audit.commit.mock.calls[0][2].some((i: any) => i.Put?.Item?.entityType === 'TRANSPORT_FEE')).toBe(true);
    });

    it('reading an assignment retries a pending period', async () => {
      flags({ acadTransport: 'on', acadTransportFees: 'on' });
      const current = { entityKey: TransportKeys.assignment(SCHOOL, STUDENT), studentId: STUDENT, routeId: ROUTE, fee: { periodId: PERIOD, feeStructureId: FEE, from: '2026-12-17' } };
      const { service, feeSync } = build({ [TransportKeys.assignment(SCHOOL, STUDENT)]: current }, { queryItems: [pendingRow()] });
      expect((await service.assignment(SCHOOL, STUDENT, ctx))?.feeSync).toBe('done');
      expect(feeSync.send).toHaveBeenCalledTimes(1);
    });
  });
});

describe('FinanceFeeReader', () => {
  const reader = (status: number) => new FinanceFeeReader({ get: jest.fn().mockRejectedValue(Object.assign(new Error('upstream'), { response: { status } })) } as any);
  it('404 is no fee; 401/403 is a clear forbidden; anything else is rethrown', async () => {
    expect(await reader(404).feeStructure(SCHOOL, FEE, ctx)).toBeNull();
    expect(await code(reader(403).feeStructure(SCHOOL, FEE, ctx))).toBe('TRANSPORT_FEE_FORBIDDEN');
    expect(await code(reader(401).feeStructure(SCHOOL, FEE, ctx))).toBe('TRANSPORT_FEE_FORBIDDEN');
    expect(await code(reader(500).feeStructure(SCHOOL, FEE, ctx))).toBe('upstream');
  });
});
