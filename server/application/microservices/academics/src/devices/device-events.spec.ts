/**
 * #1934 follow-up — device reads become present marks through the QR scan path.
 */
import { studentCardCode } from '@aibrains/shared-types';
import { DeviceKeys, deviceEventMutationId, localDateTime, newDeviceKey, punchExpiry } from './devices-rules';
import { deviceEventBatchSchema } from './devices.dto';
import { DeviceEventsService } from './device-events.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const DEVICE = 'bbbbbbbb-0000-4000-8000-000000000001';
const STUDENT = 'dddddddd-0000-4000-8000-000000000001';
const STUDENT2 = 'dddddddd-0000-4000-8000-000000000002';
const STAFF = 'eeeeeeee-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'gate-phone', jwtToken: 'j', role: 'User', email: '' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.useRealTimers(); });

const KEY = newDeviceKey();
const device = (over: object = {}) => ({ tenantId: 't', entityKey: DeviceKeys.device(SCHOOL, DEVICE), deviceId: DEVICE, schoolId: SCHOOL, accepts: ['rfid_card', 'biometric_id', 'qr'], status: 'active', keyHash: KEY.hash, ...over });
const card = (value: string, personType: string, personId: string) => ({ [DeviceKeys.credential(SCHOOL, 'rfid_card', value)]: { kind: 'rfid_card', value, personType, personId } });
// 07:42 in Kathmandu (UTC+05:45) on 2027-01-05.
const AT = '2027-01-05T01:57:00Z';
const ev = (over: object = {}) => ({ eventId: 'e1', kind: 'rfid_card' as const, value: '04:A2:1B:9F', occurredAt: AT, ...over });

const params = (c: any) => c.input ?? c.params;
const isPunch = (c: any) => String(params(c).Key.entityKey).startsWith('DEVICE_PUNCH#');
const sentPunches = (send: jest.Mock) => send.mock.calls.map((c: any[]) => c[0]).filter(isPunch).map(params);
const conditionFailed = () => Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });

function build(rows: Record<string, any>, opts: { timeZone?: string | null; marked?: (scans: any[]) => any[]; seenError?: Error; punchError?: (p: any) => Error | undefined } = {}) {
  const send = jest.fn(async (c: any) => {
    const error = isPunch(c) ? opts.punchError?.(params(c)) : opts.seenError;
    if (error) throw error;
    return {};
  });
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({ send }),
    getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
  };
  const identity: any = { getTenantTimezone: jest.fn().mockResolvedValue(opts.timeZone === undefined ? 'Asia/Kathmandu' : opts.timeZone) };
  const attendance: any = {
    markScans: jest.fn(async (dto: any) => ({
      schoolId: dto.schoolId,
      results: (opts.marked ?? ((scans) => scans.map((s) => ({ mutationId: s.mutationId, studentId: s.code.split(':').pop(), marks: [{ sectionId: 'reg', result: 'created' }] }))))(dto.scans),
    })),
  };
  return { service: new DeviceEventsService(ddb, identity, attendance), ddb, attendance, send };
}

const batch = (events: any[], over: object = {}) => ({ schoolId: SCHOOL, deviceId: DEVICE, deviceKey: KEY.key, events, ...over });

describe('device event rules', () => {
  it('an event id always gives the same UUID save id, different per device and event', () => {
    const a = deviceEventMutationId(SCHOOL, DEVICE, 'e1');
    expect(a).toBe(deviceEventMutationId(SCHOOL, DEVICE, 'e1'));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a).not.toBe(deviceEventMutationId(SCHOOL, DEVICE, 'e2'));
    expect(a).not.toBe(deviceEventMutationId(SCHOOL, 'other', 'e1'));
  });

  it('a read is dated and timed on the school\'s clock', () => {
    expect(localDateTime(AT, 'Asia/Kathmandu')).toEqual({ date: '2027-01-05', time: '07:42' });
    expect(localDateTime('2027-01-04T18:20:00Z', 'Asia/Kathmandu')).toEqual({ date: '2027-01-05', time: '00:05' });
  });

  it('a batch carries the device key and 1 to 100 reads with ids', () => {
    expect(deviceEventBatchSchema.safeParse(batch([ev()])).success).toBe(true);
    expect(deviceEventBatchSchema.safeParse(batch([])).success).toBe(false);
    expect(deviceEventBatchSchema.safeParse(batch(Array(101).fill(ev()))).success).toBe(false);
    expect(deviceEventBatchSchema.safeParse(batch([ev({ eventId: 'bad id' })])).success).toBe(false);
    expect(deviceEventBatchSchema.safeParse(batch([ev({ template: 'x' })])).success).toBe(false);
    expect(deviceEventBatchSchema.safeParse(batch([ev()], { deviceKey: undefined })).success).toBe(false);
  });
});

