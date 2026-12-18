/**
 * #1934 follow-up — attendance devices: keys, credential numbers and who may map them.
 */
import { DeviceKeys, deviceKeyMatches, hashDeviceKey, newDeviceKey, normaliseCredential } from './devices-rules';
import { createDeviceSchema, setDeviceCredentialSchema } from '@aibrains/shared-types';
import { DevicesService } from './devices.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const DEVICE = 'bbbbbbbb-0000-4000-8000-000000000001';
const STUDENT = 'dddddddd-0000-4000-8000-000000000001';
const OTHER = 'dddddddd-0000-4000-8000-000000000002';
const STAFF = 'eeeeeeee-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'principal', jwtToken: 'j', role: 'User', email: '' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
const cancelled = (index: number) => Object.assign(new Error('cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: Array.from({ length: index + 1 }, (_, i) => ({ Code: i === index ? 'ConditionalCheckFailed' : 'None' })),
});
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const device = (over: object = {}) => ({ tenantId: 't', entityKey: DeviceKeys.device(SCHOOL, DEVICE), entityType: 'DEVICE', schoolId: SCHOOL, deviceId: DEVICE, label: 'Gate reader', accepts: ['rfid_card'], status: 'active', keyHash: 'h', keyHint: 'abcd', keyIssuedAt: 'x', version: 2, ...over });

function build(rows: Record<string, any>, opts: { inScope?: boolean; staffEdit?: boolean; staff?: boolean | object; commitError?: Error; queryItems?: unknown[] } = {}) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
    query: jest.fn().mockResolvedValue({ items: opts.queryItems ?? [], hasMore: false }),
  };
  const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: 'Principal' }), checkStudentInScope: jest.fn().mockResolvedValue(opts.inScope ?? true), isStudentInScope: jest.fn((_s: unknown, id: string) => id === STUDENT) };
  const audit: any = { commit: jest.fn(async () => { if (opts.commitError) throw opts.commitError; return 'committed'; }) };
  const identity: any = {
    checkPermission: jest.fn().mockResolvedValue({ allowed: opts.staffEdit ?? true }),
    getStaffIfExists: jest.fn().mockResolvedValue(opts.staff === false ? null : typeof opts.staff === 'object' ? opts.staff : { staffId: STAFF, primarySchoolId: SCHOOL }),
  };
  return { service: new DevicesService(ddb, scope, audit, identity), ddb, audit, identity, scope };
}

describe('device rules', () => {
  it('a device key is shown once, kept only as a hash and compared in constant time', () => {
    const k = newDeviceKey();
    expect(k.key).toMatch(/^edd_[A-Za-z0-9_-]{43}$/);
    expect(k.hash).toBe(hashDeviceKey(k.key));
    expect(k.hash).not.toContain(k.key.slice(4));
    expect(deviceKeyMatches(k.key, k.hash)).toBe(true);
    expect(deviceKeyMatches(newDeviceKey().key, k.hash)).toBe(false);
    expect(deviceKeyMatches(k.key.slice(4), k.hash)).toBe(false);
    expect(deviceKeyMatches(k.key, undefined)).toBe(false);
    expect(deviceKeyMatches(undefined as never, k.hash)).toBe(false);
  });

  it('card and enrolment numbers are stored upper-case without separators', () => {
    expect(normaliseCredential(' 04:a2-1b 9f ')).toBe('04A21B9F');
    expect(normaliseCredential('0012345678')).toBe('0012345678');
    expect(normaliseCredential('')).toBeUndefined();
    expect(normaliseCredential('a'.repeat(65))).toBeUndefined();
    expect(normaliseCredential('<script>')).toBeUndefined();
  });

  it('bodies: a device reads at least one kind; only cards and enrolment numbers are mapped by hand', () => {
    expect(createDeviceSchema.safeParse({ schoolId: SCHOOL, label: 'Gate', accepts: [] }).success).toBe(false);
    expect(createDeviceSchema.safeParse({ schoolId: SCHOOL, label: 'Gate', accepts: ['iris'] }).success).toBe(false);
    expect(setDeviceCredentialSchema.safeParse({ schoolId: SCHOOL, kind: 'qr', value: 'x', personType: 'student', personId: STUDENT }).success).toBe(false);
    expect(setDeviceCredentialSchema.safeParse({ schoolId: SCHOOL, kind: 'biometric_id', value: '17', personType: 'staff', personId: STAFF, template: 'x' }).success).toBe(false);
  });
});

