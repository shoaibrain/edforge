import { Logger } from '@nestjs/common';
import { HealthMedicineService } from './health-medicine.service';
import { HealthRoomService } from './health-room.service';
import type { DataScope } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const ASHA = '33333333-3333-4333-8333-333333333333';
const BLAKE = '44444444-4444-4444-8444-444444444444';
const TODAY = new Date().toISOString().slice(0, 10);
const FREE_TEXT = ['Salbutamol', 'two puffs', 'before games', 'felt wheezy', 'wrong child', 'Asha', 'Blake'];

const ctx = (role: string, userId = `${role.toLowerCase()}-1`): RequestContext =>
  ({ tenantId: TENANT, userId, role: role === 'TenantAdmin' ? 'TenantAdmin' : 'User', jwtToken: 't', email: 'x@example.com' } as RequestContext);
const scope = (role: string): DataScope => ({ type: role === 'Parent' ? 'student' : 'school', schoolId: SCHOOL, role });
const scopes: Record<string, DataScope> = Object.fromEntries(
  ['TenantAdmin', 'Principal', 'VicePrincipal', 'Nurse', 'Teacher', 'Counselor', 'Staff', 'Accountant', 'Parent', 'Student'].map((r) => [r.toLowerCase(), scope(r)]),
);

function setup() {
  const store = new Map<string, any>();
  const put = (row: any) => store.set(row.entityKey, row);
  const student = (studentId: string, firstName: string, guardians: unknown[]) =>
    put({ tenantId: TENANT, entityKey: `STUDENT#${studentId}`, studentId, firstName, lastName: 'Rivera', primarySchoolId: SCHOOL, status: 'active', guardians });
  student(ASHA, 'Asha', [{ guardianId: 'a', userId: 'parent-1' }, { guardianId: 'r', userId: 'parent-restricted', contactRestricted: true }]);
  student(BLAKE, 'Blake', [{ guardianId: 'b', userId: 'parent-2' }]);
  for (const [u, s] of [['parent-1', ASHA], ['parent-restricted', ASHA], ['parent-2', BLAKE]]) put({ tenantId: TENANT, entityKey: `GUARDIAN_LINK#${u}#${s}`, studentId: s });

  const clone = <T>(v: T): T => structuredClone(v);
  const dynamoDb = {
    getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
    getTableName: jest.fn().mockReturnValue('academics'),
    getItem: jest.fn().mockImplementation(async (_c: unknown, _t: string, key: string) => (store.has(key) ? clone(store.get(key)) : null)),
    query: jest.fn().mockImplementation(async (_c: unknown, _t: string, prefix: string) => ({ items: [...store.values()].filter((r) => r.entityKey.startsWith(prefix)).map(clone) })),
    batchGetItems: jest.fn().mockImplementation(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.map((k) => store.get(k.entityKey)).filter(Boolean).map(clone)),
  };
  const dataScope = { resolveScope: jest.fn().mockImplementation(async (_u: string, _s: string, c: RequestContext) => scopes[c.userId.split('-')[0]]) };
  const identity = {
    getOwnStaffId: jest.fn().mockResolvedValue({ staffId: 'staff-n' }),
    getStaffIfExists: jest.fn().mockResolvedValue({ firstName: 'Grace', lastSurname: 'Holloway' }),
    getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
  };
  const audit = {
    commit: jest.fn().mockImplementation(async (_c: unknown, _x: unknown, items: any[]) => {
      if (items.some((i) => i.Put?.ConditionExpression === 'attribute_not_exists(entityKey)' && store.has(i.Put.Item.entityKey))) {
        throw Object.assign(new Error('x'), { name: 'TransactionCanceledException' });
      }
      for (const i of items) {
        if (i.Delete) store.delete(i.Delete.Key.entityKey);
        if (i.Put) put(clone(i.Put.Item));
      }
      return 'committed';
    }),
  };
  const room = new HealthRoomService(dynamoDb as never, dataScope as never, identity as never, audit as never, {} as never);
  const service = new HealthMedicineService(dynamoDb as never, audit as never, room);
  const actions = () => audit.commit.mock.calls.flatMap((c) => c[3].map((e: { action: string }) => e.action));
  return { service, audit, actions, store };
}

const order = { medicine: 'Salbutamol', dose: 'two puffs', times: ['12:30'], from: TODAY, to: TODAY, instructions: 'before games' };
const staffOrder = { schoolId: SCHOOL, studentId: ASHA, ...order };
const at = { schoolId: SCHOOL, studentId: ASHA };
const code = (c: string) => ({ response: { code: c } });

