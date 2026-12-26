import { ForbiddenException } from '@nestjs/common';
import { SectionAddClassService, renameLetter } from './section-add-class.service';
import { SectionRulesService } from './section-rules.service';

const SCHOOL = 'school-1';
const YEAR = 'year-1';
const BODY = {
  requestId: 'req-1', schoolId: SCHOOL, academicYearId: YEAR, gradeLevel: '7',
  sectionLetter: 'C', copyFromSectionLetter: 'B', classTeacherId: 't-new', maxEnrollment: 20,
};
const ADMIN = { tenantId: 'ten', userId: 'u', jwtToken: 'j', role: 'TenantAdmin' } as never;
const OFFICE = { tenantId: 'ten', userId: 'u2', jwtToken: 'j', role: 'Staff' } as never;

const room = (courseId: string, courseName: string, sectionNumber: string, teacher: string, extra = {}) => ({
  sectionId: `${courseId}-${sectionNumber}`, courseId, courseName, sectionNumber, gradeLevel: '7',
  primaryTeacherId: teacher, academicYearId: YEAR, isActive: true, ...extra,
});

function setup(rows: unknown[] = [
  room('c-math', 'Math', '7B', 't-math'),
  room('c-home', 'Homeroom', '7B', 't-old', { keepsDailyRegister: true }),
  room('c-art', 'Art', '7B', 't-gone'),
]) {
  const items = new Map<string, any>();
  for (const id of ['c-math', 'c-home', 'c-art']) {
    items.set(`COURSE#${SCHOOL}#${id}`, { courseId: id, courseName: id, courseCode: id, isActive: true, gradeLevels: ['7'] });
  }
  const db = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'table',
    getItem: jest.fn(async (_c, _t, key: string) => items.get(key) ?? null),
    transactWrite: jest.fn(async (_c, writes: any[]) => {
      const refused = writes.some(({ Put }) => {
        const held = items.get(Put.Item.entityKey);
        if (Put.ConditionExpression === 'attribute_not_exists(entityKey)') return !!held;
        if (Put.ConditionExpression === 'requestId = :seen') return held?.requestId !== Put.ExpressionAttributeValues[':seen'];
        return false;
      });
      if (refused) throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
      for (const { Put } of writes) items.set(Put.Item.entityKey, Put.Item);
    }),
  };
  const identity = { getTenantTimezone: jest.fn().mockResolvedValue(null),
    getUserRole: jest.fn().mockResolvedValue({ role: 'Staff' }),
    validateSchoolExists: jest.fn().mockResolvedValue(true),
    getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR, status: 'active' }]),
    getStaffIfExists: jest.fn(async (id: string) => ({
      firstName: id, lastSurname: 'X', employmentStatus: id === 't-gone' ? 'terminated' : 'active',
    })),
    getLocation: jest.fn().mockResolvedValue({ roomNumber: '12' }),
  };
  const rules = new SectionRulesService(db as never, identity as never, {} as never);
  jest.spyOn(rules, 'yearSections').mockResolvedValue(rows as never);
  const events = { publishSectionCreated: jest.fn().mockResolvedValue(undefined) };
  const service = new SectionAddClassService(db as never, identity as never, rules, events as never);
  const written = () => (db.transactWrite.mock.calls[0]?.[1] ?? []).map((w: any) => w.Put.Item).slice(1);
  return { service, db, identity, rules, items, written, events };
}

