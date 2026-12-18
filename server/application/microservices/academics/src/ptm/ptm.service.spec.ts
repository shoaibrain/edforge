import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PtmService, type PtmEntity, type PtmSlotEntity } from './ptm.service';
import type { DataScope } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const CHILD = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const PTM = '55555555-5555-4555-8555-555555555555';
const SECTION = '66666666-6666-4666-8666-666666666666';
const STAFF = '77777777-7777-4777-8777-777777777777';

const ctx = (role: string, userId = 'user-1'): RequestContext => ({ tenantId: TENANT, userId, role, jwtToken: 't', email: 'x@example.com' } as RequestContext);
const guardianScope: DataScope = { type: 'student', schoolId: SCHOOL, studentIds: [CHILD], role: 'Parent' };
const studentScope: DataScope = { type: 'student', schoolId: SCHOOL, studentIds: [CHILD], role: 'Student' };
const principalScope: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Principal' };
const teacherScope: DataScope = { type: 'section', schoolId: SCHOOL, sectionIds: [SECTION], studentIds: [CHILD], role: 'Teacher' };

function event(over: Partial<PtmEntity> = {}): PtmEntity {
  return {
    tenantId: TENANT, entityKey: `PTM#${SCHOOL}#${PTM}`, entityType: 'PTM',
    gsi1pk: `TENANT#${TENANT}#SCHOOL#${SCHOOL}`, gsi1sk: `PTM#2026-12-20#${PTM}`,
    ptmId: PTM, schoolId: SCHOOL, title: 'Term 2 meeting', date: '2026-12-20', status: 'open', isActive: true,
    createdAt: '2026-12-16T00:00:00.000Z', createdBy: 'principal-1', updatedAt: '2026-12-16T00:00:00.000Z', updatedBy: 'principal-1', version: 1,
    ...over,
  };
}

function slot(over: Partial<PtmSlotEntity> = {}): PtmSlotEntity {
  return {
    tenantId: TENANT, entityKey: `PTM_SLOT#${SCHOOL}#${PTM}#teacher-1#10:00`, entityType: 'PTM_SLOT',
    ptmId: PTM, schoolId: SCHOOL, teacherUserId: 'teacher-1', startTime: '10:00', endTime: '10:10',
    createdAt: '2026-12-16T00:00:00.000Z', createdBy: 'teacher-1', updatedAt: '2026-12-16T00:00:00.000Z', updatedBy: 'teacher-1', version: 1,
    ...over,
  };
}

function setup(scope: DataScope, opts: { ptm?: PtmEntity; slot?: PtmSlotEntity; slots?: PtmSlotEntity[]; listed?: PtmEntity[]; grade?: string; staffId?: string; sectionStaff?: string[]; linkFails?: boolean } = {}) {
  const send = jest.fn().mockResolvedValue({ Items: opts.listed ?? [] });
  const dynamoDb = {
    getClient: jest.fn().mockResolvedValue({ send }),
    getTableName: jest.fn().mockReturnValue('academics'),
    getItem: jest.fn().mockImplementation(async (_c: unknown, _t: string, key: string) => {
      if (key.startsWith('STUDENT#')) return { studentId: CHILD, status: 'active', currentGradeLevel: opts.grade ?? '5' };
      if (key.startsWith('PTM_SLOT#')) return opts.slot && opts.slot.entityKey === key ? opts.slot : undefined;
      if (key.startsWith('PTM#')) return opts.ptm;
      if (key.startsWith('SECTION#') && opts.sectionStaff) {
        return { sectionId: SECTION, isActive: true, staff: opts.sectionStaff.map((staffId) => ({ staffId, classroomPosition: 'TeacherOfRecord' })) };
      }
      return undefined;
    }),
    query: jest.fn().mockResolvedValue({ items: opts.slots ?? [] }),
    queryGSI: jest.fn().mockResolvedValue({ items: opts.sectionStaff ? [{ tenantId: TENANT, schoolId: SCHOOL, sectionId: SECTION, isActive: true, beginDate: '2026-04-15' }] : [] }),
  };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    checkStudentInScope: jest.fn().mockImplementation(async (s: DataScope, id: string) => s.type === 'school' || (s.studentIds ?? []).includes(id)),
  };
  const identityClient = {
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    getOwnStaffId: jest.fn().mockResolvedValue(opts.staffId ? { staffId: opts.staffId, failed: false } : { failed: !!opts.linkFails }),
    getStaffIfExists: jest.fn().mockImplementation(async (id: string) => (id === STAFF ? { staffId: STAFF, primarySchoolId: SCHOOL } : null)),
  };
  const audit = { commit: jest.fn().mockResolvedValue('committed') };
  const service = new PtmService(dynamoDb as never, dataScope as never, identityClient as never, audit as never);
  return { service, dynamoDb, audit, send };
}

