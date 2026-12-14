import { BadRequestException, ConflictException } from '@nestjs/common';
import type { CourseSection } from '../common/entities/course.entity';
import type { RequestContext } from '../common/entities/base.entity';
import { SectionRulesService, busyCells, clashIssues, effectiveDateIssue, periodTimes, sameSlot } from './section-rules.service';

const ctx: RequestContext = { userId: 'u1', tenantId: 't1', jwtToken: 'jwt' } as RequestContext;
const YEAR = 'year-1';
const P1 = 'period-1';
const P2 = 'period-2';

const section = (o: Partial<CourseSection>): CourseSection => ({
  tenantId: 't1', entityKey: 'k', entityType: 'SECTION', sectionId: 's1', schoolId: 'school-1', academicYearId: YEAR,
  courseId: 'c1', sectionNumber: 'A', primaryTeacherId: 'teacher-1', maxEnrollment: 30, currentEnrollment: 0, isActive: true,
  gsi1pk: 'p', gsi1sk: 's', createdAt: 'x', updatedAt: 'x', createdBy: 'x', updatedBy: 'x', version: 1, ...o,
}) as CourseSection;

function setup(rows: CourseSection[] = [], extra: Record<string, unknown> = {}) {
  const db = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(null),
    queryGSI: jest.fn(async (_c, _i, _pk, sk: string) => ({ items: rows.filter((r) => `SECTION#${r.courseId}#`.startsWith(sk) || sk === 'SECTION#'), hasMore: false })),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    countGSI: jest.fn().mockResolvedValue(0),
    ...extra,
  };
  const identity = {
    getSchoolConfiguration: jest.fn().mockResolvedValue({ schoolDays: [0, 1, 2, 3, 4, 5] }),
    getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR, status: 'active' }]),
    listClassPeriods: jest.fn().mockResolvedValue([{ periodId: P1, classPeriodName: 'First' }, { periodId: P2, classPeriodName: 'Second' }]),
  };
  const scope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: 'school-1' }), isSectionInScope: jest.fn().mockReturnValue(true) };
  return { db, identity, scope, rules: new SectionRulesService(db as never, identity as never, scope as never) };
}

afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

