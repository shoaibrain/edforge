/**
 * NET-1 (#752) — the Classrooms tab's figures for every open classroom from
 * four school-wide reads.
 */
import { BadRequestException } from '@nestjs/common';
import { SectionsSummaryService, dayState } from './sections-summary.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
const section = (sectionId: string) => ({ entityType: 'SECTION', sectionId, courseId: `c-${sectionId}`, isActive: true });
const enroll = (sectionId: string, studentId: string) => ({ sectionId, studentId, isActive: true });
const attend = (sectionId: string, studentId: string, status: string, over: Record<string, unknown> = {}) => ({ sectionId, studentId, status, ...over });
const grade = (sectionId: string, studentId: string, over: Record<string, unknown> = {}) => ({ sectionId, studentId, termId: 'term-1', isFinal: false, ...over });

function make(
  data: { sections?: any[]; enrollments?: any[]; records?: any[]; grades?: any[] },
  scope: any = { type: 'school', schoolId: 's' },
  calendarRange: jest.Mock = jest.fn().mockResolvedValue({ days: [{ date: '2026-12-04', isInstructionalDay: true }] }),
) {
  const queryGSI = jest.fn(async (_c: unknown, index: string, pk: string, sk: string, ..._rest: unknown[]) => {
    if (sk === 'SECTION#') return { items: data.sections ?? [], hasMore: false };
    if (sk === 'SEC_ENROLL#') return { items: data.enrollments ?? [], hasMore: false };
    if (sk === 'SEC_ATTEND#') return { items: data.records ?? [], hasMore: false, index, pk };
    if (sk === 'GRADE#') return { items: data.grades ?? [], hasMore: false };
    return { items: [], hasMore: false };
  });
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    isSectionInScope: (sc: any, id: string) => sc.type === 'school' || sc.sectionIds.includes(id),
    isStudentInScope: (sc: any, id: string) => sc.type === 'school' || sc.studentIds.includes(id),
  };
  const identity = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
  const calendar = { range: calendarRange, schoolWeek: jest.fn().mockResolvedValue([0, 1, 2, 3, 4, 5]) };
  const policy = { resolveEffectivePolicy: jest.fn().mockResolvedValue({ effectiveMode: 'daily_presence' }) };
  const svc = new SectionsSummaryService({ getClient: jest.fn().mockResolvedValue({}), queryGSI } as any, dataScope as any, identity as any, calendar as any, policy as any);
  return { svc, queryGSI, identity, calendar, policy };
}