describe('HealthMedicineService (#2384, #2542)', () => {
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

  it('is 404 while the switch is off', async () => {
    delete process.env.CORE_FLAGS_JSON;
    const { service } = setup();
    await expect(service.due({ schoolId: SCHOOL }, ctx('Nurse'))).rejects.toMatchObject(code('HEALTH_ROOM_DISABLED'));
    await expect(service.familyList(ASHA, ctx('Parent'))).rejects.toMatchObject(code('HEALTH_ROOM_DISABLED'));
  });

  it.each(['Nurse', 'TenantAdmin'])('%s writes an order, sees it due, records the dose once and can mark it wrong', async (role) => {
    const { service, actions } = setup();
    const who = ctx(role);
    const made = await service.create(staffOrder, who);
    const due = await service.due({ schoolId: SCHOOL }, who);
    expect(due.items).toEqual([expect.objectContaining({ orderId: made.orderId, studentName: 'Asha Rivera', dueTime: '12:30', medicine: 'Salbutamol', given: [] })]);
    const dose = await service.give(made.orderId, { ...at, dueTime: '12:30', note: 'felt wheezy' }, who);
    await expect(service.give(made.orderId, { ...at, dueTime: '12:30' }, who)).rejects.toMatchObject(code('HEALTH_DOSE_ALREADY_GIVEN'));
    expect((await service.due({ schoolId: SCHOOL }, who)).items[0].given).toHaveLength(1);
    await service.voidDose(made.orderId, dose.doseId, { ...at, reason: 'wrong child' }, who);
    expect((await service.due({ schoolId: SCHOOL }, who)).items[0].given).toEqual([]);
    await expect(service.give(made.orderId, { ...at, dueTime: '12:30' }, who)).resolves.toMatchObject({ dueTime: '12:30' });
    expect(actions()).toContain('HEALTH_MEDICINE_OPENED');
  });

  it('refuses a due time the order does not have, and a dose after it ended', async () => {
    const { service } = setup();
    const made = await service.create(staffOrder, ctx('Nurse'));
    await expect(service.give(made.orderId, { ...at, dueTime: '09:00' }, ctx('Nurse'))).rejects.toMatchObject(code('HEALTH_DOSE_NOT_DUE'));
    await service.end(made.orderId, at, ctx('Nurse'));
    await expect(service.give(made.orderId, { ...at, dueTime: '12:30' }, ctx('Nurse'))).rejects.toMatchObject(code('HEALTH_ORDER_NOT_ACTIVE'));
  });

  it.each(['Principal', 'VicePrincipal', 'Teacher', 'Counselor', 'Staff', 'Accountant', 'Parent', 'Student'])('%s has no staff access to medicine', async (role) => {
    const { service } = setup();
    const made = await service.create(staffOrder, ctx('Nurse'));
    const no = code('HEALTH_ROOM_NOT_ALLOWED');
    await expect(service.due({ schoolId: SCHOOL }, ctx(role))).rejects.toMatchObject(no);
    await expect(service.create(staffOrder, ctx(role))).rejects.toMatchObject(no);
    await expect(service.give(made.orderId, at, ctx(role))).rejects.toMatchObject(no);
    await expect(service.end(made.orderId, at, ctx(role))).rejects.toMatchObject(no);
  });

  it('a family writes and ends its own order and sees doses, without the staff note', async () => {
    const { service } = setup();
    const made = await service.familyCreate({ studentId: ASHA, ...order }, ctx('Parent'));
    expect(made.writtenBy).toBe('family');
    await service.give(made.orderId, { ...at, dueTime: '12:30', note: 'felt wheezy' }, ctx('Nurse'));
    const mine = await service.familyList(ASHA, ctx('Parent'));
    expect(mine.items[0].given).toEqual([{ doseId: expect.any(String), at: expect.any(String), by: 'Grace Holloway' }]);
    expect(JSON.stringify(mine)).not.toContain('felt wheezy');
    await expect(service.familyEnd(made.orderId, ASHA, ctx('Parent'))).resolves.toMatchObject({ endedAt: expect.any(String) });
  });

  it('a family cannot end an order the school wrote, or touch another child', async () => {
    const { service } = setup();
    const made = await service.create(staffOrder, ctx('Nurse'));
    await expect(service.familyEnd(made.orderId, ASHA, ctx('Parent'))).rejects.toMatchObject(code('HEALTH_ORDER_NOT_YOURS'));
    await expect(service.familyList(ASHA, ctx('Parent', 'parent-2'))).rejects.toMatchObject(code('STUDENT_NOT_FOUND'));
    await expect(service.familyEnd(made.orderId, BLAKE, ctx('Parent', 'parent-2'))).rejects.toMatchObject(code('HEALTH_ORDER_NOT_FOUND'));
    await expect(service.familyList(ASHA, ctx('Parent', 'parent-restricted'))).rejects.toMatchObject(code('STUDENT_NOT_FOUND'));
    await expect(service.familyCreate({ studentId: ASHA, ...order }, ctx('Parent', 'parent-restricted'))).rejects.toMatchObject(code('STUDENT_NOT_FOUND'));
  });

  it('refuses another school\'s student, and any change once the student has left', async () => {
    const { service, store } = setup();
    const nurse = ctx('Nurse');
    const made = await service.create(staffOrder, nurse);
    const dose = await service.give(made.orderId, { ...at, dueTime: '12:30' }, nurse);
    store.set(`STUDENT#${ASHA}`, { ...store.get(`STUDENT#${ASHA}`), primarySchoolId: BLAKE });
    const gone = code('HEALTH_STUDENT_NOT_AT_SCHOOL');
    await expect(service.create(staffOrder, nurse)).rejects.toMatchObject(gone);
    await expect(service.give(made.orderId, at, nurse)).rejects.toMatchObject(gone);
    await expect(service.end(made.orderId, at, nurse)).rejects.toMatchObject(gone);
    await expect(service.voidDose(made.orderId, dose.doseId, { ...at, reason: 'wrong child' }, nurse)).rejects.toMatchObject(gone);
  });

  it('keeps medicine, doses, notes and names out of logs and audit rows', async () => {
    const { service, audit } = setup();
    const made = await service.create(staffOrder, ctx('Nurse'));
    const dose = await service.give(made.orderId, { ...at, dueTime: '12:30', note: 'felt wheezy' }, ctx('Nurse'));
    await service.due({ schoolId: SCHOOL }, ctx('Nurse'));
    await service.voidDose(made.orderId, dose.doseId, { ...at, reason: 'wrong child' }, ctx('Nurse'));
    const written = JSON.stringify(audit.commit.mock.calls.map((c) => c[3])) + logged.join('');
    for (const text of FREE_TEXT) expect(written).not.toContain(text);
  });
});
