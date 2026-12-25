import { classMoveSchema } from '@aibrains/shared-types';
import { ClassFixService } from './class-fix.service';

const ctx = { userId: 'leader', tenantId: 't1', jwtToken: 'j', role: 'TenantAdmin' } as never;
const REQ = '11111111-1111-4111-8111-111111111111';

const room = (sectionId: string, sectionNumber: string, grade: string, extra: Record<string, unknown> = {}) => ({
  sectionId, sectionNumber, gradeLevel: grade, courseId: `c-${sectionId}`, schoolId: 's1', academicYearId: 'y1',
  isActive: true, currentEnrollment: 10, maxEnrollment: 40, ...extra,
});
const ROOMS = [
  room('m9', '9B', '9'), room('e9', '9B', '9'),
  room('m10', '10A', '10'), room('e10', '10A', '10'),
  room('other', '10B', '10'),
];
const member = (sectionId: string) => ({ sectionId, schoolId: 's1', studentId: 'st1', enrolledAt: '2000-01-01T00:00:00Z', isActive: true });

function build(over: {
  student?: Record<string, unknown>; enrollment?: Record<string, unknown> | null; rooms?: unknown[]; held?: string[];
  grades?: Record<string, string[]>; request?: unknown; yearStatus?: string; rows?: Record<string, unknown>;
} = {}) {
  const student = { firstName: 'A', lastName: 'B', status: 'active', currentGradeLevel: '10', version: 3, ...over.student };
  const enrollment = over.enrollment === undefined ? { status: 'enrolled', gradeLevel: '10', version: 2 } : over.enrollment;
  const ddb = {
    getClient: jest.fn(async () => ({})),
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c, _t, key: string) => {
      if (key.startsWith('CLASSFIX#')) return over.request;
      if (key.startsWith('STUDENT#')) return student;
      if (key.startsWith('ENROLLMENT#')) return enrollment ?? undefined;
      if (key.startsWith('SEC_ENROLL#')) return over.rows?.[key.split('#')[2]];
      const courseId = key.slice(key.lastIndexOf('#') + 1);
      return { courseId, gradeLevels: over.grades?.[courseId] ?? [] };
    }),
    queryGSI: jest.fn(async () => ({ items: (over.held ?? ['m9', 'e9']).map(member) })),
  };
  const identity = {
    getTenantTimezone: jest.fn(async () => 'UTC'),
    listCalendarDates: jest.fn(async () => ({ items: [], hasMore: false })),
    getAcademicYears: jest.fn(async () => [{ yearId: 'y1', status: over.yearStatus ?? 'active' }]),
    getSchool: jest.fn(async () => ({ enabledGradeLevels: ['9', '10'] })),
  };
  const scope = { resolveScope: jest.fn(async () => ({ type: 'school' })), checkStudentInScope: jest.fn(async () => true), isSectionInScope: jest.fn(() => true) };
  const rules = {
    yearSections: jest.fn(async () => over.rooms ?? ROOMS),
    schoolDays: jest.fn(async () => [0, 1, 2, 3, 4, 5, 6]),
    periodDetails: jest.fn(async () => ({ times: new Map() })),
  };
  const audit = { commit: jest.fn(async (..._a: unknown[]) => 'committed') };
  const events = { publishStudentUpdated: jest.fn(async () => undefined) };
  const svc = new ClassFixService(ddb as never, identity as never, scope as never, rules as never, audit as never, events as never);
  return { svc, ddb, identity, scope, audit };
}

const move = { requestId: REQ, academicYearId: 'y1', fromSectionId: 'm9', toSectionId: 'm10' };
const correct = { requestId: REQ, academicYearId: 'y1', gradeLevel: '9', expectedGradeLevel: '10' };
const written = (audit: { commit: jest.Mock }) => audit.commit.mock.calls[0][2] as Array<Record<string, any>>;
const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.getResponse?.().code ?? e.name);

beforeEach(() => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadClassFix: 'on' } });
  jest.useFakeTimers().setSystemTime(new Date('2030-03-04T10:00:00Z'));
});
afterEach(() => jest.useRealTimers());