describe('DevicesService', () => {
  it('everything is 404 while acadDevices is off', async () => {
    flags({});
    const { service, ddb } = build({});
    expect(await code(service.list(SCHOOL, ctx))).toBe('DEVICES_DISABLED');
    expect(await code(service.setCredential({ schoolId: SCHOOL, kind: 'rfid_card', value: '01', personType: 'student', personId: STUDENT }, ctx))).toBe('DEVICES_DISABLED');
    expect(ddb.getClient).not.toHaveBeenCalled();
  });

  it('registering returns the key once and stores only its hash; the answer never carries the hash', async () => {
    flags({ acadDevices: 'on' });
    const { service, audit } = build({});
    const res = await service.create({ schoolId: SCHOOL, label: 'Gate reader', location: 'Main gate', accepts: ['rfid_card', 'rfid_card', 'qr'] }, ctx);
    const item = audit.commit.mock.calls[0][2][0].Put.Item;
    expect(item.keyHash).toBe(hashDeviceKey(res.deviceKey));
    expect(item.accepts).toEqual(['rfid_card', 'qr']);
    expect(JSON.stringify(item)).not.toContain(res.deviceKey);
    expect(JSON.stringify(audit.commit.mock.calls[0][3])).not.toContain(res.deviceKey);
    expect(res.device).not.toHaveProperty('keyHash');
    expect(res.device).toMatchObject({ status: 'active', keyHint: res.deviceKey.slice(-4), version: 1 });
  });

  it('rotating replaces the key under the version; a stale version is 409', async () => {
    flags({ acadDevices: 'on' });
    const rows = { [DeviceKeys.device(SCHOOL, DEVICE)]: device() };
    const ok = build(rows);
    const res = await ok.service.rotateKey(DEVICE, SCHOOL, 2, ctx);
    const put = ok.audit.commit.mock.calls[0][2][0].Put;
    expect(put.Item.keyHash).toBe(hashDeviceKey(res.deviceKey));
    expect(put.ExpressionAttributeValues).toEqual({ ':v': 2 });
    expect(ok.audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'DEVICE_KEY_ROTATED' });
    expect(await code(build(rows, { commitError: cancelled(0) }).service.rotateKey(DEVICE, SCHOOL, 1, ctx))).toBe('DEVICE_CHANGED');
    expect(await code(build({}).service.rotateKey(DEVICE, SCHOOL, 1, ctx))).toBe('DEVICE_NOT_FOUND');
  });

  it('retiring is audited as such; the location can be cleared', async () => {
    flags({ acadDevices: 'on' });
    const { service, audit } = build({ [DeviceKeys.device(SCHOOL, DEVICE)]: device({ location: 'Gate' }) });
    const v = await service.update(DEVICE, { schoolId: SCHOOL, status: 'retired', location: null, version: 2 }, ctx);
    expect(v).toMatchObject({ status: 'retired', version: 3 });
    expect(v).not.toHaveProperty('location');
    expect(audit.commit.mock.calls[0][3][0].action).toBe('DEVICE_RETIRED');
  });

  it('a card is mapped to one student per school, both ways, and the audit keeps only its last digits', async () => {
    flags({ acadDevices: 'on' });
    const { service, audit } = build({});
    await service.setCredential({ schoolId: SCHOOL, kind: 'rfid_card', value: '04:a2:1b:9f', personType: 'student', personId: STUDENT }, ctx);
    const items = audit.commit.mock.calls[0][2];
    expect(items[0].Put).toMatchObject({ Item: { entityKey: DeviceKeys.credential(SCHOOL, 'rfid_card', '04A21B9F'), personId: STUDENT }, ConditionExpression: 'attribute_not_exists(entityKey)' });
    expect(items[1].Put.Item.entityKey).toBe(DeviceKeys.credentialOf(SCHOOL, 'student', STUDENT, 'rfid_card', '04A21B9F'));
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'DEVICE_CREDENTIAL_MAPPED', after: { kind: 'rfid_card', valueEnd: '1B9F' } });
    expect(await code(build({}, { commitError: cancelled(0) }).service.setCredential({ schoolId: SCHOOL, kind: 'rfid_card', value: '04A21B9F', personType: 'student', personId: OTHER }, ctx))).toBe('DEVICE_CREDENTIAL_TAKEN');
  });

  it('mapping the same number to the same person again writes nothing', async () => {
    flags({ acadDevices: 'on' });
    const key = DeviceKeys.credential(SCHOOL, 'rfid_card', '04A21B9F');
    const { service, audit } = build({ [key]: { kind: 'rfid_card', value: '04A21B9F', personType: 'student', personId: STUDENT } });
    expect(await service.setCredential({ schoolId: SCHOOL, kind: 'rfid_card', value: '04a21b9f', personType: 'student', personId: STUDENT }, ctx)).toMatchObject({ personId: STUDENT });
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('who may map: a student in scope; staff only with staff:edit and an existing record; a bad number is 400', async () => {
    flags({ acadDevices: 'on' });
    const staffBody = { schoolId: SCHOOL, kind: 'biometric_id' as const, value: '17', personType: 'staff' as const, personId: STAFF };
    expect(await code(build({}, { inScope: false }).service.setCredential({ ...staffBody, personType: 'student', personId: STUDENT }, ctx))).toBe('STUDENT_NOT_FOUND');
    expect(await code(build({}, { staffEdit: false }).service.setCredential(staffBody, ctx))).toBe('DEVICE_STAFF_NOT_ALLOWED');
    expect(await code(build({}, { staff: false }).service.setCredential(staffBody, ctx))).toBe('STAFF_NOT_FOUND');
    expect(await code(build({}, { staff: { staffId: STAFF, primarySchoolId: 'other' } }).service.setCredential(staffBody, ctx))).toBe('DEVICE_STAFF_NOT_AT_SCHOOL');
    expect(await code(build({}, { staff: { staffId: STAFF, primarySchoolId: 'other', schoolAssignments: [{ schoolId: SCHOOL, isPrimary: false }] } }).service.setCredential(staffBody, ctx))).toBe('ok');
    const ok = build({});
    expect(await code(ok.service.setCredential(staffBody, ctx))).toBe('ok');
    expect(ok.identity.checkPermission).toHaveBeenCalledWith('principal', 'staff', 'edit', SCHOOL, ctx);
    expect(await code(build({}).service.setCredential({ ...staffBody, value: '!!' }, ctx))).toBe('DEVICE_CREDENTIAL_INVALID');
  });

  it('removing a card deletes both rows under the owner it was read with', async () => {
    flags({ acadDevices: 'on' });
    const key = DeviceKeys.credential(SCHOOL, 'rfid_card', '04A21B9F');
    const { service, audit } = build({ [key]: { entityKey: key, kind: 'rfid_card', value: '04A21B9F', personType: 'student', personId: STUDENT } });
    await service.removeCredential(SCHOOL, 'rfid_card', '04-a2-1b-9f', ctx);
    const items = audit.commit.mock.calls[0][2];
    expect(items[0].Delete).toMatchObject({ Key: { entityKey: key }, ConditionExpression: 'personId = :p', ExpressionAttributeValues: { ':p': STUDENT } });
    expect(items[1].Delete.Key.entityKey).toBe(DeviceKeys.credentialOf(SCHOOL, 'student', STUDENT, 'rfid_card', '04A21B9F'));
    expect(await code(build({}).service.removeCredential(SCHOOL, 'rfid_card', '01', ctx))).toBe('DEVICE_CREDENTIAL_NOT_FOUND');
  });

  it('lists a person\'s cards and the school\'s devices without key hashes', async () => {
    flags({ acadDevices: 'on' });
    const cards = build({}, { queryItems: [{ kind: 'rfid_card', value: '01', personType: 'student', personId: STUDENT, createdAt: 'a', createdBy: 'b', tenantId: 't', entityKey: 'k' }] });
    expect((await cards.service.credentialsOf(SCHOOL, 'student', STUDENT, ctx)).items).toEqual([{ kind: 'rfid_card', value: '01', personType: 'student', personId: STUDENT, createdAt: 'a', createdBy: 'b' }]);
    expect(cards.ddb.query.mock.calls[0][2]).toBe(DeviceKeys.credentialsOfPrefix(SCHOOL, 'student', STUDENT));
    const list = build({}, { queryItems: [device()] });
    expect(JSON.stringify(await list.service.list(SCHOOL, ctx))).not.toContain('keyHash');
  });

  it('a day\'s device log: students only in the caller\'s scope; staff needs permission to edit staff', async () => {
    flags({ acadDevices: 'on' });
    const row = (personType: string, personId: string) => ({ tenantId: 't', entityKey: 'k', entityType: 'DEVICE_PUNCH', schoolId: SCHOOL, date: '2027-01-05', personType, personId, firstIn: '07:42', firstInAt: 'a', firstInDeviceId: DEVICE, ttl: 1 });
    const students = build({}, { queryItems: [row('student', STUDENT), row('student', OTHER)] });
    const res = await students.service.punches(SCHOOL, '2027-01-05', 'student', ctx);
    expect(res.items).toEqual([{ schoolId: SCHOOL, date: '2027-01-05', personType: 'student', personId: STUDENT, firstIn: '07:42', firstInAt: 'a', firstInDeviceId: DEVICE }]);
    expect(students.ddb.query.mock.calls[0][2]).toBe(DeviceKeys.punchPrefix(SCHOOL, '2027-01-05', 'student'));
    expect(students.identity.checkPermission).not.toHaveBeenCalled();

    const staff = build({}, { queryItems: [row('staff', STAFF)] });
    expect((await staff.service.punches(SCHOOL, '2027-01-05', 'staff', ctx)).items).toHaveLength(1);
    expect(staff.identity.checkPermission).toHaveBeenCalledWith('principal', 'staff', 'edit', SCHOOL, ctx);
    const refused = build({}, { staffEdit: false, queryItems: [row('staff', STAFF)] });
    expect(await code(refused.service.punches(SCHOOL, '2027-01-05', 'staff', ctx))).toBe('DEVICE_STAFF_NOT_ALLOWED');
    expect(refused.ddb.query).not.toHaveBeenCalled();
    flags({});
    expect(await code(build({}).service.punches(SCHOOL, '2027-01-05', 'staff', ctx))).toBe('DEVICES_DISABLED');
  });
});
