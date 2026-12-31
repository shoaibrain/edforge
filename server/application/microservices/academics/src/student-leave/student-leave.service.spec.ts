import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { StudentLeaveService, type StudentLeaveEntity } from './student-leave.service';
import type { DataScope } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const CHILD = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const LEAVE = '55555555-5555-4555-8555-555555555555';

const ctx = (role: string, userId = 'user-1'): RequestContext => ({ tenantId: TENANT, userId, role, jwtToken: 't', email: 'x@example.com' } as RequestContext);
const guardianScope: DataScope = { type: 'student', schoolId: SCHOOL, studentIds: [CHILD], role: 'Parent' };
const teacherScope: DataScope = {
  type: 'section', schoolId: SCHOOL, sectionIds: ['s1', 's2'], studentIds: [CHILD, OTHER], role: 'Teacher', staffId: 'staff-1',
  sections: [{ sectionId: 's1', studentIds: [CHILD] }, { sectionId: 's2', studentIds: [OTHER] }],
};
/** s1: staff-1 is teacher of record (CHILD's class teacher); s2: staff-1 only assists (OTHER). */
const sectionRows: Record<string, unknown> = {
  [`SECTION#${SCHOOL}#s1`]: { entityType: 'SECTION', sectionId: 's1', staff: [{ staffId: 'staff-1', classroomPosition: 'TeacherOfRecord' }] },
  [`SECTION#${SCHOOL}#s2`]: { entityType: 'SECTION', sectionId: 's2', staff: [{ staffId: 'staff-2', classroomPosition: 'TeacherOfRecord' }, { staffId: 'staff-1', classroomPosition: 'AssistantTeacher' }] },
};
const principalScope: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Principal' };

function leaveRow(over: Partial<StudentLeaveEntity> = {}): StudentLeaveEntity {
  return {
    tenantId: TENANT, entityKey: `STUDENT_LEAVE#${SCHOOL}#${CHILD}#${LEAVE}`, entityType: 'STUDENT_LEAVE',
    gsi1pk: `TENANT#${TENANT}#SCHOOL#${SCHOOL}`, gsi1sk: `STUDENT_LEAVE#2026-12-20#${LEAVE}`,
    leaveId: LEAVE, schoolId: SCHOOL, studentId: CHILD, fromDate: '2026-12-20', toDate: '2026-12-21',
    category: 'family', reason: 'Wedding', status: 'pending', requestedVia: 'guardian', requestedBy: 'parent-1',
    isActive: true, createdAt: '2026-12-16T00:00:00.000Z', createdBy: 'parent-1', updatedAt: '2026-12-16T00:00:00.000Z', updatedBy: 'parent-1', version: 1,
    ...over,
  };
}

function setup(scope: DataScope, opts: { existing?: StudentLeaveEntity[]; stored?: StudentLeaveEntity; queueItems?: StudentLeaveEntity[] } = {}) {
  const send = jest.fn().mockResolvedValue({ Items: opts.queueItems ?? [] });
  const dynamoDb = {
    getClient: jest.fn().mockResolvedValue({ send }),
    getTableName: jest.fn().mockReturnValue('academics'),
    getItem: jest.fn().mockImplementation(async (_c: unknown, _t: string, key: string) => {
      if (key.startsWith('STUDENT#')) return { studentId: CHILD, status: 'active' };
      if (key.startsWith('SECTION#')) return sectionRows[key];
      return opts.stored;
    }),
    query: jest.fn().mockResolvedValue({ items: opts.existing ?? [] }),
  };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    checkStudentInScope: jest.fn().mockImplementation(async (s: DataScope, id: string) => s.type === 'school' || (s.studentIds ?? []).includes(id)),
  };
  const identityClient = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
  const audit = { commit: jest.fn().mockResolvedValue('committed') };
  const childTeachers = { sectionsOn: jest.fn().mockResolvedValue([]) };
  const service = new StudentLeaveService(dynamoDb as never, dataScope as never, identityClient as never, audit as never, childTeachers as never);
  return { service, dynamoDb, audit, send, identityClient, childTeachers };
}