describe('classroom clashes (ACAD-3.B09)', () => {
  const other = section({ sectionId: 's2', sectionNumber: 'B', courseName: 'Science', primaryTeacherId: 'teacher-1', locationId: 'room-1', classPeriodId: P1 });

  it('a legacy single period is busy on every school day for its teacher and room', () => {
    const cells = busyCells({ academicYearId: YEAR, staffIds: ['teacher-1'], locationId: 'room-1' }, [other], [0, 1]);
    expect(cells.map((c) => `${c.reason}:${c.dayOfWeek}`)).toEqual(['teacher:0', 'room:0', 'teacher:1', 'room:1']);
  });

  it('a classroom in another term or year, the classroom itself and deleted classrooms never clash', () => {
    const draft = { sectionId: 's9', academicYearId: YEAR, termId: 'term-2', staffIds: ['teacher-1'] };
    expect(busyCells(draft, [{ ...other, termId: 'term-1' }, { ...other, sectionId: 's9' }, { ...other, isActive: false }, { ...other, academicYearId: 'y2' }], [0])).toEqual([]);
  });

  it('reports each teacher and room clash with its day and period', () => {
    const issues = clashIssues({
      academicYearId: YEAR, staff: [{ staffId: 'teacher-1', classroomPosition: 'TeacherOfRecord' }], locationId: 'room-1',
      meetings: [{ dayOfWeek: 1, classPeriodId: P1 }, { dayOfWeek: 1, classPeriodId: P2 }],
    }, [other], [0, 1]);
    expect(issues).toEqual([
      expect.objectContaining({ code: 'SECTION_TEACHER_CLASH', meta: { dayOfWeek: 1, dayName: 'Monday', classPeriodId: P1, staffId: 'teacher-1', sectionId: 's2' } }),
      expect.objectContaining({ code: 'SECTION_ROOM_CLASH', meta: { dayOfWeek: 1, dayName: 'Monday', classPeriodId: P1, locationId: 'room-1', sectionId: 's2' } }),
    ]);
  });

  it('names the teacher, the period and the day in a teacher clash (#1763)', () => {
    const named = { ...other, primaryTeacherName: 'Sita Rai' };
    const [clash] = clashIssues({
      academicYearId: YEAR, staff: [{ staffId: 'teacher-1', classroomPosition: 'TeacherOfRecord' }],
      meetings: [{ dayOfWeek: 1, classPeriodId: P1 }],
    }, [named], [0, 1], new Map(), { periods: new Map([[P1, 'Period 1']]) });
    expect(clash.message).toBe('Sita Rai already teaches B Science on Monday, Period 1.');
    expect(clash.meta).toMatchObject({ staffName: 'Sita Rai', periodName: 'Period 1', dayName: 'Monday' });
  });

  it('names a co-teacher when known from the school sections and falls back to "A teacher" when unknown (#1772)', async () => {
    const coSection = section({
      sectionId: 's2', sectionNumber: 'B', courseName: 'Science',
      primaryTeacherId: 'teacher-lead', primaryTeacherName: 'Ram Gurung',
      staff: [
        { staffId: 'teacher-lead', classroomPosition: 'TeacherOfRecord' },
        { staffId: 'teacher-co', classroomPosition: 'AssistantTeacher' },
      ],
      meetings: [{ dayOfWeek: 1, classPeriodId: P1 }],
    });
    const coOwnSection = section({
      sectionId: 's3', sectionNumber: 'C', courseName: 'Math',
      primaryTeacherId: 'teacher-co', primaryTeacherName: 'Maya Tamang',
      meetings: [{ dayOfWeek: 2, classPeriodId: P2 }],
    });
    const knownSetup = setup([coSection, coOwnSection]);
    knownSetup.db.getItem.mockResolvedValue({ courseId: 'c1', isActive: true });

    const knownCo = await knownSetup.rules.check({
      mode: 'create',
      section: {
        schoolId: 'school-1', courseId: 'c1', academicYearId: YEAR, sectionNumber: 'D',
        staff: [
          { staffId: 'teacher-other', classroomPosition: 'TeacherOfRecord' },
          { staffId: 'teacher-co', classroomPosition: 'AssistantTeacher' },
        ],
        meetings: [{ dayOfWeek: 1, classPeriodId: P1 }],
      },
    } as never, ctx);
    expect(knownCo.warnings).toContainEqual(expect.objectContaining({
      code: 'SECTION_TEACHER_CLASH',
      message: 'Maya Tamang already teaches B Science on Monday, First.',
      meta: expect.objectContaining({ staffId: 'teacher-co', staffName: 'Maya Tamang' }),
    }));

    const unknownSetup = setup([coSection]);
    unknownSetup.db.getItem.mockResolvedValue({ courseId: 'c1', isActive: true });
    const unknownCo = await unknownSetup.rules.check({
      mode: 'create',
      section: {
        schoolId: 'school-1', courseId: 'c1', academicYearId: YEAR, sectionNumber: 'D',
        staff: [
          { staffId: 'teacher-other', classroomPosition: 'TeacherOfRecord' },
          { staffId: 'teacher-co', classroomPosition: 'AssistantTeacher' },
        ],
        meetings: [{ dayOfWeek: 1, classPeriodId: P1 }],
      },
    } as never, ctx);
    expect(unknownCo.warnings).toContainEqual(expect.objectContaining({
      code: 'SECTION_TEACHER_CLASH',
      message: 'A teacher already teaches B Science on Monday, First.',
    }));
    expect(unknownCo.warnings.find((w) => w.code === 'SECTION_TEACHER_CLASH')?.meta).not.toHaveProperty('staffName');
  });

  it('warns, never refuses, when the person is a co-teacher or support teacher in either classroom (FE#1050)', () => {
    const draft = (classroomPosition: 'TeacherOfRecord' | 'SupportTeacher') => ({
      academicYearId: YEAR, staff: [{ staffId: 'teacher-1', classroomPosition }], meetings: [{ dayOfWeek: 1, classPeriodId: P1 }],
    });
    expect(clashIssues(draft('TeacherOfRecord'), [other], [0, 1]).map((i) => i.severity)).toEqual(['error']);
    expect(clashIssues(draft('SupportTeacher'), [other], [0, 1]).map((i) => i.severity)).toEqual(['warning']);
    const supportThere = { ...other, primaryTeacherId: 'teacher-2', staff: [{ staffId: 'teacher-2', classroomPosition: 'TeacherOfRecord' }, { staffId: 'teacher-1', classroomPosition: 'SupportTeacher' }] };
    expect(clashIssues(draft('TeacherOfRecord'), [supportThere as never], [0, 1]).map((i) => i.severity)).toEqual(['warning']);
  });

  it('a room given only as roomId clashes with a different teacher in the same period', () => {
    const roomOnly = section({ sectionId: 's3', sectionNumber: 'C', courseName: 'Art', primaryTeacherId: 'teacher-2', roomId: 'room-9', meetings: [{ dayOfWeek: 1, classPeriodId: P1 }] });
    const issues = clashIssues({
      academicYearId: YEAR, staff: [{ staffId: 'teacher-1', classroomPosition: 'TeacherOfRecord' }], roomId: 'room-9',
      meetings: [{ dayOfWeek: 1, classPeriodId: P1 }],
    }, [roomOnly], [0, 1]);
    expect(issues).toEqual([
      expect.objectContaining({ code: 'SECTION_ROOM_CLASH', meta: { dayOfWeek: 1, dayName: 'Monday', classPeriodId: P1, locationId: 'room-9', sectionId: 's3' } }),
    ]);
    expect(clashIssues({
      academicYearId: YEAR, staff: [{ staffId: 'teacher-1', classroomPosition: 'TeacherOfRecord' }], roomId: 'room-8',
      meetings: [{ dayOfWeek: 1, classPeriodId: P1 }],
    }, [roomOnly], [0, 1])).toEqual([]);
  });

  it('refuses an effective date more than a day ahead', () => {
    const now = new Date('2026-11-20T10:00:00Z');
    expect(effectiveDateIssue('2026-11-21', now)).toEqual([]);
    expect(effectiveDateIssue('2026-11-22', now).map((i) => i.code)).toEqual(['SECTION_EFFECTIVE_DATE_IN_FUTURE']);
  });
});

