/**
 * #1935 (C4.5) — guardian bus alerts through the system-message API.
 */
import { TransportKeys } from './transport-rules';
import { BusKeys, NEAR_STOP_METERS, alertGuardians, distanceMeters, stopsNear } from './bus-tracking-rules';
import { BusAlertsService } from './bus-alerts.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const ROUTE = 'bbbbbbbb-0000-4000-8000-000000000001';
const TRIP = '99999999-0000-4000-8000-000000000001';
const KID = 'dddddddd-0000-4000-8000-000000000001';
const KID2 = 'dddddddd-0000-4000-8000-000000000002';
const ctx = { tenantId: 't', userId: 'driver-user', jwtToken: 'j', role: 'User', email: '' } as any;
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const chowk = { stopId: 'chowk', name: 'Bhanu Chowk', latitude: 28.96, longitude: 80.18 };
const gate = { stopId: 'gate', name: 'School gate' };
const far = { stopId: 'far', name: 'Far stop', latitude: 29.5, longitude: 80.5 };
const route = { routeId: ROUTE, name: 'Route A', stops: [gate, chowk, far] };
const trip = (over: object = {}) => ({ tenantId: 't', entityKey: BusKeys.live(SCHOOL, ROUTE), schoolId: SCHOOL, routeId: ROUTE, tripId: TRIP, direction: 'to_school', startedAt: '2027-01-05T06:30:00.000Z', ttl: 0, ...over }) as any;
const student = (id: string, guardians: object[]) => ({ tenantId: 't', studentId: id, firstName: 'Asha', guardians });

function build(rows: Record<string, any>, opts: { riders?: object[]; claimError?: Error; sendError?: Error } = {}) {
  const send = jest.fn(async () => { if (opts.claimError) throw opts.claimError; return {}; });
  const client: any = { send };
  const ddb: any = {
    getTableName: jest.fn().mockReturnValue('tbl'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
    query: jest.fn().mockResolvedValue({ items: opts.riders ?? [] }),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.map((k) => rows[k.entityKey]).filter(Boolean)),
  };
  const identity: any = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
  const messages: any = { send: jest.fn(async () => { if (opts.sendError) throw opts.sendError; return { status: 'queued' }; }) };
  return { service: new BusAlertsService(ddb, identity, messages), client, send, messages, ddb };
}
const studentKey = (id: string) => `STUDENT#${id}`;

describe('alert rules', () => {
  it('near means within 500 m of a stop with coordinates', () => {
    expect(distanceMeters({ latitude: 28.96, longitude: 80.18 }, { latitude: 28.96, longitude: 80.18 })).toBe(0);
    const d = distanceMeters({ latitude: 28.96, longitude: 80.18 }, { latitude: 28.964, longitude: 80.18 });
    expect(d).toBeGreaterThan(400);
    expect(d).toBeLessThan(NEAR_STOP_METERS);
    expect(stopsNear(route.stops, { latitude: 28.964, longitude: 80.18, recordedAt: '' }).map((s) => s.stopId)).toEqual(['chowk']);
    expect(stopsNear(route.stops, { latitude: 28.97, longitude: 80.18, recordedAt: '' })).toEqual([]);
  });

  it('only linked guardians without a contact restriction get alerts', () => {
    expect(alertGuardians({ guardians: [{ userId: 'u1' }, { userId: 'u2', contactRestricted: true }, {}, { userId: 'u1' }] })).toEqual(['guardian:u1']);
    expect(alertGuardians({})).toEqual([]);
    expect(alertGuardians({ status: 'withdrawn', guardians: [{ userId: 'u1' }] })).toEqual([]);
  });

  it('a rider is checked at their own school, not the route\'s: a sister school\'s child is alerted', () => {
    expect(alertGuardians({ status: 'active', primarySchoolId: 'school-b', guardians: [{ userId: 'u1' }] })).toEqual(['guardian:u1']);
  });
});