describe('StudentLeaveService (#1778)', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentLeave: 'on' } });
    jest.useFakeTimers({ now: new Date('2026-12-17T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.useRealTimers();
  });

  const ask = { fromDate: '2026-12-20', toDate: '2026-12-21', category: 'family' as const, reason: 'Wedding' };

  it('is 404 while the flag is off', async () => {
    delete process.env.CORE_FLAGS_JSON;
    const { service } = setup(guardianScope);
    await expect(service.create(SCHOOL, CHILD, ask, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'STUDENT_LEAVE_DISABLED' } });
  });

  it('lets a guardian ask for their own child, written with its audit row', async () => {
    const { service, audit } = setup(guardianScope);
    const out = await service.create(SCHOOL, CHILD, ask, ctx('Parent', 'parent-1'));
    expect(out).toMatchObject({ status: 'pending', requestedVia: 'guardian', requestedBy: 'parent-1', days: 2 });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(items[0].Put.Item.gsi1sk).toBe(`STUDENT_LEAVE#2026-12-20#${out.leaveId}`);
    expect(items[0].Put.Item.entityKey).toBe(`STUDENT_LEAVE#${SCHOOL}#${CHILD}#${out.leaveId}`);
    expect(events[0].action).toBe('STUDENT_LEAVE_REQUESTED');
    expect(items.slice(1).map((i: { Put: { Item: { entityKey: string }; ConditionExpression: string } }) => [i.Put.Item.entityKey, i.Put.ConditionExpression])).toEqual([
      [`STUDENT_LEAVE_DAY#${SCHOOL}#${CHILD}#2026-12-20`, 'attribute_not_exists(entityKey)'],
      [`STUDENT_LEAVE_DAY#${SCHOOL}#${CHILD}#2026-12-21`, 'attribute_not_exists(entityKey)'],
    ]);
    expect(out.reason).toBe('Wedding');
  });

  it('turns a day already claimed by a racing request into 409 LEAVE_OVERLAPS', async () => {
    const { service, audit } = setup(guardianScope);
    audit.commit.mockRejectedValueOnce(Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
    }));
    await expect(service.create(SCHOOL, CHILD, ask, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'LEAVE_OVERLAPS' } });
  });

  it('frees the claimed days on reject or cancel, and keeps them on approve', async () => {
    const rejecting = setup(principalScope, { stored: leaveRow() });
    await rejecting.service.update(SCHOOL, CHILD, LEAVE, { action: 'reject', version: 1 }, ctx('Principal'));
    const deletes = rejecting.audit.commit.mock.calls[0][2].slice(1);
    expect(deletes.map((d: { Delete: { Key: { entityKey: string } } }) => d.Delete.Key.entityKey)).toEqual([
      `STUDENT_LEAVE_DAY#${SCHOOL}#${CHILD}#2026-12-20`, `STUDENT_LEAVE_DAY#${SCHOOL}#${CHILD}#2026-12-21`,
    ]);
    expect(deletes[0].Delete.ConditionExpression).toBe('attribute_not_exists(entityKey) OR leaveId = :leaveId');
    const approving = setup(principalScope, { stored: leaveRow() });
    await approving.service.update(SCHOOL, CHILD, LEAVE, { action: 'approve', version: 1 }, ctx('Principal'));
    expect(approving.audit.commit.mock.calls[0][2]).toHaveLength(1);
  });

  it('answers 404 for a student who is not the guardian\'s', async () => {
    const { service, audit } = setup(guardianScope);
    await expect(service.create(SCHOOL, OTHER, ask, ctx('Parent'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.listForStudent(SCHOOL, OTHER, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_FOUND' } });
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('refuses overlapping, too long and out-of-range requests', async () => {
    const { service } = setup(guardianScope, { existing: [leaveRow({ status: 'approved' })] });
    await expect(service.create(SCHOOL, CHILD, { ...ask, fromDate: '2026-12-21', toDate: '2026-12-22' }, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'LEAVE_OVERLAPS' } });
    await expect(service.create(SCHOOL, CHILD, { ...ask, fromDate: '2027-01-01', toDate: '2027-02-15' }, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'LEAVE_TOO_LONG' } });
    await expect(service.create(SCHOOL, CHILD, { ...ask, fromDate: '2026-10-01', toDate: '2026-10-02' }, ctx('Parent'))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('ignores cancelled and rejected requests when checking overlap', async () => {
    const { service } = setup(guardianScope, { existing: [leaveRow({ status: 'cancelled' }), leaveRow({ status: 'rejected' })] });
    await expect(service.create(SCHOOL, CHILD, ask, ctx('Parent'))).resolves.toMatchObject({ status: 'pending' });
  });

  it('does not let a guardian approve', async () => {
    const { service } = setup(guardianScope, { stored: leaveRow() });
    await expect(service.update(SCHOOL, CHILD, LEAVE, { action: 'approve', version: 1 }, ctx('Parent'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('lets the child\'s class teacher approve, conditioned on status and version', async () => {
    const { service, audit } = setup(teacherScope, { stored: leaveRow() });
    const out = await service.update(SCHOOL, CHILD, LEAVE, { action: 'approve', note: 'Get well', version: 1 }, ctx('Teacher', 'teacher-1'));
    expect(out).toMatchObject({ status: 'approved', decidedBy: 'teacher-1', decisionNote: 'Get well', version: 2 });
    const update = audit.commit.mock.calls[0][2][0].Update;
    expect(update.ConditionExpression).toBe('#version = :v AND #status IN (:from0)');
    expect(update.ExpressionAttributeValues).toMatchObject({ ':from0': 'pending', ':to': 'approved', ':v': 1 });
  });

  it('does not let a co-teacher, a teacher without a staff id or other staff decide, and hides the reason from them', async () => {
    const co = setup(teacherScope, { stored: leaveRow({ studentId: OTHER, entityKey: `STUDENT_LEAVE#${SCHOOL}#${OTHER}#${LEAVE}` }), existing: [leaveRow({ studentId: OTHER })] });
    await expect(co.service.update(SCHOOL, OTHER, LEAVE, { action: 'approve', version: 1 }, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'LEAVE_DECISION_NOT_ALLOWED' } });
    expect((await co.service.listForStudent(SCHOOL, OTHER, ctx('Teacher'))).items[0].reason).toBeUndefined();
    const noStaff = setup({ ...teacherScope, staffId: undefined }, { stored: leaveRow() });
    await expect(noStaff.service.update(SCHOOL, CHILD, LEAVE, { action: 'approve', version: 1 }, ctx('Teacher'))).rejects.toBeInstanceOf(ForbiddenException);
    const nurse = setup({ type: 'school', schoolId: SCHOOL, role: 'Nurse' }, { existing: [leaveRow({ decisionNote: 'Seen by doctor' })] });
    const item = (await nurse.service.listForStudent(SCHOOL, CHILD, ctx('Nurse'))).items[0];
    expect(item.reason).toBeUndefined();
    expect(item.decisionNote).toBeUndefined();
  });

  it('shows the reason to the guardian and the deciders', async () => {
    expect((await setup(guardianScope, { existing: [leaveRow()] }).service.listForStudent(SCHOOL, CHILD, ctx('Parent'))).items[0].reason).toBe('Wedding');
    expect((await setup(principalScope, { existing: [leaveRow()] }).service.listForStudent(SCHOOL, CHILD, ctx('Principal'))).items[0].reason).toBe('Wedding');
    expect((await setup(teacherScope, { existing: [leaveRow()] }).service.listForStudent(SCHOOL, CHILD, ctx('Teacher'))).items[0].reason).toBe('Wedding');
  });

  it('refuses a decision on a request that is no longer pending', async () => {
    const { service } = setup(principalScope, { stored: leaveRow({ status: 'rejected' }) });
    await expect(service.update(SCHOOL, CHILD, LEAVE, { action: 'approve', version: 1 }, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'LEAVE_STATUS_CONFLICT' } });
  });

  it('turns a lost race into 409 LEAVE_CHANGED', async () => {
    const { service, audit } = setup(principalScope, { stored: leaveRow() });
    audit.commit.mockRejectedValueOnce(Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' }));
    await expect(service.update(SCHOOL, CHILD, LEAVE, { action: 'reject', version: 1 }, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'LEAVE_CHANGED' } });
  });

  it('lets a guardian cancel pending or upcoming leave, but not leave already taken', async () => {
    const pending = setup(guardianScope, { stored: leaveRow() });
    await expect(pending.service.update(SCHOOL, CHILD, LEAVE, { action: 'cancel', version: 1 }, ctx('Parent'))).resolves.toMatchObject({ status: 'cancelled' });
    expect(pending.audit.commit.mock.calls[0][2][0].Update.ConditionExpression).toBe('#version = :v AND #status IN (:from0, :from1)');

    const past = setup(guardianScope, { stored: leaveRow({ status: 'approved', fromDate: '2026-12-01', toDate: '2026-12-02' }) });
    await expect(past.service.update(SCHOOL, CHILD, LEAVE, { action: 'cancel', version: 1 }, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'LEAVE_ALREADY_TAKEN' } });
  });

  it('reads the queue as a date range on GSI1 and keeps only overlapping, visible requests', async () => {
    const rows = [
      leaveRow({ leaveId: 'a', fromDate: '2026-12-10', toDate: '2026-12-18' }),
      leaveRow({ leaveId: 'b', fromDate: '2026-12-01', toDate: '2026-12-05' }),
      leaveRow({ leaveId: 'c', studentId: OTHER, fromDate: '2026-12-18', toDate: '2026-12-18' }),
      leaveRow({ leaveId: 'd', fromDate: '2026-12-19', toDate: '2026-12-19', status: 'approved' }),
    ];
    const { service, send } = setup(teacherScope, { queueItems: rows });
    const out = await service.queue({ schoolId: SCHOOL, from: '2026-12-17', to: '2026-12-19', status: 'pending' }, ctx('Teacher'));
    expect(out.items.map((i) => i.leaveId)).toEqual(['a', 'c']);
    // The class teacher of CHILD sees that reason; OTHER is only in a classroom they assist.
    expect(out.items.map((i) => i.reason)).toEqual(['Wedding', undefined]);
    const input = send.mock.calls[0][0].params;
    expect(input.IndexName).toBe('GSI1');
    expect(input.KeyConditionExpression).toBe('gsi1pk = :pk AND gsi1sk BETWEEN :lo AND :hi');
    expect(input.ExpressionAttributeValues).toMatchObject({ ':lo': 'STUDENT_LEAVE#2026-11-17', ':hi': 'STUDENT_LEAVE#2026-12-19~' });
  });

  it('keeps guardians out of the school queue', async () => {
    const { service } = setup(guardianScope);
    await expect(service.queue({ schoolId: SCHOOL }, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'LEAVE_QUEUE_STAFF_ONLY' } });
  });

  it('shows a whole-school reader the queue but not the right to decide', async () => {
    const accountant: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Accountant' };
    const { service } = setup(accountant, { stored: leaveRow(), queueItems: [leaveRow()] });
    const queue = await service.queue({ schoolId: SCHOOL, from: '2026-12-20', to: '2026-12-20' }, ctx('Accountant'));
    expect(queue.items).toMatchObject([{ leaveId: LEAVE }]);
    expect(queue.items[0].reason).toBeUndefined();
    await expect(service.update(SCHOOL, CHILD, LEAVE, { action: 'approve', version: 1 }, ctx('Accountant'))).rejects.toMatchObject({ response: { code: 'LEAVE_DECISION_NOT_ALLOWED' } });
    await expect(service.create(SCHOOL, CHILD, ask, ctx('Accountant'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('maps a stale version in the request to the conflict as well', async () => {
    const { service } = setup(principalScope, { stored: leaveRow({ status: 'cancelled' }) });
    await expect(service.update(SCHOOL, CHILD, LEAVE, { action: 'cancel', version: 1 }, ctx('Principal'))).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('homeroom teacher name on the guardian leave list', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentLeave: 'on', acadFamilyHomeroomName: 'on' } }); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  const room = (teacher: string, extra: Record<string, unknown> = {}) => ({
    academicYearId: 'y1', primaryTeacherId: teacher, primaryTeacherName: `Name ${teacher}`, ...extra,
  });

  function family(rooms: unknown[], guardians: unknown[] = [{ userId: 'parent-1' }], scope: DataScope = guardianScope) {
    const s = setup(scope);
    const getItem = s.dynamoDb.getItem.getMockImplementation()!;
    s.dynamoDb.getItem.mockImplementation(async (c: unknown, t: string, key: string) =>
      key.startsWith('STUDENT#') ? { studentId: CHILD, guardians } : getItem(c, t, key));
    Object.assign(s.identityClient, {
      getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'y1', status: 'active' }]),
      getStaffNames: jest.fn().mockResolvedValue(new Map([['t-9', { name: 'Looked Up' }]])),
    });
    s.childTeachers.sectionsOn.mockResolvedValue(rooms);
    const list = () => s.service.listForStudent(SCHOOL, CHILD, ctx(scope === guardianScope ? 'Parent' : 'Principal', 'parent-1'));
    return { ...s, list };
  }

  it('names the register classroom teacher, and nothing else about them', async () => {
    const out = await family([room('t-math'), room('t-home', { keepsDailyRegister: true })]).list();
    expect(out).toEqual({ items: [], homeroomTeacherName: 'Name t-home' });
  });

  it('names the one teacher of every classroom when none keeps the register', async () => {
    expect((await family([room('t-1'), room('t-1')]).list()).homeroomTeacherName).toBe('Name t-1');
  });

  it('asks identity for the name when the classroom does not hold it', async () => {
    const out = await family([{ academicYearId: 'y1', staff: [{ staffId: 't-9', classroomPosition: 'TeacherOfRecord' }] }]).list();
    expect(out.homeroomTeacherName).toBe('Looked Up');
  });

  it.each([
    ['several teachers and no register classroom', [room('t-1'), room('t-2')]],
    ['only last year or closed classrooms', [room('t-1', { academicYearId: 'y0' }), room('t-1', { status: 'closed' })]],
    ['no classroom', []],
  ])('leaves the name out with %s', async (_name, rooms) => {
    expect(await family(rooms).list()).not.toHaveProperty('homeroomTeacherName');
  });

  it.each([
    ['marked contact-restricted', [{ userId: 'parent-1', contactRestricted: true }]],
    ['not listed as a guardian of the child', [{ userId: 'someone-else' }]],
  ])('gives nothing to a guardian %s', async (_name, guardians) => {
    const s = family([room('t-1')], guardians);
    expect(await s.list()).not.toHaveProperty('homeroomTeacherName');
    expect(s.childTeachers.sectionsOn).not.toHaveBeenCalled();
  });

  it('is for guardians only, and only with the school switch on', async () => {
    expect(await family([room('t-1')], undefined, principalScope).list()).not.toHaveProperty('homeroomTeacherName');
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentLeave: 'on' } });
    const off = family([room('t-1')]);
    expect(await off.list()).not.toHaveProperty('homeroomTeacherName');
    expect(off.childTeachers.sectionsOn).not.toHaveBeenCalled();
  });

  it('is a 404 for a child who is not theirs', async () => {
    const s = family([room('t-1')]);
    await expect(s.service.listForStudent(SCHOOL, OTHER, ctx('Parent', 'parent-1'))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('still lists the leave when a read fails', async () => {
    const s = family([]);
    s.childTeachers.sectionsOn.mockRejectedValue(new Error('down'));
    expect(await s.list()).toEqual({ items: [] });
  });
});

describe('the queue names its students (#2696)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  async function queue(flags: Record<string, string>) {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentLeave: 'on', ...flags } });
    const built = setup(principalScope, { queueItems: [leaveRow()] });
    Object.assign(built.identityClient, { getAcademicYears: jest.fn().mockResolvedValue([]) });
    const batchGetItems = jest.fn().mockResolvedValue([{ studentId: CHILD, firstName: 'Asha', lastName: 'Rai', currentGradeLevel: '6' }]);
    Object.assign(built.dynamoDb, { batchGetItems });
    const out = await built.service.queue({ schoolId: SCHOOL, from: '2026-12-01', to: '2026-12-31' }, ctx('Principal'));
    return { item: out.items[0], batchGetItems };
  }

  it('adds name and grade while the switch is on', async () => {
    expect((await queue({ acadLeaveSheetReads: 'on' })).item).toMatchObject({ studentName: 'Asha Rai', gradeLevel: '6' });
  });

  it('reads no student while it is off', async () => {
    const { item, batchGetItems } = await queue({});
    expect(item).not.toHaveProperty('studentName');
    expect(batchGetItems).not.toHaveBeenCalled();
  });
});

describe('a guardian marked contact-restricted', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentLeave: 'on' } });
    jest.useFakeTimers({ now: new Date('2026-12-17T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.useRealTimers();
  });

  function restricted(stored?: StudentLeaveEntity) {
    const s = setup(guardianScope, { stored });
    const getItem = s.dynamoDb.getItem.getMockImplementation()!;
    s.dynamoDb.getItem.mockImplementation(async (c: unknown, t: string, key: string) =>
      key.startsWith('STUDENT#') ? { studentId: CHILD, status: 'active', guardians: [{ userId: 'parent-1', contactRestricted: true }] } : getItem(c, t, key));
    return s;
  }

  it('cannot ask for leave', async () => {
    const { service, audit } = restricted();
    await expect(service.create(SCHOOL, CHILD, { fromDate: '2026-12-20', toDate: '2026-12-21', category: 'family', reason: 'Wedding' }, ctx('Parent', 'parent-1')))
      .rejects.toMatchObject({ response: { code: 'LEAVE_REQUEST_NOT_ALLOWED' } });
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('cannot cancel a request', async () => {
    const { service, audit } = restricted(leaveRow());
    await expect(service.update(SCHOOL, CHILD, LEAVE, { action: 'cancel', version: 1 }, ctx('Parent', 'parent-1')))
      .rejects.toMatchObject({ response: { code: 'LEAVE_CANCEL_NOT_ALLOWED' } });
    expect(audit.commit).not.toHaveBeenCalled();
  });
});