describe('SectionAddClassService', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAddClass: 'on' } }); });
  afterAll(() => { delete process.env.CORE_FLAGS_JSON; });

  it('writes every subject in one transaction with the right teachers', async () => {
    const { service, db, written, events } = setup();
    const result = await service.addClass(BODY, ADMIN);

    expect(db.transactWrite).toHaveBeenCalledTimes(1);
    const bySubject = new Map(written().map((s: any) => [s.courseId, s]));
    expect(bySubject.size).toBe(3);
    expect(bySubject.get('c-math')).toMatchObject({ sectionNumber: '7C', primaryTeacherId: 't-math', maxEnrollment: 20 });
    expect(bySubject.get('c-home')).toMatchObject({ primaryTeacherId: 't-new', keepsDailyRegister: true });
    expect((bySubject.get('c-art') as any).primaryTeacherId).toBeUndefined();
    expect(result.registerSectionId).toBe((bySubject.get('c-home') as any).sectionId);
    expect(result.replayed).toBe(false);
    expect(events.publishSectionCreated).toHaveBeenCalledTimes(3);
  });

  it('leaves the register classroom without a teacher when none is chosen', async () => {
    const { service, written } = setup();
    const result = await service.addClass({ ...BODY, classTeacherId: undefined }, ADMIN);
    const register = written().find((s: any) => s.sectionId === result.registerSectionId);
    expect(register).toMatchObject({ courseId: 'c-home', keepsDailyRegister: true });
    expect(register.primaryTeacherId).toBeUndefined();
  });

  it('gives the class teacher a register classroom when the copied class has none', async () => {
    const rows = [room('c-math', 'Math', '7B', 't-math'), room('c-art', 'Art', '7B', 't-art')];
    const { service, written } = setup(rows);
    const result = await service.addClass(BODY, ADMIN);
    expect(written().find((s: any) => s.sectionId === result.registerSectionId))
      .toMatchObject({ courseId: 'c-art', primaryTeacherId: 't-new', keepsDailyRegister: true });

    const other = setup(rows);
    const none = await other.service.addClass({ ...BODY, classTeacherId: undefined }, ADMIN);
    expect(none.registerSectionId).toBeNull();
  });

  it('answers a repeated request with the first result and writes nothing more', async () => {
    const { service, db } = setup();
    const first = await service.addClass(BODY, ADMIN);
    const again = await service.addClass(BODY, ADMIN);
    expect(again).toEqual({ ...first, replayed: true });
    expect(db.transactWrite).toHaveBeenCalledTimes(1);
    await expect(service.addClass({ ...BODY, maxEnrollment: 30 }, ADMIN))
      .rejects.toMatchObject({ response: { code: 'REQUEST_ID_REUSED' } });
  });

  it('gives the same answer to the same request sent twice at once', async () => {
    const { service, db, events } = setup();
    const [one, two] = await Promise.all([service.addClass(BODY, ADMIN), service.addClass(BODY, ADMIN)]);
    expect(db.transactWrite).toHaveBeenCalledTimes(2);
    expect([one.replayed, two.replayed].sort()).toEqual([false, true]);
    expect(two.sections).toEqual(one.sections);
    expect(events.publishSectionCreated).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['nothing held the letter', undefined],
    ['an item is left from a removed class', { requestId: 'old', bodyHash: 'old', result: {} }],
  ])('adds the class once when two people add it at once and %s', async (_name, left) => {
    const { service, items, events } = setup();
    if (left) items.set(`CLASS#${SCHOOL}#${YEAR}#7#C`, left);
    const results = await Promise.allSettled([
      service.addClass(BODY, ADMIN), service.addClass({ ...BODY, requestId: 'req-2' }, ADMIN),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { response: { code: 'CLASS_EXISTS' } } });
    expect(events.publishSectionCreated).toHaveBeenCalledTimes(3);
  });

  it('reads the class item consistently', async () => {
    const { service, db } = setup();
    await service.addClass(BODY, ADMIN);
    const reads = db.getItem.mock.calls.filter(([, , key]) => String(key).startsWith('CLASS#'));
    expect(reads.length).toBeGreaterThan(0);
    for (const call of reads) expect((call as unknown[])[3]).toBe(true);
  });

  it('does not copy a closed classroom', async () => {
    const { service, written } = setup([
      room('c-math', 'Math', '7B', 't-math'), room('c-art', 'Art', '7B', 't-art', { status: 'closed' }),
    ]);
    await service.addClass(BODY, ADMIN);
    expect(written().map((s: any) => s.courseId)).toEqual(['c-math']);
  });

  it('refuses a letter that is taken', async () => {
    const { service, db } = setup([room('c-math', 'Math', '7B', 't-math'), room('c-art', 'Art', '7C', 't-art')]);
    await expect(service.addClass(BODY, ADMIN)).rejects.toMatchObject({ response: { code: 'CLASS_EXISTS' } });
    expect(db.transactWrite).not.toHaveBeenCalled();
  });

  it('answers CLASS_EXISTS when another request added the class first', async () => {
    const { service, db, items, events } = setup();
    db.transactWrite.mockImplementationOnce(async () => {
      items.set(`CLASS#${SCHOOL}#${YEAR}#7#C`, { requestId: 'other' });
      throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
    });
    await expect(service.addClass(BODY, ADMIN)).rejects.toMatchObject({ response: { code: 'CLASS_EXISTS' } });
    expect(events.publishSectionCreated).not.toHaveBeenCalled();
  });

  it('refuses when there is no class to copy', async () => {
    const { service } = setup();
    await expect(service.addClass({ ...BODY, copyFromSectionLetter: 'Z' }, ADMIN))
      .rejects.toMatchObject({ response: { code: 'CLASS_TO_COPY_NOT_FOUND' } });
  });

  it('saves nothing when a subject is no longer offered', async () => {
    const { service, db, items } = setup();
    items.set(`COURSE#${SCHOOL}#c-art`, { courseId: 'c-art', isActive: false, gradeLevels: ['7'] });
    await expect(service.addClass(BODY, ADMIN)).rejects.toMatchObject({ response: { code: 'CLASS_COURSE_INACTIVE' } });
    expect(db.transactWrite).not.toHaveBeenCalled();
  });

  it('is for the administrator and the principal', async () => {
    const { service, identity } = setup();
    identity.getUserRole.mockResolvedValue({ role: 'VicePrincipal' });
    await expect(service.addClass(BODY, OFFICE)).rejects.toBeInstanceOf(ForbiddenException);
    identity.getUserRole.mockResolvedValue({ role: 'Teacher', roles: ['Teacher', 'Principal'] });
    await expect(service.addClass(BODY, OFFICE)).resolves.toMatchObject({ replayed: false });
    expect(identity.getUserRole).toHaveBeenLastCalledWith('u2', SCHOOL, OFFICE);
  });

  it('is off unless the school switch is on', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAddClass: 'off' } });
    const { service, db } = setup();
    await expect(service.addClass(BODY, ADMIN)).rejects.toMatchObject({ response: { code: 'ADD_CLASS_DISABLED' } });
    expect(db.getClient).not.toHaveBeenCalled();
  });

  it('renames the section letter inside an identifier', () => {
    expect(renameLetter('B', 'B', 'C')).toBe('C');
    expect(renameLetter('7B', 'B', 'C')).toBe('7C');
    expect(renameLetter('Biology 7 b', 'B', 'C')).toBe('Biology 7 C');
    expect(renameLetter('7 Rose', 'ROSE', 'TULIP')).toBe('7 TULIP');
  });
});

describe('adding a class reads who teaches on the school\'s day', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAddClass: 'on' } }); });
  afterEach(() => { jest.useRealTimers(); delete process.env.CORE_FLAGS_JSON; });

  it('copies the teacher who starts today in Nepal, not the one who left yesterday', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-15T19:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    const { service, identity, written } = setup([
      room('c-math', 'Math', '7B', 't-new-today', {
        staff: [{ staffId: 't-new-today', classroomPosition: 'TeacherOfRecord', beginDate: '2026-12-16' }],
        staffHistory: [{ staffId: 't-left', classroomPosition: 'TeacherOfRecord', endDate: '2026-12-15' }],
      }),
    ]);
    identity.getTenantTimezone.mockResolvedValue('Asia/Kathmandu' as never);
    await service.addClass({ ...BODY, classTeacherId: undefined }, ADMIN);
    expect((written()[0] as any).primaryTeacherId).toBe('t-new-today');
  });
});
