/**
 * Phone Today and lists (#1611 T-1, #1612): the attendance overview says which
 * policy is in force, marks the classrooms due under it, and counts present
 * students per classroom and recorded students per grade.
 */
import { describe, expect, it, jest, afterAll } from '@jest/globals';
import { attendanceOverviewResponseSchema, PLATFORM_ATTENDANCE_COUNTING_POLICY } from '@aibrains/shared-types';
import { AttendanceService } from './attendance.service';

const ctx = { tenantId: 'ten-1', userId: 'u-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
const DATE = '2026-11-17';

describe('expected classrooms follow the attendance mode (acadRegisterSections off)', () => {
  const svc = () => new AttendanceService({} as never, {} as never, {} as never, {} as never) as any;
  const completion = (designated = true) => ({
    totalSections: 3, sectionsWithAttendance: 1,
    sections: [
      { sectionId: 'home', isComplete: true, meetsToday: true, ...(designated && { keepsDailyRegister: true }) },
      { sectionId: 'math', isComplete: false, meetsToday: true },
      { sectionId: 'art', isComplete: false, meetsToday: false },
    ],
  });
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadRegisterSections: 'off' } });
  afterAll(() => { delete process.env.CORE_FLAGS_JSON; });

  it('daily_presence: only the register classroom is due; the subject classrooms are not; totals unchanged', async () => {
    const c = completion();
    await svc().applyRegisterPolicy(c, { isInstructionalDay: true }, 't', 'daily_presence');
    expect(c.sections.map((s: any) => s.expected)).toEqual([true, false, false]);
    expect(c).toMatchObject({ totalSections: 3, sectionsWithAttendance: 1 });
  });

  it('daily_presence with no designated classroom: every meeting classroom is due', async () => {
    const c = completion(false);
    await svc().applyRegisterPolicy(c, { isInstructionalDay: true }, 't', 'daily_presence');
    expect(c.sections.map((s: any) => s.expected)).toEqual([true, true, false]);
  });

  it('per_section_granular: every meeting classroom is due, designated or not', async () => {
    const c = completion();
    await svc().applyRegisterPolicy(c, {}, 't', 'per_section_granular');
    expect(c.sections.map((s: any) => s.expected)).toEqual([true, true, false]);
  });

  it('a non-instructional day: no classroom is due, timetable or not', async () => {
    const c = { totalSections: 1, sectionsWithAttendance: 0, sections: [{ sectionId: 'x', isComplete: false }] as any[] };
    await svc().applyRegisterPolicy(c, { isInstructionalDay: false }, 't', 'per_section_granular');
    expect(c.sections[0].expected).toBe(false);
  });

  it('an unknown mode leaves expected out; unreadable classrooms are left alone', async () => {
    const c = completion();
    await svc().applyRegisterPolicy(c, { isInstructionalDay: true }, 't', undefined);
    expect(c.sections.map((s: any) => s.expected)).toEqual([undefined, undefined, undefined]);
    const unavailable = { ...completion(), unavailable: true };
    await svc().applyRegisterPolicy(unavailable, {}, 't', 'daily_presence');
    expect(unavailable.sections.map((s: any) => s.expected)).toEqual([undefined, undefined, undefined]);
  });
});

describe('the resolved attendance mode', () => {
  it('comes from the resolver once per school per minute; no resolver means no mode', async () => {
    const resolver = { resolveEffectivePolicy: jest.fn<any>().mockResolvedValue({ effectiveMode: 'daily_presence', countingPolicy: PLATFORM_ATTENDANCE_COUNTING_POLICY }) };
    const svc = new AttendanceService({} as never, {} as never, {} as never, {} as never, resolver as never) as any;
    await expect(svc.resolvedPolicy('sch', ctx)).resolves.toMatchObject({ mode: 'daily_presence' });
    await expect(svc.countingPolicy('sch', ctx)).resolves.toBe(PLATFORM_ATTENDANCE_COUNTING_POLICY);
    expect(resolver.resolveEffectivePolicy).toHaveBeenCalledTimes(1);
    const bare = new AttendanceService({} as never, {} as never, {} as never, {} as never) as any;
    await expect(bare.resolvedPolicy('sch', ctx)).resolves.toEqual({ policy: PLATFORM_ATTENDANCE_COUNTING_POLICY });
  });
});

