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
  function build(rows: Record<string, any>, opts: { commitError?: Error; inScope?: boolean; scope?: any; queryItems?: unknown[]; staff?: boolean; fee?: any; timeZone?: string | null } = {}) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
      query: jest.fn().mockResolvedValue({ items: opts.queryItems ?? [], hasMore: false }),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue(opts.scope ?? { type: 'school', schoolId: SCHOOL, role: 'Principal' }), checkStudentInScope: jest.fn().mockResolvedValue(opts.inScope ?? true) };
    const audit: any = { commit: jest.fn(async () => { if (opts.commitError) throw opts.commitError; return 'committed'; }) };
    const identity: any = {
      getTenantTimezone: jest.fn().mockResolvedValue(opts.timeZone === undefined ? 'Asia/Kathmandu' : opts.timeZone),
      getStaffIfExists: jest.fn().mockResolvedValue(opts.staff === false ? null : { staffId: STAFF }),
    };
    const fees: any = { feeStructure: jest.fn().mockResolvedValue(opts.fee ?? null) };
    return { service: new TransportService(ddb, scope, audit, identity, fees), ddb, scope, audit, fees };
  }
  const at = (iso: string) => { jest.useFakeTimers({ now: new Date(iso), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }); };

  it('everything is refused while acadTransport is off', async () => {
    flags({});
    const { service, ddb } = build({});
    expect(await code(service.vehicles(SCHOOL, ctx))).toBe('TRANSPORT_DISABLED');
    expect(await code(service.assign(STUDENT, { schoolId: SCHOOL, routeId: ROUTE, pickupStopId: 'gate' }, ctx))).toBe('TRANSPORT_DISABLED');
    expect(ddb.getClient).not.toHaveBeenCalled();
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
    expect(items[3].Update).toMatchObject({ Key: { entityKey: `STUDENT#${STUDENT}` }, UpdateExpression: 'SET transportRouteId = :route', ExpressionAttributeValues: { ':route': ROUTE } });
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
    expect(audit.commit.mock.calls[0][2][2].Update).toMatchObject({ UpdateExpression: 'REMOVE transportRouteId', ConditionExpression: 'attribute_exists(entityKey)' });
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