describe('SectionRulesService.assertSave (ACAD-3.B09)', () => {
  const clashing = section({ sectionId: 's2', courseId: 'c2', primaryTeacherId: 'teacher-1', classPeriodId: P1 });
  const draft = {
    courseId: 'c1', academicYearId: YEAR, sectionNumber: 'a',
    staff: [{ staffId: 'teacher-1', classroomPosition: 'TeacherOfRecord' as const }], meetings: [{ dayOfWeek: 1, classPeriodId: P1 }],
  };

  it('refuses new input issues first', async () => {
    const { rules } = setup();
    const issue = effectiveDateIssue('2999-01-01')[0];
    await expect(rules.assertSave({} as never, ctx, 'school-1', draft, [issue], [], 'r')).rejects.toThrow(BadRequestException);
  });

  it('always refuses an identifier the course already uses this year, with the next free one', async () => {
    const { rules } = setup([section({ sectionId: 's3', sectionNumber: 'a' })]);
    await expect(rules.assertSave({} as never, ctx, 'school-1', draft, [], [], 'r')).rejects.toMatchObject({
      response: { code: 'SECTION_IDENTIFIER_TAKEN', meta: { existingSectionId: 's3', suggestion: 'B' } },
    });
  });

  it('an identifier from another year or a deleted classroom is free', async () => {
    const { rules, db } = setup([section({ sectionId: 's3', sectionNumber: 'a', academicYearId: 'y0' })]);
    db.queryGSI.mockResolvedValue({ items: [], hasMore: false });
    await expect(rules.assertSave({} as never, ctx, 'school-1', draft, [], [], 'r')).resolves.toBeUndefined();
    expect((db.queryGSI.mock.calls[0] as unknown[])[5]).toContain('academicYearId = :y AND isActive = :true');
  });

  it('flag off: a clash or a different-case identifier saves as today, without reading the timetable', async () => {
    const { rules, identity } = setup([clashing, section({ sectionId: 's3', sectionNumber: 'A' })]);
    await expect(rules.assertSave({} as never, ctx, 'school-1', draft, [], ['teacher-1'], 'r')).resolves.toBeUndefined();
    expect(identity.getSchoolConfiguration).not.toHaveBeenCalled();
  });

  it('warn: logs the clash and saves', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSectionRules: 'warn' } });
    const { rules } = setup([clashing]);
    await expect(rules.assertSave({} as never, ctx, 'school-1', draft, [], [], 'r')).resolves.toBeUndefined();
  });

  it('enforce: refuses a different-case identifier, a legacy duplicate and a clash', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSectionRules: 'enforce' } });
    await expect(setup([section({ sectionId: 's3', sectionNumber: 'A' })]).rules.assertSave({} as never, ctx, 'school-1', draft, [], [], 'r'))
      .rejects.toThrow(ConflictException);
    await expect(setup().rules.assertSave({} as never, ctx, 'school-1', draft, [], ['teacher-1'], 'r'))
      .rejects.toMatchObject({ response: { code: 'SECTION_STAFF_DUPLICATE' } });
    await expect(setup([clashing]).rules.assertSave({} as never, ctx, 'school-1', draft, [], [], 'r'))
      .rejects.toMatchObject({ response: { code: 'SECTION_TEACHER_CLASH', meta: { dayOfWeek: 1, classPeriodId: P1 } } });
  });
});