describe('class move', () => {
  it('leaves every classroom of the old class and joins every one of the new, in one write', async () => {
    const { svc, audit } = build();
    const out = await svc.moveClass('s1', 'st1', move, ctx);
    expect(out).toEqual({ effectiveDate: '2030-03-05', ended: ['m9', 'e9'], joined: ['m10', 'e10'] });
    const items = written(audit);
    expect(audit.commit).toHaveBeenCalledTimes(1);
    expect(items).toHaveLength(10);
    expect(items[0].Put.Item.result).toEqual(out);
    expect(items[2].Update.ExpressionAttributeValues).toMatchObject({ ':endDate': '2030-03-05', ':dropReason': 'moved' });
    expect(items.filter((i) => i.Put?.Item.beginDate === '2030-03-05').map((i) => i.Put.Item.sectionId)).toEqual(['m10', 'e10']);
  });

  it('skips a day the calendar says is not a school day', async () => {
    const { svc, identity } = build();
    identity.listCalendarDates.mockResolvedValue({ items: [{ date: '2030-03-05', isInstructionalDay: false }] as never, hasMore: false });
    expect((await svc.moveClass('s1', 'st1', move, ctx)).effectiveDate).toBe('2030-03-06');
  });

  it.each(['2030-03-03', '2030-05-01'])('refuses %s as the first day', async (effectiveDate) => {
    const { svc, audit } = build();
    expect(await code(svc.moveClass('s1', 'st1', { ...move, effectiveDate }, ctx))).toBe('CLASS_MOVE_DATE_INVALID');
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('answers a repeat of the request and writes nothing; the same id with another body is refused', async () => {
    const first = build();
    await first.svc.moveClass('s1', 'st1', move, ctx);
    const item = written(first.audit)[0].Put.Item;
    const again = build({ request: item, held: ['m10', 'e10'] });
    expect(await again.svc.moveClass('s1', 'st1', move, ctx)).toEqual(item.result);
    expect(await code(again.svc.moveClass('s1', 'st1', { ...move, toSectionId: 'other' }, ctx))).toBe('REQUEST_ID_REUSED');
    expect(again.audit.commit).not.toHaveBeenCalled();
  });

  it.each([
    ['CLASS_MOVE_NOT_IN_CLASS', { held: ['other'] }],
    ['SECTION_AT_CAPACITY', { rooms: ROOMS.map((r) => (r.sectionId === 'e10' ? { ...r, currentEnrollment: 40 } : r)) }],
    ['SECTION_STUDENT_GRADE_NOT_IN_COURSE', { grades: { 'c-e10': ['11'] } }],
    ['SECTION_STUDENT_CLASH', {
      held: ['m9', 'e9', 'club'],
      rooms: [
        ...ROOMS.map((r) => (r.sectionId === 'm10' ? { ...r, meetings: [{ dayOfWeek: 1, classPeriodId: 'p1' }] } : r)),
        { ...room('club', '', ''), meetings: [{ dayOfWeek: 1, classPeriodId: 'p1' }] },
      ],
    }],
    ['STUDENT_NOT_ENROLLED_FOR_YEAR', { enrollment: { status: 'withdrawn' } }],
  ])('refuses with %s', async (expected, over) => {
    const { svc, audit } = build(over as never);
    expect(await code(svc.moveClass('s1', 'st1', move, ctx))).toBe(expected);
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('keeps a classroom that belongs to neither class', async () => {
    const { svc } = build({ held: ['m9', 'e9', 'club'], rooms: [...ROOMS, room('club', '', '')] });
    expect((await svc.moveClass('s1', 'st1', move, ctx)).ended).toEqual(['m9', 'e9']);
  });

  it('refuses a classroom out of the caller scope', async () => {
    const { svc, scope } = build();
    scope.isSectionInScope.mockImplementation(((_s: unknown, id: string) => id !== 'e10') as never);
    expect(await code(svc.moveClass('s1', 'st1', move, ctx))).toBe('SECTION_OUT_OF_SCOPE');
  });

  it('says full when the last seat goes between the read and the write', async () => {
    const { svc, audit } = build();
    audit.commit.mockRejectedValue(Object.assign(new Error('x'), {
      name: 'TransactionCanceledException',
      CancellationReasons: Array.from({ length: 11 }, (_, i) => ({ Code: i === 9 ? 'ConditionalCheckFailed' : 'None' })),
    }));
    await expect(svc.moveClass('s1', 'st1', move, ctx)).rejects.toMatchObject({ response: { code: 'SECTION_AT_CAPACITY', meta: { sectionId: 'e10' } } });
  });

  const stay = (sectionId: string, beginDate: string, endDate: string, dropReason = 'moved') =>
    ({ sectionId, schoolId: 's1', studentId: 'st1', enrolledAt: `${beginDate}T00:00:00Z`, beginDate, endDate, dropReason, isActive: false });

  it('undone before the first day, reopens the old classrooms with their past days', async () => {
    const { svc, audit } = build({
      held: ['m10', 'e10'],
      rows: { m9: stay('m9', '2029-04-01', '2030-03-05'), e9: stay('e9', '2029-04-01', '2030-03-05') },
    });
    await svc.moveClass('s1', 'st1', { ...move, fromSectionId: 'm10', toSectionId: 'm9' }, ctx);
    const reopened = written(audit).filter((i) => i.Update?.ConditionExpression === 'isActive = :false AND endDate = :seen');
    expect(reopened.map((i) => i.Update.Key.entityKey)).toEqual(['SEC_ENROLL#s1#m9#st1', 'SEC_ENROLL#s1#e9#st1']);
    expect(reopened[0].Update.UpdateExpression).not.toContain('beginDate');
    expect(written(audit).some((i) => i.Put?.Item.entityType === 'SEC_ENROLL')).toBe(false);
  });

  it.each([
    ['left by a move', stay('m10', '2029-04-01', '2029-09-01')],
    ['dropped', stay('m10', '2029-04-01', '2030-03-04', 'other')],
  ])('refuses to write over an earlier stay %s', async (_n, row) => {
    const { svc, audit } = build({ rows: { m10: row } });
    expect(await code(svc.moveClass('s1', 'st1', move, ctx))).toBe('SECTION_BEGIN_DATE_INVALID');
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('writes over a row that never covered a day', async () => {
    const { svc } = build({ rows: { m10: stay('m10', '2030-03-05', '2030-03-05') } });
    expect((await svc.moveClass('s1', 'st1', move, ctx)).joined).toEqual(['m10', 'e10']);
  });

  it('refuses a first day before the student joined the class they are leaving', async () => {
    const { svc, ddb } = build();
    ddb.queryGSI.mockResolvedValue({ items: ['m9', 'e9'].map((id) => ({ ...member(id), beginDate: '2030-03-10' })) });
    expect(await code(svc.moveClass('s1', 'st1', move, ctx))).toBe('CLASS_MOVE_DATE_INVALID');
  });

  it('guards the request, the seat and the row in the write itself', async () => {
    const { svc, audit } = build();
    await svc.moveClass('s1', 'st1', move, ctx);
    const items = written(audit);
    expect(items[0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    const join = items.find((i) => i.Put?.Item.sectionId === 'm10')!;
    expect(join.Put.ConditionExpression).toBe('attribute_not_exists(entityKey) OR isActive = :false');
    const seat = items.find((i) => i.Update?.Key.entityKey === 'SECTION#s1#m10' && i.Update.UpdateExpression.includes(':inc'))!;
    expect(seat.Update.ConditionExpression).toBe('currentEnrollment < maxEnrollment AND isActive = :true');
  });

  it('answers as the first did when the same request wins the race', async () => {
    const { svc, ddb, audit } = build();
    const read = ddb.getItem.getMockImplementation()!;
    let winner: unknown;
    ddb.getItem.mockImplementation(async (c, t, key: string) => (key.startsWith('CLASSFIX#') ? winner : read(c, t, key)));
    audit.commit.mockImplementation(async (..._a: unknown[]) => {
      winner = (_a[2] as Array<Record<string, any>>)[0].Put.Item;
      throw Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] });
    });
    expect((await svc.moveClass('s1', 'st1', move, ctx)).joined).toEqual(['m10', 'e10']);
  });

  it('refuses a student out of the caller scope', async () => {
    const { svc, scope, audit } = build();
    scope.checkStudentInScope.mockResolvedValue(false);
    expect(await code(svc.moveClass('s1', 'st1', move, ctx))).toBe('STUDENT_OUT_OF_SCOPE');
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('takes only real dates', () => {
    expect(classMoveSchema.safeParse({ ...move, academicYearId: REQ, fromSectionId: REQ, toSectionId: REQ, effectiveDate: '2030-03-05' }).success).toBe(true);
    expect(classMoveSchema.safeParse({ ...move, academicYearId: REQ, fromSectionId: REQ, toSectionId: REQ, effectiveDate: '2030-03-32' }).success).toBe(false);
  });

  it('is off until the switch is on', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadClassFix: 'off' } });
    const { svc, ddb } = build();
    expect(await code(svc.moveClass('s1', 'st1', move, ctx))).toBe('CLASS_FIX_DISABLED');
    expect(await code(svc.correctGrade('s1', 'st1', correct, ctx))).toBe('CLASS_FIX_DISABLED');
    expect(ddb.getClient).not.toHaveBeenCalled();
  });
});

describe('grade correction', () => {
  it('changes the student record, the year enrollment and the memberships together, keeping the old grade', async () => {
    const { svc, audit } = build();
    expect(await svc.correctGrade('s1', 'st1', correct, ctx)).toEqual({ gradeLevel: '9', previousGradeLevel: '10' });
    const items = written(audit);
    expect(items).toHaveLength(5);
    expect(items[1].Update).toMatchObject({ Key: { entityKey: 'STUDENT#st1' }, ConditionExpression: '#version = :read' });
    expect(items[2].Update.ExpressionAttributeValues).toMatchObject({ ':grade': '9', ':sort': 'ENROLLMENT#y1#9', ':read': 2 });
    expect(items[2].Update.ConditionExpression).toBe('#version = :read');
    expect(items[1].Update.ExpressionAttributeValues[':read']).toBe(3);
    expect((audit.commit.mock.calls[0][3] as Array<{ before: unknown }>)[0].before).toEqual({ studentGradeLevel: '10', enrollmentGradeLevel: '10' });
  });

  it.each([
    ['GRADE_CHANGED', { student: { currentGradeLevel: '9' } }],
    ['GRADE_CORRECTION_NOT_CURRENT_YEAR', { yearStatus: 'planning' }],
    ['STUDENT_NOT_ENROLLED_FOR_YEAR', { enrollment: null }],
  ])('refuses with %s', async (expected, over) => {
    const { svc, audit } = build(over as never);
    expect(await code(svc.correctGrade('s1', 'st1', correct, ctx))).toBe(expected);
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('refuses a grade the school does not offer', async () => {
    const { svc } = build();
    expect(await code(svc.correctGrade('s1', 'st1', { ...correct, gradeLevel: '12' }, ctx))).toBe('GRADE_NOT_OFFERED');
  });
});