describe('SectionsSummaryService (NET-1)', () => {
  const data = {
    sections: [section('a'), section('b'), section('empty')],
    enrollments: [enroll('a', 's1'), enroll('a', 's2'), enroll('a', 's3'), enroll('b', 's4')],
    records: [
      attend('a', 's1', 'present'), attend('a', 's2', 'absent'), attend('a', 'left', 'present'),
      attend('b', 's4', 'late'), attend('b', 's4', 'late'),
    ],
    grades: [
      grade('a', 's1', { numericGrade: 80, isFinal: true, isPassing: true }),
      grade('a', 's2', { numericGrade: 31, isPassing: false }),
      grade('a', 'left', { numericGrade: 99 }),
    ],
  };

  it('counts each classroom\'s roster, the day\'s records of roster students, and the term\'s grades', async () => {
    const { svc, queryGSI } = make(data);
    const out = await svc.summary({ schoolId: 's', termId: 'term-1', date: '2026-12-04' }, ctx);
    expect(out).toMatchObject({ schoolId: 's', date: '2026-12-04', termId: 'term-1', isSchoolDay: true });
    expect(out.items).toEqual([
      {
        sectionId: 'a', courseId: 'c-a', studentCount: 3,
        attendance: { recordedCount: 2, byStatus: { present: 1, absent: 1 }, state: 'in_progress' },
        gradebook: {
          gradedStudentCount: 2, finalizedCount: 1, passingCount: 1, averagePercentage: 55.5,
          assessmentCount: 0, totalCells: 0, enteredCells: 0, blankCount: 0, zeroOnEverythingCount: 0, ready: false,
        },
      },
      {
        sectionId: 'b', courseId: 'c-b', studentCount: 1,
        attendance: { recordedCount: 1, byStatus: { late: 1 }, state: 'complete' },
        gradebook: {
          gradedStudentCount: 0, finalizedCount: 0, passingCount: 0, averagePercentage: null,
          assessmentCount: 0, totalCells: 0, enteredCells: 0, blankCount: 0, zeroOnEverythingCount: 0, ready: false,
        },
      },
      {
        sectionId: 'empty', courseId: 'c-empty', studentCount: 0,
        attendance: { recordedCount: 0, byStatus: {}, state: 'empty' },
        gradebook: {
          gradedStudentCount: 0, finalizedCount: 0, passingCount: 0, averagePercentage: null,
          assessmentCount: 0, totalCells: 0, enteredCells: 0, blankCount: 0, zeroOnEverythingCount: 0, ready: false,
        },
      },
    ]);
    expect(queryGSI).toHaveBeenCalledTimes(4);
    const day = queryGSI.mock.calls.find((c) => c[3] === 'SEC_ATTEND#')!;
    expect([day[1], day[2]]).toEqual(['GSI3', 'TENANT#t#SCHOOL#s#DATE#2026-12-04']);
    const grades = queryGSI.mock.calls.find((c) => c[3] === 'GRADE#')!;
    expect(grades[6]).toEqual({ ':term': 'term-1' });
  });

  it('gives the same figures when each read returns only the attributes it asked for', async () => {
    const full = {
      ...data,
      records: [...data.records, attend('a', 's3', 'present', { isActive: false })],
      grades: [...data.grades, grade('a', 's3', { assignments: [{ assignmentId: 'q1', earnedPoints: 0, possiblePoints: 10 }] })],
    };
    const query = { schoolId: 's', termId: 'term-1', date: '2026-12-04' };
    const expected = await make(full).svc.summary(query, ctx);

    const { svc, queryGSI } = make(full);
    const whole = queryGSI.getMockImplementation()!;
    queryGSI.mockImplementation(async (...args: Parameters<typeof whole>) => {
      const page = await whole(...args);
      const fields = (args as unknown[])[11] as string[] | undefined;
      return fields
        ? { ...page, items: page.items.map((row: any) => Object.fromEntries(fields.filter((f) => f in row).map((f) => [f, row[f]]))) }
        : page;
    });
    expect(await svc.summary(query, ctx)).toEqual(expected);
    expect(queryGSI.mock.calls.filter((c) => (c as unknown[])[11]).map((c) => c[3]).sort()).toEqual(['GRADE#', 'SEC_ATTEND#', 'SEC_ENROLL#']);
  });

  it('without a term reads no grades and leaves gradebook null; the day defaults to the tenant\'s today', async () => {
    const { svc, queryGSI, identity } = make(data);
    const out = await svc.summary({ schoolId: 's' }, ctx);
    expect(identity.getTenantTimezone).toHaveBeenCalled();
    expect(out.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(out.items.every((i) => i.gradebook === null)).toBe(true);
    expect(queryGSI.mock.calls.some((c) => c[3] === 'GRADE#')).toBe(false);
  });

  it('narrows classrooms to the year asked for', async () => {
    const { svc, queryGSI } = make(data);
    await svc.summary({ schoolId: 's', academicYearId: 'ay-1', date: '2026-12-04' }, ctx);
    const sections = queryGSI.mock.calls.find((c) => c[3] === 'SECTION#')!;
    expect(sections[5]).toContain('academicYearId = :year');
    expect(sections[6]).toMatchObject({ ':year': 'ay-1' });
  });

  it('a teacher sees only their classrooms and their students', async () => {
    const { svc } = make(data, { type: 'section', schoolId: 's', sectionIds: ['a'], studentIds: ['s1'] });
    const out = await svc.summary({ schoolId: 's', date: '2026-12-04' }, ctx);
    expect(out.items.map((i) => i.sectionId)).toEqual(['a']);
    expect(out.items[0].attendance).toMatchObject({ recordedCount: 1, byStatus: { present: 1 } });
  });

  it('refuses a missing school and a malformed date', async () => {
    const { svc } = make(data);
    await expect(svc.summary({ schoolId: '' } as any, ctx)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.summary({ schoolId: 's', date: '04-12-2026' }, ctx)).rejects.toBeInstanceOf(BadRequestException);
  });

  describe('gradebook fill counts', () => {
    const mark = (assignmentId: string, over: Record<string, unknown> = {}) => ({ assignmentId, assignmentName: assignmentId, assignmentType: 'test', possiblePoints: 10, ...over });
    const run = async (enrolled: string[], grades: any[]) => {
      const { svc } = make({ sections: [section('a')], enrollments: enrolled.map((id) => enroll('a', id)), grades });
      return (await svc.summary({ schoolId: 's', termId: 'term-1', date: '2026-12-04' }, ctx)).items[0].gradebook!;
    };

    it('counts a roster student with no row and a row missing an assessment as blank cells', async () => {
      const gb = await run(['s1', 's2', 's3'], [
        grade('a', 's1', { assignments: [mark('q1', { earnedPoints: 7 }), mark('q2', { earnedPoints: 9 })] }),
        grade('a', 's2', { assignments: [mark('q1', { earnedPoints: 5 })] }),
        grade('a', 'left', { assignments: [mark('q9', { earnedPoints: 1 })] }),
      ]);
      expect(gb).toMatchObject({ assessmentCount: 2, totalCells: 6, enteredCells: 3, blankCount: 3, ready: false });
    });

    it('counts excused and missing marks as entered, a mark with no points as blank, and leaves dropped-only assessments out', async () => {
      const gb = await run(['s1', 's2'], [
        grade('a', 's1', { assignments: [mark('q1', { isExcused: true }), mark('q2', { earnedPoints: 4 }), mark('q3', { earnedPoints: 2, isDropped: true })] }),
        grade('a', 's2', { assignments: [mark('q1', { isMissing: true }), mark('q2', {})] }),
      ]);
      expect(gb).toMatchObject({ assessmentCount: 2, totalCells: 4, enteredCells: 3, blankCount: 1, ready: false });
    });

    it('flags a student with zero on every one of two or more scored assessments, not on one', async () => {
      const gb = await run(['s1', 's2', 's3'], [
        grade('a', 's1', { assignments: [mark('q1', { earnedPoints: 0 }), mark('q2', { earnedPoints: 0 })] }),
        grade('a', 's2', { assignments: [mark('q1', { earnedPoints: 0 }), mark('q2', { isExcused: true })] }),
        grade('a', 's3', { assignments: [mark('q1', { earnedPoints: 0 }), mark('q2', { earnedPoints: 3 })] }),
      ]);
      expect(gb.zeroOnEverythingCount).toBe(1);
    });

    it('is ready when every mark is entered and not everyone is finalized', async () => {
      const full = (over: Record<string, unknown> = {}) => [
        grade('a', 's1', { assignments: [mark('q1', { earnedPoints: 7 })], ...over }),
        grade('a', 's2', { assignments: [mark('q1', { isMissing: true })] }),
      ];
      expect((await run(['s1', 's2'], full())).ready).toBe(true);
      expect((await run(['s1', 's2'], full({ isFinal: true }))).ready).toBe(true);
      expect((await run(['s1', 's2'], [
        grade('a', 's1', { assignments: [mark('q1', { earnedPoints: 7 })], isFinal: true }),
        grade('a', 's2', { assignments: [mark('q1', { isMissing: true })], isFinal: true }),
      ])).ready).toBe(false);
      expect((await run(['s1', 's2', 's3'], full())).ready).toBe(false);
    });
  });

  it('names each classroom from its row, leaving out names the row lacks', async () => {
    const { svc } = make({
      sections: [
        { ...section('a'), sectionName: 'Class 5 A', sectionNumber: '001', courseId: 'c-1', courseName: 'Mathematics', courseCode: 'MATH-5', primaryTeacherId: 'st-1', primaryTeacherName: 'Teacher One' },
        { ...section('b'), sectionNumber: '002', courseId: 'c-2', primaryTeacherId: 'st-2', primaryTeacherName: '' },
      ],
    });
    const out = await svc.summary({ schoolId: 's', date: '2026-12-04' }, ctx);
    expect(out.items[0]).toMatchObject({
      sectionName: 'Class 5 A', sectionNumber: '001', courseId: 'c-1', courseName: 'Mathematics', courseCode: 'MATH-5', primaryTeacherId: 'st-1', primaryTeacherName: 'Teacher One',
    });
    expect(Object.keys(out.items[1]).sort()).toEqual(['attendance', 'courseId', 'gradebook', 'primaryTeacherId', 'sectionId', 'sectionNumber', 'studentCount']);
  });

  it('passes on the classroom\'s daily-register setting, and leaves it out when never set', async () => {
    const { svc } = make({ sections: [{ ...section('a'), keepsDailyRegister: true }, { ...section('b'), keepsDailyRegister: false }, section('c')] });
    const out = await svc.summary({ schoolId: 's', date: '2026-12-04' }, ctx);
    expect(out.items.map((i) => i.keepsDailyRegister)).toEqual([true, false, undefined]);
    expect(out.items[2]).not.toHaveProperty('keepsDailyRegister');
  });

  describe('include=expected', () => {
    const rooms = { sections: [{ ...section('a'), keepsDailyRegister: true }, section('b')] };
    const query = { schoolId: 's', date: '2026-12-04', include: 'expected' };
    const flags = async (made: ReturnType<typeof make>) => (await made.svc.summary(query, ctx)).items.map((i) => i.expected);

    it('marks the register classrooms of the whole school, also for a teacher who has none', async () => {
      expect(await flags(make(rooms))).toEqual([true, false]);
      expect(await flags(make(rooms, { type: 'sections', sectionIds: ['b'], studentIds: [] }))).toEqual([false]);
    });

    it('follows the mode, and owes nothing on a day off', async () => {
      const every = make(rooms);
      every.policy.resolveEffectivePolicy.mockResolvedValue({ effectiveMode: 'per_section_granular' });
      expect(await flags(every)).toEqual([true, true]);
      expect(await flags(make(rooms, undefined, jest.fn().mockResolvedValue({ days: [{ date: '2026-12-04', isInstructionalDay: false }] })))).toEqual([false, false]);
    });

    it('is left out when the day, the school week or the policy cannot be read', async () => {
      const noDay = make(rooms, undefined, jest.fn().mockRejectedValue(new Error('down')));
      const noWeek = make(rooms);
      noWeek.calendar.schoolWeek.mockRejectedValue(new Error('down'));
      const noPolicy = make(rooms);
      noPolicy.policy.resolveEffectivePolicy.mockRejectedValue(new Error('down'));
      for (const made of [noDay, noWeek, noPolicy]) expect(await flags(made)).toEqual([undefined, undefined]);
    });

    it('reads nothing extra unless asked', async () => {
      const made = make(rooms);
      await made.svc.summary({ schoolId: 's', date: '2026-12-04' }, ctx);
      expect(made.calendar.schoolWeek).not.toHaveBeenCalled();
      expect(made.policy.resolveEffectivePolicy).not.toHaveBeenCalled();
    });
  });

  it('says whether the day is a school day from a one-day calendar read, and null when that read fails', async () => {
    const yes = make(data);
    expect((await yes.svc.summary({ schoolId: 's', academicYearId: 'ay-1', date: '2026-12-04' }, ctx)).isSchoolDay).toBe(true);
    expect(yes.calendar.range).toHaveBeenCalledWith('s', { academicYearId: 'ay-1', from: '2026-12-04', to: '2026-12-04' }, ctx);

    const holiday = make(data, undefined, jest.fn().mockResolvedValue({ days: [{ date: '2026-12-04', isInstructionalDay: false, reason: 'holiday' }] }));
    expect((await holiday.svc.summary({ schoolId: 's', date: '2026-12-04' }, ctx)).isSchoolDay).toBe(false);

    const down = make(data, undefined, jest.fn().mockRejectedValue(new Error('identity unavailable')));
    const out = await down.svc.summary({ schoolId: 's', termId: 'term-1', date: '2026-12-04' }, ctx);
    expect(out.isSchoolDay).toBeNull();
    expect(out.items).toHaveLength(3);
  });

  it('dayState', () => {
    expect([dayState(0, 0), dayState(3, 0), dayState(3, 1), dayState(3, 3)]).toEqual(['empty', 'not_started', 'in_progress', 'complete']);
  });
});