describe('SectionRulesService.check (ACAD-3.B09)', () => {
  it('reports every rule on a create draft without writing', async () => {
    const { rules, db, identity } = setup([section({ sectionId: 's2', sectionNumber: 'A', primaryTeacherId: 'teacher-1', classPeriodId: P1 })]);
    identity.getAcademicYears.mockResolvedValue([{ yearId: YEAR, status: 'closed' }]);
    db.getItem.mockResolvedValue({ courseId: 'c1', isActive: true, archived: true, periodsPerWeek: 4 });
    const out = await rules.check({
      mode: 'create',
      section: {
        schoolId: 'school-1', courseId: 'c1', academicYearId: YEAR, sectionNumber: 'a', primaryTeacherId: 'teacher-1',
        meetings: [{ dayOfWeek: 1, classPeriodId: P1 }, { dayOfWeek: 6, classPeriodId: P1 }],
      },
    } as never, ctx);
    expect(out.errors.map((e) => e.code).sort()).toEqual([
      'COURSE_ARCHIVED', 'SECTION_IDENTIFIER_TAKEN', 'SECTION_MEETING_NOT_SCHOOL_DAY', 'SECTION_TEACHER_CLASH', 'SECTION_YEAR_CLOSED',
    ]);
    expect(out.warnings.map((w) => w.code)).toEqual(['SECTION_MEETINGS_DIFFER_FROM_COURSE']);
  });

  it('checks an edit against the stored classroom: capacity below enrollment, never clashing with itself', async () => {
    const stored = section({ sectionId: 's1', currentEnrollment: 25, classPeriodId: P1 });
    const { rules, db } = setup([stored]);
    db.getItem.mockImplementation(async (_c, _t, key: string) => (key.startsWith('SECTION#') ? stored : { courseId: 'c1', isActive: true }));
    const out = await rules.check({ mode: 'update', schoolId: 'school-1', sectionId: 's1', section: { maxEnrollment: 20 } } as never, ctx);
    expect(out.errors.map((e) => e.code)).toEqual(['SECTION_CAPACITY_BELOW_ENROLLMENT']);
  });
});