describe('sectionCompletion presentCount (#1612)', () => {
  function build(sections: any[], dayRecords: any[], rosters: Record<string, any[]>) {
    const queryGSI = jest.fn<any>((_c: any, index: string, _pk: string, sk: string) => {
      if (sk === 'SECTION#') return Promise.resolve({ items: sections });
      if (sk === 'SEC_ATTEND#') return Promise.resolve({ items: dayRecords });
      const sectionId = sk.split('#')[1];
      return Promise.resolve({ items: (rosters[sectionId] ?? []).map((s) => (typeof s === 'string' ? { studentId: s, isActive: true } : s)) });
    });
    const ddb = { queryGSI, batchGetItems: jest.fn<any>().mockResolvedValue([]) };
    const scope = { isSectionInScope: () => true };
    return new AttendanceService(ddb as never, {} as never, {} as never, scope as never) as any;
  }
  const rec = (studentId: string, sectionId: string, status: string) => ({ studentId, sectionId, status });

  it('counts rostered students recorded as attending; absent and excused are not present', async () => {
    const svc = build(
      [{ sectionId: 'a', courseId: 'c1', isActive: true, sectionNumber: 'A', courseName: 'Class 7' }],
      [rec('s1', 'a', 'present'), rec('s2', 'a', 'late'), rec('s3', 'a', 'absent'), rec('s4', 'a', 'excused'), rec('x', 'a', 'present'), rec('s5', 'b', 'present')],
      { a: ['s1', 's2', 's3', 's4', 's5'] },
    );
    const out = await svc.sectionCompletion({}, ctx, 'sch', 'ay', DATE, { type: 'school' });
    expect(out.sections[0]).toMatchObject({ studentCount: 5, recordedCount: 4, presentCount: 2, isComplete: false });
  });

  it('#1724: counts the roster on the date: a student withdrawn that day counts, one gone before or joining later does not', async () => {
    const svc = build(
      [{ sectionId: 'a', courseId: 'c1', isActive: true, sectionNumber: 'A', courseName: 'Class 7' }],
      [],
      { a: ['s1',
        { studentId: 'w-today', isActive: false, endDate: DATE, dropReason: 'withdrawn' },
        { studentId: 'w-before', isActive: false, endDate: '2000-01-01', dropReason: 'withdrawn' },
        { studentId: 'joins-later', isActive: true, beginDate: '2999-01-01' }] },
    );
    const out = await svc.sectionCompletion({}, ctx, 'sch', 'ay', DATE, { type: 'school' });
    expect(out.sections[0].studentCount).toBe(2);
  });

  it('meets today follows the date\'s calendar row, not the week as it is now', async () => {
    const daily = (row: { isInstructionalDay: boolean } | null, week: number[]) => {
      const svc = build([{ sectionId: 'a', courseId: 'c1', isActive: true, classPeriodId: 'p1' }], [], {});
      svc.schoolCalendar = { schoolWeek: async () => week };
      svc.identityClient = { getCalendarDate: async () => row };
      return svc.sectionCompletion({}, ctx, 'sch', 'ay', DATE, { type: 'school' }).then((out: any) => out.sections[0].meetsToday);
    };
    // DATE is a Tuesday.
    await expect(daily({ isInstructionalDay: false }, [1, 2, 3, 4, 5])).resolves.toBe(false);
    await expect(daily({ isInstructionalDay: true }, [3, 4])).resolves.toBe(true);
    await expect(daily(null, [3, 4])).resolves.toBe(false);
  });

  it('an empty school: no classrooms, zero totals, no error', async () => {
    const out = await build([], [], {}).sectionCompletion({}, ctx, 'sch', 'ay', DATE, { type: 'school' });
    expect(out).toEqual({ totalSections: 0, sectionsWithAttendance: 0, sections: [] });
  });
});

describe('todaySummary.byGradeLevel recordedCount (#1612)', () => {
  function build(records: any[], enrollments: any[]) {
    const queryGSI = jest.fn<any>((_c: any, _i: string, _pk: string, sk: string) =>
      Promise.resolve({ items: sk === 'SCH_ATTEND#' ? records : enrollments }));
    const ddb = { getClient: jest.fn<any>().mockResolvedValue({}), queryGSI };
    const scope = { resolveScope: jest.fn<any>().mockResolvedValue({ type: 'school' }), filterByStudentScope: (_s: any, rows: any[]) => rows };
    return new AttendanceService(ddb as never, {} as never, {} as never, scope as never) as any;
  }
  const enrolled = (studentId: string, gradeLevel: string) => ({ studentId, gradeLevel, status: 'enrolled' });

  it('a grade with marks counts its recorded students; a grade with none says 0, not missing', async () => {
    const out = await build(
      [{ studentId: 'a', status: 'present' }, { studentId: 'b', status: 'absent' }],
      [enrolled('a', '7'), enrolled('b', '7'), enrolled('c', '7'), enrolled('d', '8')],
    ).getDailyAttendanceSummary('sch', DATE, ctx, 'ay');
    expect(out.byGradeLevel).toEqual({
      '7': { total: 3, present: 1, absent: 1, rate: 33.33, recordedCount: 2 },
      '8': { total: 1, present: 0, absent: 0, rate: 0, recordedCount: 0 },
    });
  });
});

