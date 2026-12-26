import { Logger } from '@nestjs/common';
import { HealthRoomService } from './health-room.service';
import { readOnlyAllows } from '@app/auth/read-only-access';
import type { DataScope } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const ASHA = '33333333-3333-4333-8333-333333333333';
const BLAKE = '44444444-4444-4444-8444-444444444444';
const SECTION = '55555555-5555-4555-8555-555555555555';
const OTHER_SECTION = '66666666-6666-4666-8666-666666666666';

const OTHER_STAFF = '77777777-7777-4777-8777-777777777777';
const NOTE = 'Scraped knee on the gravel';
const MESSAGE = 'Asha came to the health room with a scraped knee and is going back to class';
const VOID_REASON = 'Written on the wrong child';
const FREE_TEXT = [NOTE, MESSAGE, VOID_REASON, 'Asha', 'Blake', 'Rivera', 'scraped', 'injury', 'cleaned_bandaged'];

const ctx = (role: string, userId = `${role.toLowerCase()}-1`): RequestContext =>
  ({ tenantId: TENANT, userId, role: role === 'TenantAdmin' ? 'TenantAdmin' : 'User', jwtToken: 't', email: 'x@example.com' } as RequestContext);

const school = (role: string): DataScope => ({ type: 'school', schoolId: SCHOOL, role });
const scopes: Record<string, DataScope> = {
  tenantadmin: school('TenantAdmin'), principal: school('Principal'), viceprincipal: school('VicePrincipal'), nurse: school('Nurse'),
  counselor: school('Counselor'), staff: school('Staff'), accountant: school('Accountant'),
  teacher: { type: 'section', schoolId: SCHOOL, sectionIds: [SECTION], studentIds: [ASHA], role: 'Teacher', staffId: 'staff-t' },
  parent: { type: 'student', schoolId: SCHOOL, studentIds: [ASHA], role: 'Parent' },
  student: { type: 'student', schoolId: SCHOOL, studentIds: [ASHA], role: 'Student' },
};

function setup() {
  const store = new Map<string, any>();
  const put = (row: any) => store.set(row.entityKey, row);
  const student = (studentId: string, firstName: string, guardians: unknown[]) =>
    put({ tenantId: TENANT, entityKey: `STUDENT#${studentId}`, studentId, firstName, lastName: 'Rivera', primarySchoolId: SCHOOL, status: 'active', guardians });
  student(ASHA, 'Asha', [
    { guardianId: 'g-a', userId: 'parent-1' },
    { guardianId: 'g-r', userId: 'parent-restricted', contactRestricted: true },
    { guardianId: 'g-e', userId: 'parent-ended' },
  ]);
  student(BLAKE, 'Blake', [{ guardianId: 'g-b', userId: 'parent-2' }]);
  for (const [u, s] of [['parent-1', ASHA], ['parent-restricted', ASHA], ['parent-2', BLAKE]]) put({ tenantId: TENANT, entityKey: `GUARDIAN_LINK#${u}#${s}`, studentId: s });
  for (const [sec, s] of [[SECTION, ASHA], [OTHER_SECTION, BLAKE]]) put({ tenantId: TENANT, entityKey: `SEC_ENROLL#${SCHOOL}#${sec}#${s}`, studentId: s, isActive: true });

  const clone = <T>(v: T): T => structuredClone(v);
  const send = jest.fn().mockImplementation(async () => ({
    Items: [...store.values()].filter((r) => r.gsi1sk?.startsWith('HEALTH_VISIT#')).sort((a, b) => a.gsi1sk.localeCompare(b.gsi1sk)).map(clone),
  }));
  const dynamoDb = {
    getClient: jest.fn().mockResolvedValue({ send }),
    getTableName: jest.fn().mockReturnValue('academics'),
    getItem: jest.fn().mockImplementation(async (_c: unknown, _t: string, key: string) => (store.has(key) ? clone(store.get(key)) : null)),
    query: jest.fn().mockImplementation(async (_c: unknown, _t: string, prefix: string) => ({ items: [...store.values()].filter((r) => r.entityKey.startsWith(prefix)).map(clone) })),
    batchGetItems: jest.fn().mockImplementation(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.map((k) => store.get(k.entityKey)).filter(Boolean).map(clone)),
  };
  const dataScope = { resolveScope: jest.fn().mockImplementation(async (_u: string, _s: string, c: RequestContext) => scopes[c.userId.split('-')[0]]) };
  const identity = {
    getOwnStaffId: jest.fn().mockResolvedValue({ staffId: 'staff-n' }),
    getStaffIfExists: jest.fn().mockImplementation(async (id: string) => ({ firstName: 'Grace', lastSurname: 'Holloway', primarySchoolId: id === OTHER_STAFF ? OTHER_SECTION : SCHOOL })),
    getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
  };
  const audit = {
    commit: jest.fn().mockImplementation(async (_c: unknown, _x: unknown, items: Array<{ Put?: { Item: any; ConditionExpression?: string } }>) => {
      for (const i of items) {
        if ((i as any).Delete) store.delete((i as any).Delete.Key.entityKey);
        if (!i.Put) continue;
        const old = store.get(i.Put.Item.entityKey);
        if (old && i.Put.ConditionExpression === 'attribute_not_exists(entityKey)') throw Object.assign(new Error('x'), { name: 'TransactionCanceledException' });
        put(clone(i.Put.Item));
      }
      return 'committed';
    }),
  };
  const systemMessages = { send: jest.fn().mockResolvedValue({ recipients: 1 }) };
  const service = new HealthRoomService(dynamoDb as never, dataScope as never, identity as never, audit as never, systemMessages as never);
  const actions = () => audit.commit.mock.calls.flatMap((c) => c[3].map((e: { action: string }) => e.action));
  return { service, store, dynamoDb, audit, actions, systemMessages };
}