describe('DeviceEventsService', () => {
  beforeEach(() => {
    flags({ acadDevices: 'on' });
    jest.useFakeTimers({ now: new Date('2027-01-05T02:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  });

  it('is 404 with acadDevices off', async () => {
    flags({});
    const { service, ddb } = build({});
    expect(await code(service.record(batch([ev()]), ctx))).toBe('DEVICES_DISABLED');
    expect(ddb.getClient).not.toHaveBeenCalled();
  });

  it('refuses an unknown device, a wrong key and a retired device before reading any card', async () => {
    expect(await code(build({}).service.record(batch([ev()]), ctx))).toBe('DEVICE_KEY_INVALID');
    const rows = { [DeviceKeys.device(SCHOOL, DEVICE)]: device() };
    const wrong = build(rows);
    expect(await code(wrong.service.record(batch([ev()], { deviceKey: newDeviceKey().key }), ctx))).toBe('DEVICE_KEY_INVALID');
    expect(wrong.attendance.markScans).not.toHaveBeenCalled();
    expect(await code(build({ [DeviceKeys.device(SCHOOL, DEVICE)]: device({ status: 'retired' }) }).service.record(batch([ev()]), ctx))).toBe('DEVICE_RETIRED');
    expect(await code(build(rows, { timeZone: null }).service.record(batch([ev()]), ctx))).toBe('DEVICE_TIMEZONE_UNAVAILABLE');
  });

  it('a mapped card marks its student present at the read\'s local time, with a save id from the event id', async () => {
    const { service, attendance, send } = build({ [DeviceKeys.device(SCHOOL, DEVICE)]: device(), ...card('04A21B9F', 'student', STUDENT) });
    const res = await service.record(batch([ev()]), ctx);
    expect(attendance.markScans).toHaveBeenCalledWith({
      schoolId: SCHOOL,
      scans: [{ code: studentCardCode(STUDENT), date: '2027-01-05', checkInTime: '07:42', mutationId: deviceEventMutationId(SCHOOL, DEVICE, 'e1') }],
    }, ctx);
    expect(res).toEqual({ schoolId: SCHOOL, deviceId: DEVICE, results: [{ eventId: 'e1', personType: 'student', personId: STUDENT, punch: 'recorded', marks: [{ sectionId: 'reg', result: 'created' }] }] });
    const [punch] = sentPunches(send);
    expect(punch.Key.entityKey).toBe(DeviceKeys.punch(SCHOOL, '2027-01-05', 'student', STUDENT));
    expect(punch.ConditionExpression).toBe('attribute_not_exists(firstInAt) OR firstInAt > :at');
    expect(punch.ExpressionAttributeValues).toMatchObject({ ':at': '2027-01-05T01:57:00.000Z', ':clock': '07:42', ':device': DEVICE, ':ttl': punchExpiry('2027-01-05') });
    const last = (send.mock.calls.at(-1) as any)[0];
    expect(params(last).UpdateExpression).toBe('SET lastSeenAt = :now');
  });

  it('a QR read names its student itself; an enrolment number is looked up like a card', async () => {
    const rows = { [DeviceKeys.device(SCHOOL, DEVICE)]: device(), [DeviceKeys.credential(SCHOOL, 'biometric_id', '17')]: { personType: 'student', personId: STUDENT2 } };
    const { service, attendance } = build(rows);
    await service.record(batch([ev({ kind: 'qr', value: studentCardCode(STUDENT) }), ev({ eventId: 'e2', kind: 'biometric_id', value: '17' })]), ctx);
    expect(attendance.markScans.mock.calls[0][0].scans.map((s: any) => s.code)).toEqual([studentCardCode(STUDENT), studentCardCode(STUDENT2)]);
  });

  it('answers each read in order: kind not read here, clock ahead, unknown card; none of them is logged', async () => {
    const rows = { [DeviceKeys.device(SCHOOL, DEVICE)]: device({ accepts: ['rfid_card'] }) };
    const { service, attendance, send } = build(rows);
    const res = await service.record(batch([
      ev({ eventId: 'a', kind: 'qr', value: studentCardCode(STUDENT) }),
      ev({ eventId: 'c', occurredAt: '2027-01-05T02:10:00Z' }),
      ev({ eventId: 'd', value: 'FFFF' }),
      ev({ eventId: 'f', value: '!!' }),
    ]), ctx);
    expect(res.results.map((r) => [r.eventId, r.code])).toEqual([
      ['a', 'DEVICE_KIND_NOT_ACCEPTED'], ['c', 'DEVICE_EVENT_IN_FUTURE'], ['d', 'DEVICE_CREDENTIAL_UNKNOWN'], ['f', 'DEVICE_CREDENTIAL_UNKNOWN'],
    ]);
    expect(sentPunches(send)).toEqual([]);
    expect(attendance.markScans).not.toHaveBeenCalled();
  });

  it('a staff read and a student\'s exit are logged on the day, never sent to the roll call', async () => {
    const rows = { [DeviceKeys.device(SCHOOL, DEVICE)]: device(), ...card('01', 'staff', STAFF), ...card('04A21B9F', 'student', STUDENT) };
    const { service, attendance, send } = build(rows);
    const res = await service.record(batch([
      ev({ eventId: 's-in', value: '01' }),
      ev({ eventId: 's-out', value: '01', direction: 'out', occurredAt: '2027-01-05T01:58:00Z' }),
      ev({ eventId: 'k-out', direction: 'out' }),
    ]), ctx);
    expect(res.results).toEqual([
      { eventId: 's-in', personType: 'staff', personId: STAFF, punch: 'recorded', marks: [] },
      { eventId: 's-out', personType: 'staff', personId: STAFF, punch: 'recorded', marks: [] },
      { eventId: 'k-out', personType: 'student', personId: STUDENT, punch: 'recorded', marks: [] },
    ]);
    const punches = sentPunches(send);
    expect(punches.map((p) => [p.Key.entityKey, p.ConditionExpression])).toEqual([
      [DeviceKeys.punch(SCHOOL, '2027-01-05', 'staff', STAFF), 'attribute_not_exists(firstInAt) OR firstInAt > :at'],
      [DeviceKeys.punch(SCHOOL, '2027-01-05', 'staff', STAFF), 'attribute_not_exists(lastOutAt) OR lastOutAt < :at'],
      [DeviceKeys.punch(SCHOOL, '2027-01-05', 'student', STUDENT), 'attribute_not_exists(lastOutAt) OR lastOutAt < :at'],
    ]);
    expect(punches[1].UpdateExpression).toContain('lastOut = :clock');
    expect(punches[1].ExpressionAttributeValues[':clock']).toBe('07:43');
    expect(attendance.markScans).not.toHaveBeenCalled();
  });

  it('a resent or older read keeps the earlier arrival and the later exit; a store error fails the batch', async () => {
    const rows = { [DeviceKeys.device(SCHOOL, DEVICE)]: device(), ...card('01', 'staff', STAFF) };
    const kept = build(rows, { punchError: () => conditionFailed() });
    const res = await kept.service.record(batch([ev({ value: '01' })]), ctx);
    expect(res.results[0]).toMatchObject({ punch: 'kept' });
    expect(await code(build(rows, { punchError: () => new Error('throttled') }).service.record(batch([ev({ value: '01' })]), ctx))).toBe('throttled');
  });

  it('the scan path\'s answer per read comes back on that read; a card read twice is looked up once', async () => {
    const rows = { [DeviceKeys.device(SCHOOL, DEVICE)]: device(), ...card('04A21B9F', 'student', STUDENT) };
    const { service, ddb } = build(rows, { marked: (scans) => scans.map((s, i) => ({ mutationId: s.mutationId, studentId: STUDENT, ...(i === 1 && { code: 'ATTENDANCE_SCAN_NO_REGISTER_CLASSROOM' }), marks: i === 0 ? [{ sectionId: 'reg', result: 'unchanged' }] : [] })) });
    const res = await service.record(batch([ev(), ev({ eventId: 'e2' })]), ctx);
    expect(res.results).toEqual([
      { eventId: 'e1', personType: 'student', personId: STUDENT, punch: 'recorded', marks: [{ sectionId: 'reg', result: 'unchanged' }] },
      { eventId: 'e2', personType: 'student', personId: STUDENT, punch: 'recorded', code: 'ATTENDANCE_SCAN_NO_REGISTER_CLASSROOM', marks: [] },
    ]);
    expect(ddb.getItem.mock.calls.filter((c: any[]) => String(c[2]).startsWith('DEVICE_CRED#'))).toHaveLength(1);
  });

  it('the last-seen stamp failing never fails the batch; a scan path refusal does', async () => {
    const rows = { [DeviceKeys.device(SCHOOL, DEVICE)]: device(), ...card('04A21B9F', 'student', STUDENT) };
    expect(await code(build(rows, { seenError: new Error('throttled') }).service.record(batch([ev()]), ctx))).toBe('ok');
    const off = build(rows);
    off.attendance.markScans.mockRejectedValueOnce(Object.assign(new Error('x'), { response: { code: 'ATTENDANCE_SCAN_NEEDS_DAY_STATE' } }));
    expect(await code(off.service.record(batch([ev()]), ctx))).toBe('ATTENDANCE_SCAN_NEEDS_DAY_STATE');
  });
});