describe('BusAlertsService', () => {
  beforeEach(() => jest.spyOn(require('../common/entities/base.entity').EntityKeyBuilder, 'student').mockImplementation((id: any) => studentKey(id)));
  afterEach(() => jest.restoreAllMocks());

  it('nothing is sent or read while system messages are off', async () => {
    flags({});
    const { service, messages, ddb, client } = build({});
    await service.rideRecorded(client, ctx, trip(), KID, 'boarded', '2027-01-05T07:00:00.000Z');
    await service.fixKept(client, ctx, trip(), { latitude: 28.96, longitude: 80.18, recordedAt: '' });
    expect(messages.send).not.toHaveBeenCalled();
    expect(ddb.getItem).not.toHaveBeenCalled();
  });

  it('a boarding tells the child\'s guardians once per trip, in the school\'s time, with no coordinates', async () => {
    flags({ acadSystemMessages: 'on' });
    const rows = { [studentKey(KID)]: student(KID, [{ userId: 'mum' }, { userId: 'dad', contactRestricted: true }]), [TransportKeys.route(SCHOOL, ROUTE)]: route };
    const { service, messages, client } = build(rows);
    await service.rideRecorded(client, ctx, trip(), KID, 'boarded', '2027-01-05T01:30:00.000Z');
    const [sentCtx, input] = messages.send.mock.calls[0];
    expect(sentCtx).toBe(ctx);
    expect(input).toMatchObject({ schoolId: SCHOOL, source: 'transport.bus_alert', category: 'transport', dedupeKey: `${TRIP}:${KID}:boarded`, recipients: ['guardian:mum'], title: 'On the bus', body: 'Asha got on Route A at 07:15.', channels: ['in_app'], retentionDays: 90, studentId: KID, studentFirstName: 'Asha' });
    expect(JSON.stringify(input)).not.toMatch(/latitude|28\.9/);
    await service.rideRecorded(client, ctx, trip(), KID, 'dropped', '2027-01-05T01:30:00.000Z');
    expect(messages.send.mock.calls[1][1]).toMatchObject({ dedupeKey: `${TRIP}:${KID}:dropped`, title: 'Off the bus' });
  });

  it('with acadTransportPush on, also pushes a lock-screen line that names no child, route or stop', async () => {
    flags({ acadSystemMessages: 'on', acadTransportPush: 'on' });
    const rows = { [studentKey(KID)]: student(KID, [{ userId: 'mum' }]), [TransportKeys.route(SCHOOL, ROUTE)]: route };
    const { service, messages, client } = build(rows, { riders: [{ studentId: KID, pickupStopId: 'chowk', dropStopId: 'chowk' }] });
    await service.rideRecorded(client, ctx, trip(), KID, 'boarded', '2027-01-05T01:30:00.000Z');
    await service.fixKept(client, ctx, trip(), { latitude: 28.96, longitude: 80.18, recordedAt: '' });
    const pushes = messages.send.mock.calls.map((c: any[]) => c[1]).filter((i: any) => i.channels[0] === 'push');
    expect(pushes.map((i: any) => i.dedupeKey)).toEqual([`${TRIP}:${KID}:boarded:push`, `${TRIP}:chowk:near:push`]);
    for (const input of pushes) {
      expect(input).toMatchObject({ recipients: ['guardian:mum'], title: 'School bus', body: 'There is an update about the school bus.' });
      expect(JSON.stringify([input.title, input.body])).not.toMatch(/Asha|Route A|Chowk/);
    }
    expect(messages.send).toHaveBeenCalledTimes(4);
  });

  it('no linked guardian or a failing send never throws', async () => {
    flags({ acadSystemMessages: 'on' });
    const none = build({ [studentKey(KID)]: student(KID, [{}]) });
    await none.service.rideRecorded(none.client, ctx, trip(), KID, 'boarded', '2027-01-05T01:30:00.000Z');
    expect(none.messages.send).not.toHaveBeenCalled();
    const failing = build({ [studentKey(KID)]: student(KID, [{ userId: 'mum' }]) }, { sendError: new Error('boom') });
    await expect(failing.service.rideRecorded(failing.client, ctx, trip(), KID, 'boarded', '2027-01-05T01:30:00.000Z')).resolves.toBeUndefined();
  });

  it('near a stop: claims it on the trip once, then alerts guardians of riders getting on there', async () => {
    flags({ acadSystemMessages: 'on' });
    const rows = {
      [TransportKeys.route(SCHOOL, ROUTE)]: route,
      [studentKey(KID)]: student(KID, [{ userId: 'mum' }]),
      [studentKey(KID2)]: student(KID2, [{ userId: 'aunt' }]),
    };
    const riders = [{ studentId: KID, pickupStopId: 'chowk', dropStopId: 'gate' }, { studentId: KID2, pickupStopId: 'gate', dropStopId: 'chowk' }];
    const { service, messages, send, client } = build(rows, { riders });
    await service.fixKept(client, ctx, trip(), { latitude: 28.9605, longitude: 80.18, recordedAt: '' });
    const claim = (send.mock.calls[0] as any)[0];
    const input = claim.input ?? claim.params;
    expect(input.UpdateExpression).toBe('ADD alertedStops :set');
    expect(input.ConditionExpression).toBe('tripId = :trip AND (attribute_not_exists(alertedStops) OR NOT contains(alertedStops, :stop))');
    expect(input.ExpressionAttributeValues[':stop']).toBe('chowk');
    expect(messages.send).toHaveBeenCalledTimes(1);
    expect(messages.send.mock.calls[0][1]).toMatchObject({ dedupeKey: `${TRIP}:chowk:near`, recipients: ['guardian:mum'], title: 'Bus near your stop', body: 'Route A is close to Bhanu Chowk.' });
    expect(messages.send.mock.calls[0][1]).not.toHaveProperty('studentId');

    const home = build(rows, { riders });
    await home.service.fixKept(home.client, ctx, trip({ direction: 'from_school' }), { latitude: 28.9605, longitude: 80.18, recordedAt: '' });
    expect(home.messages.send.mock.calls[0][1].recipients).toEqual(['guardian:aunt']);
  });

  it('a rider whose primary school is another school of the tenant is alerted on boarding and near the stop', async () => {
    flags({ acadSystemMessages: 'on' });
    const sister = { ...student(KID, [{ userId: 'mum' }]), status: 'active', primarySchoolId: 'aaaaaaaa-0000-4000-8000-000000000002' };
    const rows = { [studentKey(KID)]: sister, [TransportKeys.route(SCHOOL, ROUTE)]: route };
    const ride = build(rows);
    await ride.service.rideRecorded(ride.client, ctx, trip(), KID, 'boarded', '2027-01-05T01:30:00.000Z');
    expect(ride.messages.send.mock.calls[0][1]).toMatchObject({ schoolId: SCHOOL, recipients: ['guardian:mum'] });
    const near = build(rows, { riders: [{ studentId: KID, pickupStopId: 'chowk', dropStopId: 'gate' }] });
    await near.service.fixKept(near.client, ctx, trip(), { latitude: 28.9605, longitude: 80.18, recordedAt: '' });
    expect(near.messages.send.mock.calls[0][1].recipients).toEqual(['guardian:mum']);
  });

  it('a rider who has left gets nothing, and the log line counts the skip by reason only', async () => {
    flags({ acadSystemMessages: 'on' });
    const log = jest.spyOn(require('@nestjs/common').Logger.prototype, 'log').mockImplementation(() => undefined);
    const left = { ...student(KID, [{ userId: 'mum' }, { userId: 'dad' }]), status: 'withdrawn', primarySchoolId: SCHOOL };
    const rows = { [studentKey(KID)]: left, [TransportKeys.route(SCHOOL, ROUTE)]: route };
    const ride = build(rows);
    await ride.service.rideRecorded(ride.client, ctx, trip(), KID, 'boarded', '2027-01-05T01:30:00.000Z');
    const near = build(rows, { riders: [{ studentId: KID, pickupStopId: 'chowk', dropStopId: 'gate' }] });
    await near.service.fixKept(near.client, ctx, trip(), { latitude: 28.9605, longitude: 80.18, recordedAt: '' });
    expect(ride.messages.send).not.toHaveBeenCalled();
    expect(near.messages.send).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith({ action: 'bus_alert.recipients', kind: 'boarded', sent: 0, skipped: { restricted: 0, left: 2, otherSchool: 0 } });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/mum|dad|dddddddd/);
  });

  it('a stop already claimed on the trip, or claimed by another ping meanwhile, sends nothing', async () => {
    flags({ acadSystemMessages: 'on' });
    const rows = { [TransportKeys.route(SCHOOL, ROUTE)]: route };
    const done = build(rows);
    await done.service.fixKept(done.client, ctx, trip({ alertedStops: new Set(['chowk']) }), { latitude: 28.96, longitude: 80.18, recordedAt: '' });
    expect(done.send).not.toHaveBeenCalled();
    const raced = build(rows, { claimError: Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }) });
    await raced.service.fixKept(raced.client, ctx, trip(), { latitude: 28.96, longitude: 80.18, recordedAt: '' });
    expect(raced.messages.send).not.toHaveBeenCalled();
    expect(raced.ddb.query).not.toHaveBeenCalled();
  });
});