describe('identifier availability, availability and impact (ACAD-3.B09)', () => {
  it('says whether the identifier is free this year and suggests the next one', async () => {
    const { rules } = setup([section({ sectionId: 's2', sectionNumber: '6A' }), section({ sectionId: 's3', sectionNumber: '6B' })]);
    expect(await rules.identifierAvailability({ schoolId: 'school-1', courseId: 'c1', academicYearId: YEAR, identifier: '6a' }, ctx))
      .toEqual({ available: false, existingSectionId: 's2', nextIdentifier: '6C' });
    expect(await rules.identifierAvailability({ schoolId: 'school-1', courseId: 'c1', academicYearId: YEAR, identifier: '6A', excludeSectionId: 's2' }, ctx))
      .toEqual({ available: true, nextIdentifier: '6A' });
  });

  it('lists busy cells and the free school-day periods for the chosen teacher and room', async () => {
    const { rules } = setup([section({ sectionId: 's2', primaryTeacherId: 'teacher-1', meetings: [{ dayOfWeek: 0, classPeriodId: P1 }] })]);
    const out = await rules.availability({ schoolId: 'school-1', academicYearId: YEAR, staffIds: ['teacher-1'] }, ctx);
    expect(out.busy).toEqual([expect.objectContaining({ dayOfWeek: 0, classPeriodId: P1, reason: 'teacher', staffId: 'teacher-1' })]);
    expect(out.free).toHaveLength(6 * 2 - 1);
    expect(out.free).not.toContainEqual({ dayOfWeek: 0, classPeriodId: P1 });
  });

  it('counts what belongs to a classroom and locks the identifier once attendance or marks exist', async () => {
    const stored = section({ sectionId: 's1', currentEnrollment: 12 });
    const { rules, db } = setup([], {
      getItem: jest.fn().mockResolvedValue(stored),
      query: jest.fn().mockResolvedValue({ items: [{ date: '2026-11-03' }, { date: '2026-11-01' }], hasMore: false }),
      countGSI: jest.fn().mockResolvedValueOnce(40).mockResolvedValueOnce(3),
    });
    expect(await rules.impact('s1', 'school-1', ctx)).toEqual({
      sectionId: 's1', enrolledStudents: 12, attendanceDays: 2, gradeRecords: 40, classworkItems: 3, identifierLocked: true, firstRecordDate: '2026-11-01',
    });
    expect(db.query.mock.calls[0].slice(2, 4)).toEqual(['SEC_ATTEND_TAKEN#', 'sectionId = :s AND schoolId = :school']);
  });
});