const log = { why: 'injury' as const, whyNote: NOTE, temperatureC: 38.4, done: ['cleaned_bandaged' as const], then: 'back_to_class' as const };
const arrive = { schoolId: SCHOOL, studentId: ASHA };
const code = (c: string) => ({ response: { code: c } });

describe('HealthRoomService (#2384)', () => {
  let logged: string[];
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadHealthRoom: 'on' } });
    logged = [];
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...a: unknown[]) => { logged.push(JSON.stringify(a)); });
    }
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.restoreAllMocks();
  });

  it('answers 404 HEALTH_ROOM_DISABLED everywhere while acadHealthRoom is off', async () => {
    delete process.env.CORE_FLAGS_JSON;
    const { service, audit } = setup();
    const off = code('HEALTH_ROOM_DISABLED');
    await expect(service.day({ schoolId: SCHOOL }, ctx('Nurse'))).rejects.toMatchObject(off);
    await expect(service.create(arrive, ctx('Nurse'))).rejects.toMatchObject(off);
    await expect(service.presence({ schoolId: SCHOOL, sectionId: SECTION }, ctx('Teacher'))).rejects.toMatchObject(off);
    await expect(service.familyList(ASHA, ctx('Parent'))).rejects.toMatchObject(off);
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('the tenant admin writes, sees a day without reasons, and each reason opened is audited', async () => {
    const { service, actions } = setup();
    const admin = ctx('TenantAdmin');
    const made = await service.create({ ...arrive, ...log }, admin);
    const day = await service.day({ schoolId: SCHOOL }, admin);
    expect(day.view).toBe('limited');
    expect(JSON.stringify(day)).not.toMatch(/injury|gravel/);
    expect(await service.get(SCHOOL, made.visitId, admin)).toMatchObject({ why: 'injury', whyNote: NOTE });
    await service.update(made.visitId, { schoolId: SCHOOL, why: 'other' }, admin);
    expect(actions()).toEqual(['HEALTH_VISIT_RECORDED', 'HEALTH_VISIT_OPENED', 'HEALTH_VISIT_UPDATED']);
  });

  it.each(['Nurse'])('%s writes a visit and reads all of it', async (role) => {
    const { service, actions } = setup();
    const made = await service.create({ ...arrive, ...log }, ctx(role));
    expect(made).toMatchObject({ studentName: 'Asha Rivera', status: 'back_in_class', why: 'injury', whyNote: NOTE, temperatureC: 38.4, done: ['cleaned_bandaged'], recordedBy: { name: 'Grace Holloway' } });
    const day = await service.day({ schoolId: SCHOOL }, ctx(role));
    expect(day).toMatchObject({ view: 'full', totalToday: 1, open: [] });
    expect(day.earlier[0]).toMatchObject({ visitId: made.visitId, why: 'injury', whyNote: NOTE });
    expect(await service.get(SCHOOL, made.visitId, ctx(role))).toMatchObject({ whyNote: NOTE });
    expect(actions()).toEqual(['HEALTH_VISIT_RECORDED', 'HEALTH_DAY_OPENED', 'HEALTH_VISIT_OPENED']);
  });

  it('a student waits as not written, then rests, then waits to be picked up and goes home', async () => {
    const { service } = setup();
    const nurse = ctx('Nurse');
    const made = await service.create(arrive, nurse);
    expect(made.status).toBe('not_written');
    const rest = await service.update(made.visitId, { schoolId: SCHOOL, why: 'fever', then: 'stays_to_rest' }, nurse);
    expect(rest.status).toBe('resting');
    const waiting = await service.update(made.visitId, { schoolId: SCHOOL, then: 'going_home', expectedPickupAt: '2030-01-01T11:30:00Z' }, nurse);
    expect(waiting).toMatchObject({ status: 'waiting_pickup', leftAt: null });
    const home = await service.update(made.visitId, { schoolId: SCHOOL, leftAt: new Date().toISOString() }, nurse);
    expect(home.status).toBe('gone_home');
  });

  it('says what happens next only with a reason', async () => {
    const { service } = setup();
    await expect(service.create({ ...arrive, then: 'back_to_class' }, ctx('Nurse'))).rejects.toMatchObject(code('HEALTH_VISIT_REASON_REQUIRED'));
  });

  it('keeps one open visit per student and repeats an idempotent create', async () => {
    const { service } = setup();
    const first = await service.create({ ...arrive, idempotencyKey: 'key-00000001' }, ctx('Nurse'));
    expect((await service.create({ ...arrive, idempotencyKey: 'key-00000001' }, ctx('Nurse'))).visitId).toBe(first.visitId);
    await expect(service.create(arrive, ctx('Nurse'))).rejects.toMatchObject(code('HEALTH_VISIT_ALREADY_OPEN'));
  });

  it('a student who went back can come again, and can be reopened once', async () => {
    const { service } = setup();
    const nurse = ctx('Nurse');
    const first = await service.create({ ...arrive, ...log }, nurse);
    const second = await service.create(arrive, nurse);
    expect(second.visitId).not.toBe(first.visitId);
    await expect(service.update(first.visitId, { schoolId: SCHOOL, then: 'stays_to_rest' }, nurse)).rejects.toMatchObject(code('HEALTH_VISIT_CHANGED'));
  });

  it('takes a sender only from this school', async () => {
    const { service } = setup();
    await expect(service.create({ ...arrive, sentByStaffId: OTHER_STAFF }, ctx('Nurse'))).rejects.toMatchObject(code('HEALTH_SENDER_NOT_AT_SCHOOL'));
  });

  it('a void landing during "I\'ve read it" is not undone', async () => {
    const { service, store } = setup();
    const made = await service.create({ ...arrive, ...log, familyMessage: MESSAGE }, ctx('Nurse'));
    const key = [...store.keys()].find((k) => k === `HEALTH_VISIT#${SCHOOL}#${made.visitId}`) as string;
    // The void committed after the notice was read: the visit carries it, the notice read did not.
    store.set(key, { ...store.get(key), voided: { at: new Date().toISOString(), reason: VOID_REASON } });
    await expect(service.acknowledge(made.visitId, ASHA, ctx('Parent'))).rejects.toMatchObject(code('HEALTH_VISIT_NOT_FOUND'));
  });

  it('refuses a student of another school, and a change once the student has left', async () => {
    const { service, store } = setup();
    const nurse = ctx('Nurse');
    const made = await service.create(arrive, nurse);
    const blake = store.get(`STUDENT#${BLAKE}`);
    store.set(`STUDENT#${BLAKE}`, { ...blake, primarySchoolId: OTHER_SECTION });
    await expect(service.create({ schoolId: SCHOOL, studentId: BLAKE }, nurse)).rejects.toMatchObject(code('HEALTH_STUDENT_NOT_AT_SCHOOL'));
    store.set(`STUDENT#${ASHA}`, { ...store.get(`STUDENT#${ASHA}`), status: 'withdrawn' });
    await expect(service.update(made.visitId, { schoolId: SCHOOL, why: 'other' }, nurse)).rejects.toMatchObject(code('HEALTH_STUDENT_NOT_AT_SCHOOL'));
  });

  it('keeps a student who went home gone when the same answer is sent again', async () => {
    const { service } = setup();
    const nurse = ctx('Nurse');
    const made = await service.create({ ...arrive, why: 'fever', then: 'going_home' }, nurse);
    await service.update(made.visitId, { schoolId: SCHOOL, leftAt: new Date().toISOString() }, nurse);
    expect((await service.update(made.visitId, { schoolId: SCHOOL, then: 'going_home' }, nurse)).status).toBe('gone_home');
  });

  it('gives leaders today only', async () => {
    const { service } = setup();
    await expect(service.day({ schoolId: SCHOOL, date: '2020-01-01' }, ctx('Principal'))).rejects.toMatchObject(code('HEALTH_ROOM_TODAY_ONLY'));
    await expect(service.day({ schoolId: SCHOOL, date: '2020-01-01' }, ctx('Nurse'))).resolves.toMatchObject({ totalToday: 0 });
    await expect(service.day({ schoolId: SCHOOL, from: '2020-01-01' }, ctx('Principal'))).rejects.toMatchObject(code('HEALTH_ROOM_TODAY_ONLY'));
    await expect(service.day({ schoolId: SCHOOL, date: '2020-03-01', from: '2020-01-01' }, ctx('Nurse'))).rejects.toMatchObject(code('HEALTH_ROOM_DATES'));
  });

  it('returns no health data when the read cannot be audited', async () => {
    const { service, audit } = setup();
    const made = await service.create(arrive, ctx('Nurse'));
    audit.commit.mockRejectedValue(new Error('down'));
    await expect(service.day({ schoolId: SCHOOL }, ctx('Nurse'))).rejects.toThrow('down');
    await expect(service.get(SCHOOL, made.visitId, ctx('Nurse'))).rejects.toThrow('down');
  });

  it('is closed to the read-only review account', () => {
    for (const path of ['', '/presence', '/family', `/visits/${ASHA}`]) {
      expect(readOnlyAllows('GET', `/academics/health-room${path}`)).toBe(false);
    }
  });

  it.each(['Principal', 'VicePrincipal'])('%s sees who, since when and what next, and nothing about why', async (role) => {
    const { service } = setup();
    await service.create({ ...arrive, why: 'injury', whyNote: NOTE, done: ['cleaned_bandaged'], then: 'stays_to_rest', familyMessage: MESSAGE }, ctx('Nurse'));
    const day = await service.day({ schoolId: SCHOOL }, ctx(role));
    expect(day.view).toBe('limited');
    expect(Object.keys(day.open[0]).sort()).toEqual(['arrivedAt', 'gradeLevel', 'leftAt', 'status', 'studentId', 'studentName', 'visitId']);
    for (const text of [NOTE, MESSAGE, 'injury', 'cleaned_bandaged']) expect(JSON.stringify(day)).not.toContain(text);
    await expect(service.get(SCHOOL, day.open[0].visitId, ctx(role))).rejects.toMatchObject(code('HEALTH_ROOM_NOT_ALLOWED'));
    await expect(service.create(arrive, ctx(role))).rejects.toMatchObject(code('HEALTH_ROOM_NOT_ALLOWED'));
    await expect(service.update(day.open[0].visitId, { schoolId: SCHOOL, why: 'other' }, ctx(role))).rejects.toMatchObject(code('HEALTH_ROOM_NOT_ALLOWED'));
  });

  it.each(['Teacher', 'Counselor', 'Staff', 'Accountant', 'Parent', 'Student'])('%s gets no day view, no visit and no write', async (role) => {
    const { service } = setup();
    const made = await service.create(arrive, ctx('Nurse'));
    const refused = code('HEALTH_ROOM_NOT_ALLOWED');
    await expect(service.day({ schoolId: SCHOOL }, ctx(role))).rejects.toMatchObject(refused);
    await expect(service.get(SCHOOL, made.visitId, ctx(role))).rejects.toMatchObject(refused);
    await expect(service.create(arrive, ctx(role))).rejects.toMatchObject(refused);
    await expect(service.voidVisit(made.visitId, { schoolId: SCHOOL, reason: VOID_REASON }, ctx(role))).rejects.toMatchObject(refused);
  });

  it('a teacher learns who of their own classroom is there, never why', async () => {
    const { service } = setup();
    await service.create({ ...arrive, why: 'fever', whyNote: NOTE }, ctx('Nurse'));
    await service.create({ schoolId: SCHOOL, studentId: BLAKE }, ctx('Nurse'));
    const seen = await service.presence({ schoolId: SCHOOL, sectionId: SECTION }, ctx('Teacher'));
    expect(seen.here).toEqual([{ studentId: ASHA, since: expect.any(String) }]);
    expect(seen.back).toEqual([]);
    expect(JSON.stringify(seen)).not.toMatch(/fever|visitId|gravel/);
    await expect(service.presence({ schoolId: SCHOOL, sectionId: OTHER_SECTION }, ctx('Teacher'))).rejects.toMatchObject(code('HEALTH_ROOM_NOT_ALLOWED'));
    for (const role of ['Counselor', 'Staff', 'Parent', 'Student']) {
      await expect(service.presence({ schoolId: SCHOOL, sectionId: SECTION }, ctx(role))).rejects.toMatchObject(code('HEALTH_ROOM_NOT_ALLOWED'));
    }
  });

  it('a teacher is told when the student is back', async () => {
    const { service } = setup();
    await service.create({ ...arrive, ...log }, ctx('Nurse'));
    const seen = await service.presence({ schoolId: SCHOOL, sectionId: SECTION }, ctx('Teacher'));
    expect(seen).toEqual({ here: [], back: [{ studentId: ASHA, at: expect.any(String) }] });
  });

  describe('the family', () => {
    it('sees nothing until told, then the words as sent, once, for its own child', async () => {
      const { service, systemMessages } = setup();
      const nurse = ctx('Nurse');
      const made = await service.create({ ...arrive, ...log }, nurse);
      expect((await service.familyList(ASHA, ctx('Parent'))).items).toEqual([]);
      await service.update(made.visitId, { schoolId: SCHOOL, familyMessage: MESSAGE }, nurse);
      await service.update(made.visitId, { schoolId: SCHOOL, familyMessage: 'A second wording' }, nurse);
      expect(systemMessages.send).toHaveBeenCalledTimes(1);
      const sent = systemMessages.send.mock.calls[0][1];
      expect(sent).toMatchObject({ studentId: ASHA, recipients: ['guardian:parent-1'], title: 'A note from school about Asha', body: 'Open the app to read it.' });
      const mine = await service.familyList(ASHA, ctx('Parent'));
      expect(mine.items).toEqual([{ visitId: made.visitId, studentId: ASHA, arrivedAt: made.arrivedAt, message: MESSAGE, toldAt: expect.any(String), acknowledgedAt: null }]);
      const read = await service.acknowledge(made.visitId, ASHA, ctx('Parent'));
      expect(read.acknowledgedAt).toEqual(expect.any(String));
      await expect(service.familyList(ASHA, ctx('Parent', 'parent-2'))).rejects.toMatchObject(code('STUDENT_NOT_FOUND'));
      await expect(service.acknowledge(made.visitId, BLAKE, ctx('Parent', 'parent-2'))).rejects.toMatchObject(code('HEALTH_VISIT_NOT_FOUND'));
      await service.voidVisit(made.visitId, { schoolId: SCHOOL, reason: VOID_REASON }, nurse);
      await expect(service.acknowledge(made.visitId, ASHA, ctx('Parent'))).rejects.toMatchObject(code('HEALTH_VISIT_NOT_FOUND'));
    });

    it.each(['parent-restricted', 'parent-ended'])('%s sees nothing', async (userId) => {
      const { service } = setup();
      await service.create({ ...arrive, ...log, familyMessage: MESSAGE }, ctx('Nurse'));
      await expect(service.familyList(ASHA, ctx('Parent', userId))).rejects.toMatchObject(code('STUDENT_NOT_FOUND'));
    });
  });

  it('a wrong visit is marked wrong with a reason, kept, and leaves every view', async () => {
    const { service, store } = setup();
    const nurse = ctx('Nurse');
    const made = await service.create({ ...arrive, ...log, familyMessage: MESSAGE }, nurse);
    const voided = await service.voidVisit(made.visitId, { schoolId: SCHOOL, reason: VOID_REASON }, nurse);
    expect(voided.voided).toMatchObject({ reason: VOID_REASON });
    expect((await service.day({ schoolId: SCHOOL }, nurse)).totalToday).toBe(0);
    expect((await service.familyList(ASHA, ctx('Parent'))).items).toEqual([]);
    expect([...store.keys()].some((k) => k.includes(made.visitId))).toBe(true);
    await expect(service.update(made.visitId, { schoolId: SCHOOL, why: 'other' }, nurse)).rejects.toMatchObject(code('HEALTH_VISIT_VOIDED'));
  });

  it('keeps reasons, notes, messages and names out of logs and audit rows', async () => {
    const { service, audit } = setup();
    const nurse = ctx('Nurse');
    const made = await service.create({ ...arrive, ...log, familyMessage: MESSAGE }, nurse);
    await service.day({ schoolId: SCHOOL }, nurse);
    await service.voidVisit(made.visitId, { schoolId: SCHOOL, reason: VOID_REASON }, nurse);
    const written = JSON.stringify(audit.commit.mock.calls.map((c) => c[3])) + logged.join('');
    for (const text of FREE_TEXT) expect(written).not.toContain(text);
  });

  describe('the room, its places and the readings (#2677)', () => {
    const room = { schoolId: SCHOOL, beds: 2, chairs: 1, location: 'By the girls’ residence' };
    const bed = { kind: 'bed' as const, number: 1 };

    it('gives the day view the room and who is where, a leader included', async () => {
      const { service, actions } = setup();
      await service.setRoom(room, ctx('Nurse'));
      await service.create({ ...arrive, place: bed }, ctx('Nurse'));
      const day = await service.day({ schoolId: SCHOOL }, ctx('Principal'));
      expect(day.room).toEqual({ beds: 2, chairs: 1, location: room.location });
      expect(day.open[0].place).toEqual(bed);
      expect(day.open[0]).not.toHaveProperty('readings');
      expect(actions()).toContain('HEALTH_ROOM_SET');
    });

    it('holds one student to a place, frees it when they leave, and keeps an occupied place in the room', async () => {
      const { service } = setup();
      const nurse = ctx('Nurse');
      await expect(service.create({ ...arrive, place: bed }, nurse)).rejects.toMatchObject(code('HEALTH_PLACE_UNKNOWN'));
      await service.setRoom(room, nurse);
      const first = await service.create({ ...arrive, place: bed }, nurse);
      await expect(service.create({ schoolId: SCHOOL, studentId: BLAKE, place: bed }, nurse)).rejects.toMatchObject(code('HEALTH_PLACE_TAKEN'));
      await expect(service.create({ schoolId: SCHOOL, studentId: BLAKE, place: { kind: 'chair', number: 2 } }, nurse)).rejects.toMatchObject(code('HEALTH_PLACE_UNKNOWN'));
      await expect(service.setRoom({ ...room, beds: 0 }, nurse)).rejects.toMatchObject(code('HEALTH_PLACE_TAKEN'));
      await service.update(first.visitId, { schoolId: SCHOOL, why: 'injury', then: 'back_to_class' }, nurse);
      await expect(service.create({ schoolId: SCHOOL, studentId: BLAKE, place: bed }, nurse)).resolves.toMatchObject({ place: bed });
      await expect(service.update(first.visitId, { schoolId: SCHOOL, then: 'stays_to_rest' }, nurse)).rejects.toMatchObject(code('HEALTH_PLACE_TAKEN'));
    });

    it('checks the room again when a student comes back to a place', async () => {
      const { service } = setup();
      const nurse = ctx('Nurse');
      await service.setRoom(room, nurse);
      const made = await service.create({ ...arrive, place: { kind: 'bed', number: 2 } }, nurse);
      const left = await service.update(made.visitId, { schoolId: SCHOOL, why: 'injury', then: 'back_to_class' }, nurse);
      expect(left).not.toHaveProperty('place');
      await service.setRoom({ ...room, beds: 1 }, nurse);
      await expect(service.update(made.visitId, { schoolId: SCHOOL, then: 'stays_to_rest' }, nurse)).rejects.toMatchObject(code('HEALTH_PLACE_UNKNOWN'));
    });

    it('lets only one of two writers take a place, and a voided visit frees it', async () => {
      const { service, store, dynamoDb } = setup();
      const nurse = ctx('Nurse');
      await service.setRoom(room, nurse);
      const first = await service.create({ ...arrive, place: bed }, nurse);
      const key = `HEALTH_PLACE#${SCHOOL}#bed#1`;
      const held = store.get(key);
      const blake = { schoolId: SCHOOL, studentId: BLAKE, place: bed };
      // The second writer read before the first wrote: only the write condition is left to stop it.
      const read = dynamoDb.getItem.getMockImplementation() as (...a: unknown[]) => Promise<unknown>;
      dynamoDb.getItem.mockImplementation(async (c: unknown, t: string, k: string) => (k === key ? null : read(c, t, k)));
      await expect(service.create(blake, nurse)).rejects.toMatchObject(code('HEALTH_VISIT_CHANGED'));
      dynamoDb.getItem.mockImplementation(read);
      expect(store.get(key).visitId).toBe(held.visitId);
      await service.voidVisit(first.visitId, { schoolId: SCHOOL, reason: VOID_REASON }, nurse);
      expect(store.has(key)).toBe(false);
    });

    it('takes the same temperature five minutes later as a new reading', async () => {
      jest.useFakeTimers({ now: new Date('2027-01-05T18:00:00.000Z') });
      const { service } = setup();
      const nurse = ctx('Nurse');
      const made = await service.create({ ...arrive, temperatureC: 38.4 }, nurse);
      jest.advanceTimersByTime(5 * 60_000);
      const again = await service.update(made.visitId, { schoolId: SCHOOL, temperatureC: 38.4 }, nurse);
      expect(again.readings).toHaveLength(2);
      jest.useRealTimers();
    });

    it('charts each reading with its time and drops a mistyped one', async () => {
      jest.useFakeTimers({ now: new Date('2027-01-05T18:00:00.000Z') });
      const { service } = setup();
      const nurse = ctx('Nurse');
      const made = await service.create({ ...arrive, temperatureC: 38.4 }, nurse);
      await service.update(made.visitId, { schoolId: SCHOOL, temperatureC: 38.4 }, nurse);
      jest.advanceTimersByTime(2 * 3_600_000);
      await service.update(made.visitId, { schoolId: SCHOOL, temperatureC: 37.9 }, nurse);
      jest.advanceTimersByTime(60_000);
      const wrong = await service.update(made.visitId, { schoolId: SCHOOL, temperatureC: 44 }, nurse);
      expect(wrong.readings.map((r) => r.temperatureC)).toEqual([38.4, 37.9, 44]);
      const right = await service.update(made.visitId, { schoolId: SCHOOL, removeReadingAt: wrong.readings[2].at }, nurse);
      expect(right.temperatureC).toBe(37.9);
      expect(right.readings).toEqual([{ at: '2027-01-05T18:00:00.000Z', temperatureC: 38.4 }, { at: '2027-01-05T20:00:00.000Z', temperatureC: 37.9 }]);
      await expect(service.update(made.visitId, { schoolId: SCHOOL, removeReadingAt: wrong.readings[2].at }, nurse)).rejects.toMatchObject(code('HEALTH_READING_NOT_FOUND'));
      jest.useRealTimers();
    });

    it.each(['Principal', 'VicePrincipal', 'Teacher', 'Counselor', 'Staff', 'Accountant', 'Parent', 'Student'])('%s cannot set the room, take a place or write a reading', async (role) => {
      const { service, audit } = setup();
      const made = await service.create(arrive, ctx('Nurse'));
      const before = audit.commit.mock.calls.length;
      const refused = code('HEALTH_ROOM_NOT_ALLOWED');
      await expect(service.setRoom(room, ctx(role))).rejects.toMatchObject(refused);
      await expect(service.create({ ...arrive, place: bed, temperatureC: 38 }, ctx(role))).rejects.toMatchObject(refused);
      await expect(service.update(made.visitId, { schoolId: SCHOOL, temperatureC: 38 }, ctx(role))).rejects.toMatchObject(refused);
      await expect(service.get(SCHOOL, made.visitId, ctx(role))).rejects.toMatchObject(refused);
      expect(audit.commit).toHaveBeenCalledTimes(before);
    });
  });
});