describe('overview contract', () => {
  it('accepts effectiveMode, presentCount and recordedCount, all optional', () => {
    const summary = { date: DATE, schoolId: '00000000-0000-4000-8000-000000000001', totalStudents: 0, present: 0, absent: 0, late: 0, excused: 0, halfDay: 0, attendanceRate: 0 };
    const overview = {
      todaySummary: { ...summary, totalRecorded: 0, byGradeLevel: { '7': { total: 0, present: 0, absent: 0, rate: 0, recordedCount: 0 } } },
      sectionCompletion: {
        totalSections: 1, sectionsWithAttendance: 0,
        sections: [{ sectionId: 's', sectionNumber: 'A', courseName: 'Class 7', studentCount: 0, recordedCount: 0, presentCount: 0, isComplete: false, expected: true }],
      },
      trend: [],
      periodAverages: { last7Days: 0, last30Days: 0, academicYear: 0 },
      atRiskStudents: [],
      totalAtRiskCount: 0,
      absenceBreakdown: { unexcused: 0, excused: 0, late: 0, halfDay: 0, remote: 0 },
      dayOfWeekPattern: {},
      effectiveMode: 'daily_presence',
    };
    expect(attendanceOverviewResponseSchema.parse(overview)).toEqual(overview);
    expect(() => attendanceOverviewResponseSchema.parse({ ...overview, effectiveMode: 'per_period' })).toThrow();
  });
});

describe('attendance overview missing date and academicYearId (#1614)', () => {
  function buildOverviewService(timeZone: string | null = 'Asia/Kathmandu') {
    const queryGSI = jest.fn<any>().mockResolvedValue({ items: [], hasMore: false });
    const ddb = {
      getClient: jest.fn<any>().mockResolvedValue({}),
      queryGSI,
      batchGetItems: jest.fn<any>().mockResolvedValue([]),
    };
    const identity = {
      getTenantTimezone: jest.fn<any>().mockResolvedValue(timeZone),
      getCurrentAcademicYear: jest.fn<any>().mockResolvedValue(null),
    };
    const scope = {
      resolveScope: jest.fn<any>().mockResolvedValue({ type: 'school' }),
      filterByStudentScope: (_s: any, rows: any[]) => rows,
      isSectionInScope: () => true,
    };
    const svc = new AttendanceService(ddb as never, {} as never, identity as never, scope as never) as any;
    return { svc, queryGSI, identity };
  }

  it('defaults missing or empty date to the school local today via localIsoDate(tz)', async () => {
    const { svc, identity } = buildOverviewService('Asia/Kathmandu');
    const overviewEmpty = await svc.getAttendanceOverview('sch-1', 'ay-1', '', ctx);
    expect(identity.getTenantTimezone).toHaveBeenCalledTimes(1);
    expect(overviewEmpty.todaySummary.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const overviewUndef = await svc.getAttendanceOverview('sch-1', 'ay-1', undefined, ctx);
    expect(overviewUndef.todaySummary.date).toBe(overviewEmpty.todaySummary.date);
  });

  it('omits :yearId filter when academicYearId is missing in sectionCompletion', async () => {
    const { svc, queryGSI } = buildOverviewService();
    const out = await svc.sectionCompletion({}, ctx, 'sch-1', undefined, DATE, { type: 'school' });

    expect(out.unavailable).toBeUndefined();
    const sectionCall = queryGSI.mock.calls.find((c: any[]) => c[3] === 'SECTION#');
    expect(sectionCall).toBeDefined();
    const filterExpr = sectionCall![5] as string;
    const exprValues = sectionCall![6] as Record<string, unknown>;
    expect(filterExpr).toBe('entityType = :entityType');
    expect(exprValues).toEqual({ ':entityType': 'SECTION' });
    expect(Object.values(exprValues)).not.toContain(undefined);
  });

  it('succeeds when both date and academicYearId are omitted', async () => {
    const { svc, queryGSI } = buildOverviewService('America/New_York');
    const overview = await svc.getAttendanceOverview('sch-1', undefined, undefined, ctx);

    expect(overview.todaySummary.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(overview.sectionCompletion.unavailable).toBeUndefined();
    // Verify no GSI query received undefined in ExpressionAttributeValues or ENROLLMENT#undefined#
    for (const call of queryGSI.mock.calls) {
      const sk = call[3] as string;
      const values = call[6] as Record<string, unknown> | undefined;
      expect(sk).not.toContain('undefined');
      if (values) {
        expect(Object.values(values)).not.toContain(undefined);
      }
    }
  });
});