describe('time-based clashes across period sets (R4B-11, #1627 item 7)', () => {
  // Junior set: J1 10:00–10:40, J2 10:40–11:20. Senior set: S1 10:30–11:15 overlaps both; S2 11:20–12:00 overlaps neither.
  const J1 = 'junior-1';
  const J2 = 'junior-2';
  const S1 = 'senior-1';
  const S2 = 'senior-2';
  const periods = [
    { periodId: J1, classPeriodName: 'Junior 1', startTime: '10:00', endTime: '10:40' },
    { periodId: J2, classPeriodName: 'Junior 2', startTime: '10:40', endTime: '11:20' },
    { periodId: S1, classPeriodName: 'Senior 1', startTime: '10:30', endTime: '11:15' },
    { periodId: S2, classPeriodName: 'Senior 2', startTime: '11:20', endTime: '12:00' },
  ];
  const times = periodTimes(periods);
  const junior = section({ sectionId: 's2', sectionName: 'Junior Math', primaryTeacherId: 'teacher-1', locationId: 'room-1', meetings: [{ dayOfWeek: 1, classPeriodId: J1 }] });
  const staff = [{ staffId: 'teacher-1', classroomPosition: 'TeacherOfRecord' as const }];

  it('overlapping times clash across sets; touching or different-day periods do not', () => {
    expect(sameSlot({ dayOfWeek: 1, classPeriodId: S1 }, { dayOfWeek: 1, classPeriodId: J1 }, times)).toBe(true);
    expect(sameSlot({ dayOfWeek: 1, classPeriodId: J2 }, { dayOfWeek: 1, classPeriodId: J1 }, times)).toBe(false);
    expect(sameSlot({ dayOfWeek: 1, classPeriodId: S2 }, { dayOfWeek: 1, classPeriodId: J2 }, times)).toBe(false);
    expect(sameSlot({ dayOfWeek: 2, classPeriodId: S1 }, { dayOfWeek: 1, classPeriodId: J1 }, times)).toBe(false);
    expect(sameSlot({ dayOfWeek: 1, classPeriodId: S1 }, { dayOfWeek: 1, classPeriodId: J1 }, new Map())).toBe(false);
  });

  it('reports a teacher and room clash with the other classroom\'s period', () => {
    const issues = clashIssues({ academicYearId: YEAR, staff, locationId: 'room-1', meetings: [{ dayOfWeek: 1, classPeriodId: S1 }, { dayOfWeek: 1, classPeriodId: S2 }] }, [junior], [1], times);
    expect(issues).toEqual([
      expect.objectContaining({ code: 'SECTION_TEACHER_CLASH', meta: { dayOfWeek: 1, dayName: 'Monday', classPeriodId: S1, otherClassPeriodId: J1, staffId: 'teacher-1', sectionId: 's2' } }),
      expect.objectContaining({ code: 'SECTION_ROOM_CLASH', meta: { dayOfWeek: 1, dayName: 'Monday', classPeriodId: S1, otherClassPeriodId: J1, locationId: 'room-1', sectionId: 's2' } }),
    ]);
  });

  it('check reads the class period times and reports the cross-set clash', async () => {
    const { rules, db, identity } = setup([junior]);
    identity.listClassPeriods.mockResolvedValue(periods);
    db.getItem.mockResolvedValue({ courseId: 'c1', isActive: true });
    const out = await rules.check({
      mode: 'create',
      section: { schoolId: 'school-1', courseId: 'c1', academicYearId: YEAR, sectionNumber: 'Z', primaryTeacherId: 'teacher-1', meetings: [{ dayOfWeek: 1, classPeriodId: S1 }] },
    } as never, ctx);
    expect(out.errors.map((e) => e.code)).toEqual(['SECTION_TEACHER_CLASH']);
  });

  it('enforce refuses a cross-set clash; unreadable period times fall back to comparing ids', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSectionRules: 'enforce' } });
    const draft = { courseId: 'c1', academicYearId: YEAR, sectionNumber: 'Z', staff, meetings: [{ dayOfWeek: 1, classPeriodId: S1 }] };
    const timed = setup([junior]);
    timed.identity.listClassPeriods.mockResolvedValue(periods);
    await expect(timed.rules.assertSave({} as never, ctx, 'school-1', draft, [], [], 'r'))
      .rejects.toMatchObject({ response: { code: 'SECTION_TEACHER_CLASH', meta: { classPeriodId: S1, otherClassPeriodId: J1 } } });
    const blind = setup([junior]);
    blind.identity.listClassPeriods.mockRejectedValue(new Error('identity down'));
    await expect(blind.rules.assertSave({} as never, ctx, 'school-1', draft, [], [], 'r')).resolves.toBeUndefined();
  });

  it('availability stops offering periods whose time overlaps a busy one', async () => {
    const { rules, identity } = setup([junior]);
    identity.getSchoolConfiguration.mockResolvedValue({ schoolDays: [1] });
    identity.listClassPeriods.mockResolvedValue(periods);
    const out = await rules.availability({ schoolId: 'school-1', academicYearId: YEAR, staffIds: ['teacher-1'] }, ctx);
    expect(out.free).toEqual([{ dayOfWeek: 1, classPeriodId: J2 }, { dayOfWeek: 1, classPeriodId: S2 }]);
  });
});