describe('PtmService (#1779)', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadPtm: 'on' } });
    jest.useFakeTimers({ now: new Date('2026-12-17T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.useRealTimers();
  });

  const day = { title: 'Term 2 meeting', date: '2026-12-20', open: true };

  it('is 404 while the flag is off', async () => {
    delete process.env.CORE_FLAGS_JSON;
    await expect(setup(principalScope).service.create(SCHOOL, day, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'PTM_DISABLED' } });
  });

  it('lets a principal set a meeting day, keyed by date under the school, audited', async () => {
    const { service, audit } = setup(principalScope);
    const out = await service.create(SCHOOL, day, ctx('Principal'));
    expect(out.status).toBe('open');
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put.Item.entityKey).toBe(`PTM#${SCHOOL}#${out.ptmId}`);
    expect(items[0].Put.Item.gsi1sk).toBe(`PTM#2026-12-20#${out.ptmId}`);
    expect(events[0].action).toBe('PTM_CREATED');
    await expect(setup(teacherScope).service.create(SCHOOL, day, ctx('Teacher'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('opens a teacher\'s own back-to-back slots in one transaction, and refuses someone else\'s', async () => {
    const { service, audit } = setup(teacherScope, { ptm: event() });
    const out = await service.createSlots(SCHOOL, PTM, { from: '10:00', to: '10:35', slotMinutes: 10 }, ctx('Teacher', 'teacher-1'));
    expect(out.items.map((s) => s.slotId)).toEqual(['teacher-1~1000', 'teacher-1~1010', 'teacher-1~1020']);
    const [, , items] = audit.commit.mock.calls[0];
    expect(items).toHaveLength(3);
    expect(items[0].Put).toMatchObject({ ConditionExpression: 'attribute_not_exists(entityKey)', Item: { entityKey: `PTM_SLOT#${SCHOOL}#${PTM}#teacher-1#10:00` } });
    await expect(service.createSlots(SCHOOL, PTM, { teacherUserId: 'teacher-2', from: '10:00', to: '11:00', slotMinutes: 10 }, ctx('Teacher', 'teacher-1')))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses more than 48 slots in one call', async () => {
    const { service } = setup(principalScope, { ptm: event() });
    await expect(service.createSlots(SCHOOL, PTM, { teacherUserId: 'teacher-1', from: '07:00', to: '17:00', slotMinutes: 10 }, ctx('Principal')))
      .rejects.toMatchObject({ response: { code: 'PTM_TOO_MANY_SLOTS' } });
  });

  it('books a slot for the guardian\'s own child with the slot update and the per-teacher lock in one transaction', async () => {
    const { service, audit } = setup(guardianScope, { ptm: event(), slot: slot() });
    const out = await service.book(SCHOOL, PTM, 'teacher-1~1000', { studentId: CHILD }, ctx('Parent', 'parent-1'));
    expect(out).toMatchObject({ booked: true, bookedStudentId: CHILD });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Update.ConditionExpression).toBe('attribute_exists(entityKey) AND attribute_not_exists(bookedStudentId)');
    expect(items[1].Put).toMatchObject({ ConditionExpression: 'attribute_not_exists(entityKey)', Item: { entityKey: `PTM_BOOKING#${SCHOOL}#${PTM}#teacher-1#${CHILD}` } });
    expect(events[0].action).toBe('PTM_SLOT_BOOKED');
  });

  it('answers 404 for another family\'s child and for a malformed slot id', async () => {
    const { service } = setup(guardianScope, { ptm: event(), slot: slot() });
    await expect(service.book(SCHOOL, PTM, 'teacher-1~1000', { studentId: OTHER }, ctx('Parent'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.book(SCHOOL, PTM, 'teacher-1#x~1000', { studentId: CHILD }, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'PTM_SLOT_NOT_FOUND' } });
    await expect(service.book(SCHOOL, PTM, 'teacher-1~2460', { studentId: CHILD }, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'PTM_SLOT_NOT_FOUND' } });
  });

  it('lets neither a student nor a teacher book', async () => {
    await expect(setup(studentScope, { ptm: event(), slot: slot() }).service.book(SCHOOL, PTM, 'teacher-1~1000', { studentId: CHILD }, ctx('Student'))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(setup(teacherScope, { ptm: event(), slot: slot() }).service.book(SCHOOL, PTM, 'teacher-1~1000', { studentId: CHILD }, ctx('Teacher'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses booking a taken slot, a closed day, a past day, and a second slot with the same teacher', async () => {
    await expect(setup(guardianScope, { ptm: event(), slot: slot({ bookedStudentId: OTHER }) }).service.book(SCHOOL, PTM, 'teacher-1~1000', { studentId: CHILD }, ctx('Parent')))
      .rejects.toMatchObject({ response: { code: 'PTM_SLOT_TAKEN' } });
    await expect(setup(guardianScope, { ptm: event({ status: 'closed' }), slot: slot() }).service.book(SCHOOL, PTM, 'teacher-1~1000', { studentId: CHILD }, ctx('Parent')))
      .rejects.toMatchObject({ response: { code: 'PTM_STATUS_CONFLICT' } });
    await expect(setup(guardianScope, { ptm: event({ date: '2026-12-10' }), slot: slot() }).service.book(SCHOOL, PTM, 'teacher-1~1000', { studentId: CHILD }, ctx('Parent')))
      .rejects.toMatchObject({ response: { code: 'PTM_PAST' } });
    const twice = setup(guardianScope, { ptm: event(), slot: slot() });
    twice.audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }] }));
    await expect(twice.service.book(SCHOOL, PTM, 'teacher-1~1000', { studentId: CHILD }, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'PTM_ALREADY_BOOKED' } });
  });

  it('hides a meeting for other grades from a guardian', async () => {
    const { service } = setup(guardianScope, { ptm: event({ gradeLevels: ['9'] }), grade: '5' });
    await expect(service.get(SCHOOL, PTM, ctx('Parent'))).rejects.toBeInstanceOf(NotFoundException);
    const listed = [event({ ptmId: 'p-all' }), event({ ptmId: 'p-grade9', gradeLevels: ['9'] }), event({ ptmId: 'p-draft', status: 'draft' })];
    expect((await setup(guardianScope, { listed, grade: '5' }).service.list({ schoolId: SCHOOL }, ctx('Parent'))).items.map((p) => p.ptmId)).toEqual(['p-all']);
  });

  it('cancels only the guardian\'s own booking, clearing the slot and the lock together', async () => {
    const { service, audit } = setup(guardianScope, { ptm: event(), slot: slot({ bookedStudentId: CHILD, bookedBy: 'parent-1', minutes: 'x' }) });
    const out = await service.cancel(SCHOOL, PTM, 'teacher-1~1000', ctx('Parent', 'parent-1'));
    expect(out.booked).toBe(false);
    const [, , items] = audit.commit.mock.calls[0];
    expect(items[0].Update.ConditionExpression).toBe('bookedStudentId = :s');
    expect(items[0].Update.ExpressionAttributeValues[':s']).toBe(CHILD);
    expect(items[1].Delete.Key.entityKey).toBe(`PTM_BOOKING#${SCHOOL}#${PTM}#teacher-1#${CHILD}`);
    await expect(setup(guardianScope, { ptm: event(), slot: slot({ bookedStudentId: OTHER }) }).service.cancel(SCHOOL, PTM, 'teacher-1~1000', ctx('Parent')))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  it('shows guardians only whether other slots are taken, and never the minutes', async () => {
    const slots = [slot({ bookedStudentId: OTHER, bookedAt: 'x' }), slot({ startTime: '10:10', entityKey: 'k2', bookedStudentId: CHILD, minutes: 'Doing well', outcome: 'attended' })];
    const out = await setup(guardianScope, { ptm: event(), slots }).service.listSlots(SCHOOL, PTM, undefined, ctx('Parent'));
    expect(out.items[0]).toEqual(expect.objectContaining({ booked: true }));
    expect(out.items[0]).not.toHaveProperty('bookedStudentId');
    expect(out.items[1]).toMatchObject({ bookedStudentId: CHILD });
    expect(out.items[1]).not.toHaveProperty('minutes');
    expect(out.items[1]).not.toHaveProperty('outcome');
    const teacher = await setup(teacherScope, { ptm: event(), slots }).service.listSlots(SCHOOL, PTM, undefined, ctx('Teacher', 'teacher-1'));
    expect(teacher.items[1]).toMatchObject({ minutes: 'Doing well', outcome: 'attended' });
  });

  it('lets the slot\'s teacher record minutes, but not another teacher or a guardian', async () => {
    const booked = slot({ bookedStudentId: CHILD });
    const { service, audit } = setup(teacherScope, { ptm: event(), slot: booked });
    const out = await service.updateSlot(SCHOOL, PTM, 'teacher-1~1000', { outcome: 'attended', minutes: 'Reading improved', version: 1 }, ctx('Teacher', 'teacher-1'));
    expect(out).toMatchObject({ outcome: 'attended', minutes: 'Reading improved', version: 2 });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put.ConditionExpression).toBe('attribute_exists(entityKey) AND #version = :v');
    expect(JSON.stringify(events[0])).not.toContain('Reading improved');
    await expect(setup(teacherScope, { ptm: event(), slot: booked }).service.updateSlot(SCHOOL, PTM, 'teacher-1~1000', { minutes: 'x', version: 1 }, ctx('Teacher', 'teacher-2')))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(setup(guardianScope, { ptm: event(), slot: booked }).service.updateSlot(SCHOOL, PTM, 'teacher-1~1000', { minutes: 'x', version: 1 }, ctx('Parent')))
      .rejects.toBeInstanceOf(NotFoundException);
    await expect(setup(teacherScope, { ptm: event(), slot: slot() }).service.updateSlot(SCHOOL, PTM, 'teacher-1~1000', { minutes: 'x', version: 1 }, ctx('Teacher', 'teacher-1')))
      .rejects.toBeInstanceOf(ConflictException);
  });

  describe('own teachers only (acadPtmOwnTeachers)', () => {
    const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadPtm: 'on', acadPtmOwnTeachers: 'on' } }); };

    it('stores the teacher\'s staff record on each slot it opens, without showing it', async () => {
      const { service, audit } = setup(teacherScope, { ptm: event(), staffId: 'staff-1' });
      const out = await service.createSlots(SCHOOL, PTM, { from: '10:00', to: '10:20', slotMinutes: 10 }, ctx('Teacher', 'teacher-1'));
      const [, , items] = audit.commit.mock.calls[0];
      expect(items.map((i: { Put: { Item: PtmSlotEntity } }) => i.Put.Item.teacherStaffId)).toEqual(['staff-1', 'staff-1']);
      expect(out.items[0]).not.toHaveProperty('teacherStaffId');
    });

    it('refuses a family booking with a teacher who does not teach the child', async () => {
      on();
      const { service, audit } = setup(guardianScope, { ptm: event(), slot: slot({ teacherStaffId: 'staff-9' }), sectionStaff: ['staff-1'] });
      await expect(service.book(SCHOOL, PTM, 'teacher-1~1000', { studentId: CHILD }, ctx('Parent', 'parent-1')))
        .rejects.toMatchObject({ response: { code: 'PTM_NOT_CHILDS_TEACHER' } });
      expect(audit.commit).not.toHaveBeenCalled();
    });

    it('books with the child\'s own classroom teacher', async () => {
      on();
      const { service, audit } = setup(guardianScope, { ptm: event(), slot: slot({ teacherStaffId: 'staff-1' }), sectionStaff: ['staff-1'] });
      await expect(service.book(SCHOOL, PTM, 'teacher-1~1000', { studentId: CHILD }, ctx('Parent', 'parent-1'))).resolves.toMatchObject({ booked: true });
      expect(audit.commit).toHaveBeenCalledTimes(1);
    });

    it('refuses families a slot with no teacher link, leaves the office unrestricted, and does nothing while the flag is off', async () => {
      on();
      const office = setup(principalScope, { ptm: event(), slot: slot({ teacherStaffId: 'staff-9' }), sectionStaff: ['staff-1'] });
      await expect(office.service.book(SCHOOL, PTM, 'teacher-1~1000', { studentId: CHILD }, ctx('Principal'))).resolves.toMatchObject({ booked: true });
      const unlinked = setup(guardianScope, { ptm: event(), slot: slot(), sectionStaff: ['staff-1'] });
      await expect(unlinked.service.book(SCHOOL, PTM, 'teacher-1~1000', { studentId: CHILD }, ctx('Parent', 'parent-1')))
        .rejects.toMatchObject({ response: { code: 'PTM_NOT_CHILDS_TEACHER' } });
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadPtm: 'on' } });
      const off = setup(guardianScope, { ptm: event(), slot: slot({ teacherStaffId: 'staff-9' }), sectionStaff: ['staff-1'] });
      await expect(off.service.book(SCHOOL, PTM, 'teacher-1~1000', { studentId: CHILD }, ctx('Parent', 'parent-1'))).resolves.toMatchObject({ booked: true });
    });

    it('lists families only the slots of their children\'s teachers', async () => {
      on();
      const mine = slot({ teacherStaffId: 'staff-1' });
      const other = slot({ entityKey: `PTM_SLOT#${SCHOOL}#${PTM}#teacher-2#10:00`, teacherUserId: 'teacher-2', teacherStaffId: 'staff-9' });
      const unlinked = slot({ entityKey: `PTM_SLOT#${SCHOOL}#${PTM}#teacher-3#10:00`, teacherUserId: 'teacher-3' });
      const family = setup(guardianScope, { ptm: event(), slots: [mine, other, unlinked], sectionStaff: ['staff-1'] });
      const out = await family.service.listSlots(SCHOOL, PTM, undefined, ctx('Parent', 'parent-1'));
      expect(out.items.map((s) => s.teacherUserId)).toEqual(['teacher-1']);
      const office = setup(principalScope, { ptm: event(), slots: [mine, other, unlinked], sectionStaff: ['staff-1'] });
      expect((await office.service.listSlots(SCHOOL, PTM, undefined, ctx('Principal'))).items).toHaveLength(3);
    });

    it('has a manager name the staff record of a teacher whose login it cannot read, checked against the school', async () => {
      on();
      const { service, audit } = setup(principalScope, { ptm: event() });
      const slots = { teacherUserId: 'teacher-2', from: '10:00', to: '10:20', slotMinutes: 10 };
      await expect(service.createSlots(SCHOOL, PTM, slots, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'PTM_TEACHER_STAFF_REQUIRED' } });
      await expect(service.createSlots(SCHOOL, PTM, { ...slots, teacherStaffId: OTHER }, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'PTM_TEACHER_STAFF_INVALID' } });
      await service.createSlots(SCHOOL, PTM, { ...slots, teacherStaffId: STAFF }, ctx('Principal'));
      const [, , items] = audit.commit.mock.calls[0];
      expect(items[0].Put.Item.teacherStaffId).toBe(STAFF);
    });

    it('refuses a named staff record that differs from the teacher\'s own link, or named by a teacher', async () => {
      on();
      const linked = setup(principalScope, { ptm: event(), staffId: 'staff-1' });
      await expect(linked.service.createSlots(SCHOOL, PTM, { teacherUserId: 'teacher-2', teacherStaffId: STAFF, from: '10:00', to: '10:20', slotMinutes: 10 }, ctx('TenantAdmin')))
        .rejects.toMatchObject({ response: { code: 'PTM_TEACHER_STAFF_MISMATCH' } });
      const teacher = setup(teacherScope, { ptm: event() });
      await expect(teacher.service.createSlots(SCHOOL, PTM, { teacherStaffId: STAFF, from: '10:00', to: '10:20', slotMinutes: 10 }, ctx('Teacher', 'teacher-1')))
        .rejects.toMatchObject({ response: { code: 'PTM_SLOTS_NOT_ALLOWED' } });
    });

    it('answers 503 when a teacher\'s own staff link could not be read, rather than saving the slots unlinked', async () => {
      const { service, audit } = setup(teacherScope, { ptm: event(), linkFails: true });
      await expect(service.createSlots(SCHOOL, PTM, { from: '10:00', to: '10:20', slotMinutes: 10 }, ctx('Teacher', 'teacher-1')))
        .rejects.toMatchObject({ response: { code: 'PTM_STAFF_LINK_UNAVAILABLE' } });
      expect(audit.commit).not.toHaveBeenCalled();
    });
  });
});
