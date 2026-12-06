/**
 * Unit tests for A1 (edforge#1615): opt-in `sections` and `attendanceRate`
 * enrichment on `GET /academics/students`.
 *
 * Covers:
 *   - Existing response compatibility (no `include` -> identical shape, 0 extra reads)
 *   - Empty tenant (0 students / 0 sections / 0 attendance -> empty arrays & nulls, 0 errors)
 *   - Zero N+1 DDB reads for sections (2 school-wide GSI1 reads) and attendance (1 GSI3/date)
 *   - `daily_presence` vs `per_section_granular` policy parity with `getStudentTrends`
 *   - School-timezone day boundary (`Asia/Kathmandu` UTC+5:45 & `America/New_York` UTC-4)
 *   - Teacher `DataScopeService` scoping (sections + students) & ABAC sub-resource guards
 *   - Controller validation for `include`, `startDate`, `endDate`
 */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PLATFORM_ATTENDANCE_COUNTING_POLICY, type AttendanceCountingPolicy } from '@aibrains/shared-types';
import { StudentsService } from './students.service';
import { StudentsController } from './students.controller';
import { AttendanceService, computeStudentAttendanceRate } from '../attendance/attendance.service';

const TENANT_ID = '11111111-1111-1111-1111-111111111111';
const SCHOOL_ID = '22222222-2222-2222-2222-222222222222';
const YEAR_ID = '33333333-3333-3333-3333-333333333333';
const TERM_ID = '44444444-4444-4444-4444-444444444444';

const adminCtx = {
  tenantId: TENANT_ID,
  userId: 'admin-1',
  jwtToken: 'jwt',
  role: 'TenantAdmin',
  email: 'admin@example.com',
} as any;

const teacherCtx = {
  tenantId: TENANT_ID,
  userId: 'teacher-1',
  jwtToken: 'jwt',
  role: 'StandardUser',
  email: 'teacher@example.com',
} as any;

function makeStudent(id: string, first: string, last: string, grade = '5') {
  return {
    studentId: id,
    tenantId: TENANT_ID,
    schoolId: SCHOOL_ID,
    entityKey: `STUDENT#${id}`,
    entityType: 'STUDENT',
    firstName: first,
    lastName: last,
    currentGradeLevel: grade,
    status: 'active',
    guardians: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    version: 1,
  };
}

function makeSection(
  sectionId: string,
  sectionNumber: string,
  courseId: string,
  opts: { sectionName?: string; courseName?: string; academicYearId?: string; isActive?: boolean } = {},
) {
  return {
    entityType: 'SECTION',
    sectionId,
    sectionNumber,
    courseId,
    schoolId: SCHOOL_ID,
    academicYearId: opts.academicYearId ?? YEAR_ID,
    sectionName: opts.sectionName,
    courseName: opts.courseName,
    isActive: opts.isActive ?? true,
  };
}

function makeEnrollment(studentId: string, sectionId: string, isActive = true) {
  return {
    entityType: 'SEC_ENROLL',
    studentId,
    sectionId,
    schoolId: SCHOOL_ID,
    academicYearId: YEAR_ID,
    isActive,
  };
}

function makeAttendance(studentId: string, date: string, status: string, academicYearId = YEAR_ID) {
  return {
    entityType: 'SCH_ATTENDANCE',
    studentId,
    schoolId: SCHOOL_ID,
    date,
    status,
    academicYearId,
  };
}

interface HarnessOptions {
  students?: any[];
  sections?: any[];
  secEnrollments?: any[];
  attendanceByDate?: Record<string, any[]>;
  failDates?: string[];
  scope?: any;
  permissions?: Record<string, boolean>;
  policy?: { mode: 'daily_presence' | 'per_section_granular'; countingPolicy?: AttendanceCountingPolicy };
  timeZone?: string | null;
  academicYear?: { yearId: string; startDate: string; endDate: string } | null;
  gradingPeriods?: Array<{ termId: string; name: string; startDate: string; endDate: string }>;
}

function buildHarness(opts: HarnessOptions = {}) {
  const queryGSI = jest.fn(async (_client: any, index: string, pk: string, skPrefix: string, _op: string, filter?: string, values?: Record<string, any>) => {
    if (index === 'GSI1' && skPrefix === 'STUDENT#') {
      return { items: opts.students ?? [], hasMore: false, lastEvaluatedKey: undefined };
    }
    if (index === 'GSI1' && skPrefix === 'SECTION#') {
      let items = (opts.sections ?? []).filter((s) => s.isActive !== false);
      if (filter?.includes('academicYearId = :year') && values?.[':year']) {
        items = items.filter((s) => s.academicYearId === values[':year']);
      }
      return { items, hasMore: false, lastEvaluatedKey: undefined };
    }
    if (index === 'GSI1' && skPrefix === 'SEC_ENROLL#') {
      const items = (opts.secEnrollments ?? []).filter((e) => e.isActive !== false);
      return { items, hasMore: false, lastEvaluatedKey: undefined };
    }
    if (index === 'GSI3' && skPrefix === 'SCH_ATTEND#') {
      const date = String(pk).split('#').pop()!;
      if (opts.failDates?.includes(date)) throw new Error('throttled');
      return { items: opts.attendanceByDate?.[date] ?? [], hasMore: false, lastEvaluatedKey: undefined };
    }
    return { items: [], hasMore: false, lastEvaluatedKey: undefined };
  });

  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI,
    getItem: jest.fn(async (_c: any, _t: string, key: string) =>
      (opts.students ?? []).find((s) => key.endsWith(s.studentId)) ?? null,
    ),
  };

  const scope = opts.scope ?? { type: 'school', schoolId: SCHOOL_ID, role: 'TenantAdmin' };
  const dataScope: any = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    resolveLinkedScope: jest.fn().mockResolvedValue(scope),
    isSectionInScope: (s: any, sectionId: string) =>
      s.type === 'school' ? true : s.type === 'section' ? Boolean(s.sectionIds?.includes(sectionId)) : false,
    filterByStudentScope: (s: any, items: any[]) =>
      s.type === 'school' ? items : items.filter((i) => s.studentIds?.includes(i.studentId)),
  };

  const identityClient: any = {
    checkPermission: jest.fn(async (_uid: string, resource: string, action: string) => {
      const key = `${resource}:${action}`;
      const allowed = opts.permissions ? opts.permissions[key] ?? false : true;
      return { allowed };
    }),
    getTenantTimezone: jest.fn().mockResolvedValue(opts.timeZone ?? 'UTC'),
    getAcademicYear: jest.fn().mockResolvedValue(opts.academicYear ?? null),
    getGradingPeriods: jest.fn().mockResolvedValue(opts.gradingPeriods ?? []),
    getSchool: jest.fn().mockResolvedValue({ enabledGradeLevels: [] }),
  };

  const policyResolver: any = opts.policy
    ? {
        resolveEffectivePolicy: jest.fn().mockResolvedValue({
          schoolId: SCHOOL_ID,
          effectiveMode: opts.policy.mode,
          modeSource: 'school',
          countingPolicy: opts.policy.countingPolicy ?? PLATFORM_ATTENDANCE_COUNTING_POLICY,
          countingSource: 'archetype',
        }),
      }
    : undefined;

  const attendanceService = new (AttendanceService as any)(
    ddb,
    {},
    identityClient,
    dataScope,
    policyResolver,
  ) as AttendanceService;

  const studentsService = new (StudentsService as any)(
    ddb,
    {},
    identityClient,
    {},
    dataScope,
    {},
    attendanceService,
    {},
    {},
  ) as StudentsService;

  return { studentsService, attendanceService, queryGSI, identityClient, dataScope };
}

describe('GET /academics/students opt-in enrichments (edforge#1615)', () => {
  it('existing response compatibility: omitting include adds no keys and runs 0 extra queries', async () => {
    const s1 = makeStudent('00000000-0000-0000-0000-000000000001', 'Asha', 'Tamang');
    const { studentsService, queryGSI, identityClient } = buildHarness({
      students: [s1],
      sections: [makeSection('sec-1', '001', 'course-1', { sectionName: 'Math A' })],
      secEnrollments: [makeEnrollment(s1.studentId, 'sec-1')],
    });

    const res = await studentsService.listStudents(SCHOOL_ID, adminCtx, 50);
    expect(res.items).toHaveLength(1);
    expect(res.items[0].sections).toBeUndefined();
    expect(res.items[0].attendanceRate).toBeUndefined();
    expect(queryGSI).toHaveBeenCalledTimes(1);
    expect(queryGSI.mock.calls[0][3]).toBe('STUDENT#');
    expect(identityClient.checkPermission).not.toHaveBeenCalled();
  });

  it('empty tenant: returns empty array with 0 section/attendance reads and no errors', async () => {
    const { studentsService, queryGSI } = buildHarness({ students: [] });

    const res = await studentsService.listStudents(
      SCHOOL_ID,
      adminCtx,
      50,
      undefined,
      { sort: 'name' },
      { include: ['sections', 'attendanceRate'], academicYearId: YEAR_ID, termId: TERM_ID },
    );

    expect(res.items).toEqual([]);
    expect(res.total).toBe(0);
    expect(res.hasMore).toBe(false);
    // Only the student GSI1 query ran — zero SECTION#, SEC_ENROLL#, or SCH_ATTEND# queries
    expect(queryGSI).toHaveBeenCalledTimes(1);
    expect(queryGSI.mock.calls[0][3]).toBe('STUDENT#');
  });

  it('students with zero sections and zero attendance receive empty array and null rate (no errors)', async () => {
    const s1 = makeStudent('00000000-0000-0000-0000-000000000001', 'Asha', 'Tamang');
    const { studentsService } = buildHarness({
      students: [s1],
      sections: [],
      secEnrollments: [],
      attendanceByDate: {},
    });

    const res = await studentsService.listStudents(
      SCHOOL_ID,
      adminCtx,
      50,
      undefined,
      {},
      { include: ['sections', 'attendanceRate'], startDate: '2026-06-10', endDate: '2026-06-12' },
    );

    expect(res.items).toHaveLength(1);
    expect(res.items[0].sections).toEqual([]);
    expect(res.items[0].attendanceRate).toEqual({
      studentId: s1.studentId,
      presentDays: 0,
      recordedDays: 0,
      rate: null,
    });
  });

  it('include=sections uses exactly 2 school-wide GSI1 reads regardless of student or section count (zero N+1)', async () => {
    const students = Array.from({ length: 25 }, (_, i) =>
      makeStudent(`00000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}`, `Student${i}`, 'Test'),
    );
    const sections = Array.from({ length: 12 }, (_, i) =>
      makeSection(
        `10000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}`,
        String(i + 1).padStart(3, '0'),
        `20000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}`,
        { sectionName: `Class ${String(i + 1).padStart(2, '0')}` },
      ),
    );
    // Add an out-of-year section that must be filtered out by academicYearId
    sections.push(
      makeSection('10000000-0000-0000-0000-000000000099', '099', '20000000-0000-0000-0000-000000000099', {
        sectionName: 'Prior Year Class',
        academicYearId: '99999999-9999-9999-9999-999999999999',
      }),
    );
    const secEnrollments = [
      makeEnrollment(students[0].studentId, sections[1].sectionId),
      makeEnrollment(students[0].studentId, sections[0].sectionId),
      makeEnrollment(students[0].studentId, sections[12].sectionId), // prior year
      makeEnrollment(students[1].studentId, sections[2].sectionId),
    ];

    const { studentsService, queryGSI } = buildHarness({ students, sections, secEnrollments });

    const res = await studentsService.listStudents(
      SCHOOL_ID,
      adminCtx,
      50,
      undefined,
      {},
      { include: ['sections'], academicYearId: YEAR_ID },
    );

    const sectionReads = queryGSI.mock.calls.filter((c) => c[3] === 'SECTION#');
    const enrollReads = queryGSI.mock.calls.filter((c) => c[3] === 'SEC_ENROLL#');
    expect(sectionReads).toHaveLength(1);
    expect(enrollReads).toHaveLength(1);

    expect(res.items[0].sections).toEqual([
      {
        sectionId: sections[0].sectionId,
        sectionName: 'Class 01',
        sectionNumber: '001',
        courseId: sections[0].courseId,
      },
      {
        sectionId: sections[1].sectionId,
        sectionName: 'Class 02',
        sectionNumber: '002',
        courseId: sections[1].courseId,
      },
    ]);
    expect(res.items[1].sections).toHaveLength(1);
    expect(res.items[2].sections).toEqual([]);
  });

  it('daily_presence vs per_section_granular: matches student-trends and enforces 1 mark/student/day under daily_presence', async () => {
    const s1 = '00000000-0000-0000-0000-000000000001';
    const s2 = '00000000-0000-0000-0000-000000000002';

    // Pure unit check on same-day collapse vs granular weighting
    const sameDayRecords = [
      { date: '2026-06-10', status: 'absent' as const },
      { date: '2026-06-10', status: 'present' as const },
      { date: '2026-06-11', status: 'absent' as const },
    ];
    expect(computeStudentAttendanceRate(s1, sameDayRecords, PLATFORM_ATTENDANCE_COUNTING_POLICY, 'daily_presence')).toEqual({
      studentId: s1,
      presentDays: 1,
      recordedDays: 2,
      rate: 50,
    });
    expect(computeStudentAttendanceRate(s1, sameDayRecords, PLATFORM_ATTENDANCE_COUNTING_POLICY, 'per_section_granular')).toEqual({
      studentId: s1,
      presentDays: 1,
      recordedDays: 3,
      rate: 33.3,
    });

    // End-to-end parity with getStudentTrends for canonical 1-row/day SCH_ATTEND# data
    const attendanceByDate = {
      '2026-06-10': [makeAttendance(s1, '2026-06-10', 'present'), makeAttendance(s2, '2026-06-10', 'half_day')],
      '2026-06-11': [makeAttendance(s1, '2026-06-11', 'absent'), makeAttendance(s2, '2026-06-11', 'excused')],
      '2026-06-12': [makeAttendance(s1, '2026-06-12', 'late'), makeAttendance(s2, '2026-06-12', 'present')],
    };

    for (const mode of ['daily_presence', 'per_section_granular'] as const) {
      const { studentsService, attendanceService } = buildHarness({
        students: [makeStudent(s1, 'Asha', 'Tamang'), makeStudent(s2, 'Bina', 'Rai')],
        attendanceByDate,
        policy: { mode },
      });

      const trends = await attendanceService.getStudentTrends(
        SCHOOL_ID,
        [s1, s2],
        '2026-06-10',
        '2026-06-12',
        adminCtx,
      );
      const list = await studentsService.listStudents(
        SCHOOL_ID,
        adminCtx,
        50,
        undefined,
        {},
        { include: ['attendanceRate'], startDate: '2026-06-10', endDate: '2026-06-12' },
      );

      // s1: present(1) + absent(0) + late(1) = 2 / 3 => 66.7%
      expect(list.items[0].attendanceRate).toEqual({
        studentId: s1,
        presentDays: 2,
        recordedDays: 3,
        rate: trends.trends[s1].rate,
      });
      // s2: half_day(0.5) + excused(0) + present(1) = 1.5 / 3 => 50%
      expect(list.items[1].attendanceRate).toEqual({
        studentId: s2,
        presentDays: 1.5,
        recordedDays: 3,
        rate: trends.trends[s2].rate,
      });
    }
  });

  it('honors countingPolicy excusedTreatment override (present_for_rate)', () => {
    const s1 = '00000000-0000-0000-0000-000000000001';
    const customPolicy: AttendanceCountingPolicy = {
      ...PLATFORM_ATTENDANCE_COUNTING_POLICY,
      excusedTreatment: 'present_for_rate',
    };
    const rate = computeStudentAttendanceRate(
      s1,
      [
        { date: '2026-06-10', status: 'present' },
        { date: '2026-06-11', status: 'excused' },
      ],
      customPolicy,
      'per_section_granular',
    );
    expect(rate).toEqual({ studentId: s1, presentDays: 2, recordedDays: 2, rate: 100 });
  });

  it('school-timezone day boundary: Asia/Kathmandu (UTC+5:45) and America/New_York (UTC-4) anchor window end to local date', async () => {
    const s1 = '00000000-0000-0000-0000-000000000001';
    // 2026-06-15T19:00:00Z is 2026-06-16 00:45 in Asia/Kathmandu (UTC+5:45)
    const kathmandu = buildHarness({
      timeZone: 'Asia/Kathmandu',
      gradingPeriods: [{ termId: TERM_ID, name: 'Term 1', startDate: '2026-06-14', endDate: '2026-06-30' }],
      attendanceByDate: {
        '2026-06-14': [makeAttendance(s1, '2026-06-14', 'present')],
        '2026-06-15': [makeAttendance(s1, '2026-06-15', 'absent')],
        '2026-06-16': [makeAttendance(s1, '2026-06-16', 'present')],
      },
    });
    const ktmRes = await kathmandu.attendanceService.getStudentRates(
      SCHOOL_ID,
      {
        studentIds: [s1],
        academicYearId: YEAR_ID,
        termId: TERM_ID,
        now: new Date('2026-06-15T19:00:00Z'),
      },
      adminCtx,
    );
    // Must include 2026-06-16 because it is already June 16 in Asia/Kathmandu
    expect(ktmRes.rates.get(s1)).toEqual({ studentId: s1, presentDays: 2, recordedDays: 3, rate: 66.7 });
    const ktmDates = kathmandu.queryGSI.mock.calls.map((c) => String(c[2]).split('#').pop());
    expect(ktmDates).toEqual(['2026-06-14', '2026-06-15', '2026-06-16']);

    // 2026-06-16T02:00:00Z is still 2026-06-15 22:00 in America/New_York (UTC-4)
    const ny = buildHarness({
      timeZone: 'America/New_York',
      academicYear: { yearId: YEAR_ID, startDate: '2026-06-14', endDate: '2026-06-30' },
      attendanceByDate: {
        '2026-06-14': [makeAttendance(s1, '2026-06-14', 'present')],
        '2026-06-15': [makeAttendance(s1, '2026-06-15', 'absent')],
        '2026-06-16': [makeAttendance(s1, '2026-06-16', 'present')],
      },
    });
    const nyRes = await ny.attendanceService.getStudentRates(
      SCHOOL_ID,
      {
        studentIds: [s1],
        academicYearId: YEAR_ID,
        now: new Date('2026-06-16T02:00:00Z'),
      },
      adminCtx,
    );
    // Must stop at 2026-06-15 in America/New_York (must NOT query UTC 2026-06-16)
    expect(nyRes.rates.get(s1)).toEqual({ studentId: s1, presentDays: 1, recordedDays: 2, rate: 50 });
    const nyDates = ny.queryGSI.mock.calls.map((c) => String(c[2]).split('#').pop());
    expect(nyDates).toEqual(['2026-06-14', '2026-06-15']);
  });

  it('teacher DataScopeService scoping: restricts students, sections, and attendance rates to teacher scope', async () => {
    const sIn = makeStudent('00000000-0000-0000-0000-000000000001', 'InScope', 'Student');
    const sOut = makeStudent('00000000-0000-0000-0000-000000000002', 'OutScope', 'Student');
    const secMine = makeSection('10000000-0000-0000-0000-000000000001', '001', '20000000-0000-0000-0000-000000000001', {
      sectionName: 'My Math Class',
    });
    const secOther = makeSection('10000000-0000-0000-0000-000000000002', '002', '20000000-0000-0000-0000-000000000002', {
      sectionName: 'Other Science Class',
    });

    const { studentsService } = buildHarness({
      students: [sIn, sOut],
      sections: [secMine, secOther],
      secEnrollments: [
        makeEnrollment(sIn.studentId, secMine.sectionId),
        makeEnrollment(sIn.studentId, secOther.sectionId), // another teacher's class for same student
        makeEnrollment(sOut.studentId, secOther.sectionId),
      ],
      attendanceByDate: {
        '2026-06-10': [
          makeAttendance(sIn.studentId, '2026-06-10', 'present'),
          makeAttendance(sOut.studentId, '2026-06-10', 'absent'),
        ],
      },
      scope: {
        type: 'section',
        schoolId: SCHOOL_ID,
        role: 'Teacher',
        sectionIds: [secMine.sectionId],
        studentIds: [sIn.studentId],
      },
      permissions: { 'scheduling:view': true, 'attendance:view': true },
    });

    const res = await studentsService.listStudents(
      SCHOOL_ID,
      teacherCtx,
      50,
      undefined,
      { sort: 'name' },
      {
        include: ['sections', 'attendanceRate'],
        academicYearId: YEAR_ID,
        startDate: '2026-06-10',
        endDate: '2026-06-10',
      },
    );

    expect(res.items.map((i) => i.studentId)).toEqual([sIn.studentId]);
    // Teacher only sees their own section for sIn, not secOther
    expect(res.items[0].sections).toEqual([
      {
        sectionId: secMine.sectionId,
        sectionName: 'My Math Class',
        sectionNumber: '001',
        courseId: secMine.courseId,
      },
    ]);
    expect(res.items[0].attendanceRate).toEqual({
      studentId: sIn.studentId,
      presentDays: 1,
      recordedDays: 1,
      rate: 100,
    });
  });

  it('denies include=attendanceRate when caller lacks attendance:view (e.g. Nurse)', async () => {
    const { studentsService, queryGSI } = buildHarness({
      students: [makeStudent('00000000-0000-0000-0000-000000000001', 'Asha', 'Tamang')],
      permissions: { 'attendance:view': false, 'scheduling:view': true },
    });

    await expect(
      studentsService.listStudents(
        SCHOOL_ID,
        teacherCtx,
        50,
        undefined,
        {},
        { include: ['attendanceRate'] },
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(queryGSI).not.toHaveBeenCalled();
  });

  it('surfaces partial: true when an attendance date read fails instead of silently lowering rates', async () => {
    const s1 = makeStudent('00000000-0000-0000-0000-000000000001', 'Asha', 'Tamang');
    const { studentsService } = buildHarness({
      students: [s1],
      attendanceByDate: { '2026-06-10': [makeAttendance(s1.studentId, '2026-06-10', 'present')] },
      failDates: ['2026-06-11'],
    });

    const res = await studentsService.listStudents(
      SCHOOL_ID,
      adminCtx,
      50,
      undefined,
      {},
      { include: ['attendanceRate'], startDate: '2026-06-10', endDate: '2026-06-11' },
    );

    expect(res.partial).toBe(true);
    expect(res.items[0].attendanceRate).toEqual({
      studentId: s1.studentId,
      presentDays: 1,
      recordedDays: 1,
      rate: 100,
    });
  });

  it('controller validates include tokens and date parameters cleanly', async () => {
    const listStudents = jest.fn().mockResolvedValue({ items: [], hasMore: false });
    const controller = new (StudentsController as any)({ listStudents }) as StudentsController;
    const req = { headers: { authorization: 'Bearer jwt' } } as any;

    await expect(
      controller.listStudents(
        SCHOOL_ID, '', '', '', '', '', '', undefined as any, '', 'sections,bogus',
        '', '', '', '', adminCtx, req,
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      controller.listStudents(
        SCHOOL_ID, '', '', '', '', '', '', undefined as any, '', 'attendanceRate',
        '', '', 'not-a-date', '', adminCtx, req,
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      controller.listStudents(
        SCHOOL_ID, '', '', '', '', '', '', undefined as any, '', 'attendanceRate',
        '', '', '2026-06-15', '2026-06-10', adminCtx, req,
      ),
    ).rejects.toThrow(BadRequestException);

    expect(listStudents).not.toHaveBeenCalled();

    await controller.listStudents(
      SCHOOL_ID, '50', '', '', '', '', '', 'name', 'true', 'sections, attendanceRate',
      YEAR_ID, TERM_ID, '2026-06-01', '2026-06-15', adminCtx, req,
    );
    expect(listStudents).toHaveBeenCalledWith(
      SCHOOL_ID,
      expect.objectContaining({ schoolId: SCHOOL_ID }),
      50,
      '',
      { gradeLevel: '', status: '', search: '', sort: 'name' },
      {
        linkedOnly: false,
        withTotal: true,
        include: ['sections', 'attendanceRate'],
        academicYearId: YEAR_ID,
        termId: TERM_ID,
        startDate: '2026-06-01',
        endDate: '2026-06-15',
      },
    );
  });

  it('rejects startDate..endDate > 366 days with 400 INVALID_DATE_RANGE in both controller and service (366 days allowed)', async () => {
    const listStudents = jest.fn().mockResolvedValue({ items: [], hasMore: false });
    const controller = new (StudentsController as any)({ listStudents }) as StudentsController;
    const req = { headers: { authorization: 'Bearer jwt' } } as any;

    // 367 inclusive days (leap year + 1 day) -> 400 INVALID_DATE_RANGE
    await expect(
      controller.listStudents(
        SCHOOL_ID, '50', '', '', '', '', '', undefined as any, '', 'attendanceRate',
        '', '', '2024-01-01', '2025-01-01', adminCtx, req,
      ),
    ).rejects.toMatchObject({ response: { code: 'INVALID_DATE_RANGE' } });
    expect(listStudents).not.toHaveBeenCalled();

    // Exact 366 inclusive days (full leap year) -> allowed
    await controller.listStudents(
      SCHOOL_ID, '50', '', '', '', '', '', undefined as any, '', 'attendanceRate',
      '', '', '2024-01-01', '2024-12-31', adminCtx, req,
    );
    expect(listStudents).toHaveBeenCalledTimes(1);

    // Defensive service guard in AttendanceService.getStudentRates (0 DDB reads)
    const { attendanceService, queryGSI } = buildHarness({});
    await expect(
      attendanceService.getStudentRates(
        SCHOOL_ID,
        { studentIds: ['00000000-0000-0000-0000-000000000001'], startDate: '2024-01-01', endDate: '2025-01-01' },
        adminCtx,
      ),
    ).rejects.toMatchObject({ response: { code: 'INVALID_DATE_RANGE' } });
    expect(queryGSI).not.toHaveBeenCalled();
  });

  it('paginated Page 2 reuses 60s enrichment caches with 0 extra DDB reads while preserving distinct teachers DataScopes', async () => {
    const s1 = makeStudent('00000000-0000-0000-0000-000000000001', 'Asha', 'Adhikari');
    const s2 = makeStudent('00000000-0000-0000-0000-000000000002', 'Bina', 'Basnet');
    const s3 = makeStudent('00000000-0000-0000-0000-000000000003', 'Chitra', 'Chhetri');
    const sec1 = makeSection('10000000-0000-0000-0000-000000000001', '001', '20000000-0000-0000-0000-000000000001', {
      sectionName: 'Math 1',
    });
    const sec2 = makeSection('10000000-0000-0000-0000-000000000002', '002', '20000000-0000-0000-0000-000000000002', {
      sectionName: 'Science 2',
    });

    const { studentsService, queryGSI, dataScope } = buildHarness({
      students: [s1, s2, s3],
      sections: [sec1, sec2],
      secEnrollments: [
        makeEnrollment(s1.studentId, sec1.sectionId),
        makeEnrollment(s1.studentId, sec2.sectionId),
        makeEnrollment(s2.studentId, sec2.sectionId),
        makeEnrollment(s3.studentId, sec1.sectionId),
      ],
      attendanceByDate: {
        '2026-06-10': [
          makeAttendance(s1.studentId, '2026-06-10', 'present'),
          makeAttendance(s2.studentId, '2026-06-10', 'absent'),
          makeAttendance(s3.studentId, '2026-06-10', 'present'),
        ],
        '2026-06-11': [
          makeAttendance(s1.studentId, '2026-06-11', 'present'),
          makeAttendance(s2.studentId, '2026-06-11', 'present'),
          makeAttendance(s3.studentId, '2026-06-11', 'absent'),
        ],
      },
      permissions: { 'scheduling:view': true, 'attendance:view': true },
    });

    const enrichOpts = {
      include: ['sections', 'attendanceRate'] as ('sections' | 'attendanceRate')[],
      academicYearId: YEAR_ID,
      startDate: '2026-06-10',
      endDate: '2026-06-11',
    };

    // Page 1 (admin): warms both caches (1 SECTION#, 1 SEC_ENROLL#, 2 SCH_ATTEND# reads)
    const page1 = await studentsService.listStudents(SCHOOL_ID, adminCtx, 2, undefined, { sort: 'name' }, enrichOpts);
    expect(page1.items.map((i) => i.studentId)).toEqual([s1.studentId, s2.studentId]);
    expect(page1.hasMore).toBe(true);
    expect(queryGSI.mock.calls.filter((c) => c[3] === 'SECTION#')).toHaveLength(1);
    expect(queryGSI.mock.calls.filter((c) => c[3] === 'SEC_ENROLL#')).toHaveLength(1);
    expect(queryGSI.mock.calls.filter((c) => c[3] === 'SCH_ATTEND#')).toHaveLength(2);

    // Page 2 (admin): reuses both caches with 0 additional enrichment DDB reads
    const page2 = await studentsService.listStudents(SCHOOL_ID, adminCtx, 2, page1.lastEvaluatedKey, { sort: 'name' }, enrichOpts);
    expect(page2.items.map((i) => i.studentId)).toEqual([s3.studentId]);
    expect(page2.items[0].sections).toEqual([
      { sectionId: sec1.sectionId, sectionName: 'Math 1', sectionNumber: '001', courseId: sec1.courseId },
    ]);
    expect(page2.items[0].attendanceRate).toEqual({
      studentId: s3.studentId,
      presentDays: 1,
      recordedDays: 2,
      rate: 50,
    });
    expect(queryGSI.mock.calls.filter((c) => c[3] === 'SECTION#')).toHaveLength(1);
    expect(queryGSI.mock.calls.filter((c) => c[3] === 'SEC_ENROLL#')).toHaveLength(1);
    expect(queryGSI.mock.calls.filter((c) => c[3] === 'SCH_ATTEND#')).toHaveLength(2);

    // Teacher A (only sec1 / s1) and Teacher B (only sec2 / s2) share the warm caches
    // with 0 extra enrichment DDB reads, while DataScope isolation stays strict.
    dataScope.resolveScope.mockResolvedValueOnce({
      type: 'section',
      schoolId: SCHOOL_ID,
      role: 'Teacher',
      sectionIds: [sec1.sectionId],
      studentIds: [s1.studentId],
    });
    const teacherARes = await studentsService.listStudents(
      SCHOOL_ID,
      { ...teacherCtx, userId: 'teacher-a' },
      50,
      undefined,
      { sort: 'name' },
      enrichOpts,
    );
    expect(teacherARes.items.map((i) => i.studentId)).toEqual([s1.studentId]);
    expect(teacherARes.items[0].sections?.map((s) => s.sectionId)).toEqual([sec1.sectionId]);
    expect(teacherARes.items[0].attendanceRate).toEqual({ studentId: s1.studentId, presentDays: 2, recordedDays: 2, rate: 100 });

    dataScope.resolveScope.mockResolvedValueOnce({
      type: 'section',
      schoolId: SCHOOL_ID,
      role: 'Teacher',
      sectionIds: [sec2.sectionId],
      studentIds: [s2.studentId],
    });
    const teacherBRes = await studentsService.listStudents(
      SCHOOL_ID,
      { ...teacherCtx, userId: 'teacher-b' },
      50,
      undefined,
      { sort: 'name' },
      enrichOpts,
    );
    expect(teacherBRes.items.map((i) => i.studentId)).toEqual([s2.studentId]);
    expect(teacherBRes.items[0].sections?.map((s) => s.sectionId)).toEqual([sec2.sectionId]);
    expect(teacherBRes.items[0].attendanceRate).toEqual({ studentId: s2.studentId, presentDays: 1, recordedDays: 2, rate: 50 });

    // Still strictly 1 SECTION#, 1 SEC_ENROLL#, and 2 SCH_ATTEND# DDB reads total across all 4 calls!
    expect(queryGSI.mock.calls.filter((c) => c[3] === 'SECTION#')).toHaveLength(1);
    expect(queryGSI.mock.calls.filter((c) => c[3] === 'SEC_ENROLL#')).toHaveLength(1);
    expect(queryGSI.mock.calls.filter((c) => c[3] === 'SCH_ATTEND#')).toHaveLength(2);
  });

  it('partial/failed attendance date reads are NOT cached so a subsequent retry queries DDB and recovers', async () => {
    const s1 = makeStudent('00000000-0000-0000-0000-000000000001', 'Asha', 'Tamang');
    const failDates = ['2026-06-11'];
    const { studentsService, queryGSI } = buildHarness({
      students: [s1],
      attendanceByDate: {
        '2026-06-10': [makeAttendance(s1.studentId, '2026-06-10', 'present')],
        '2026-06-11': [makeAttendance(s1.studentId, '2026-06-11', 'absent')],
      },
      failDates,
    });

    // First call hits transient failure on 2026-06-11 -> partial: true, NOT cached
    const first = await studentsService.listStudents(
      SCHOOL_ID,
      adminCtx,
      50,
      undefined,
      {},
      { include: ['attendanceRate'], startDate: '2026-06-10', endDate: '2026-06-11' },
    );
    expect(first.partial).toBe(true);
    expect(first.items[0].attendanceRate).toEqual({ studentId: s1.studentId, presentDays: 1, recordedDays: 1, rate: 100 });
    expect(queryGSI.mock.calls.filter((c) => c[3] === 'SCH_ATTEND#')).toHaveLength(2);

    // Transient failure resolves -> second call MUST query DDB again and return complete 2-day rate
    failDates.length = 0;
    const second = await studentsService.listStudents(
      SCHOOL_ID,
      adminCtx,
      50,
      undefined,
      {},
      { include: ['attendanceRate'], startDate: '2026-06-10', endDate: '2026-06-11' },
    );
    expect(second.partial).toBeUndefined();
    expect(second.items[0].attendanceRate).toEqual({ studentId: s1.studentId, presentDays: 1, recordedDays: 2, rate: 50 });
    expect(queryGSI.mock.calls.filter((c) => c[3] === 'SCH_ATTEND#')).toHaveLength(4);

    // Third call hits the now-complete cache -> 0 additional SCH_ATTEND# reads
    const third = await studentsService.listStudents(
      SCHOOL_ID,
      adminCtx,
      50,
      undefined,
      {},
      { include: ['attendanceRate'], startDate: '2026-06-10', endDate: '2026-06-11' },
    );
    expect(third.items[0].attendanceRate).toEqual({ studentId: s1.studentId, presentDays: 1, recordedDays: 2, rate: 50 });
    expect(queryGSI.mock.calls.filter((c) => c[3] === 'SCH_ATTEND#')).toHaveLength(4);
  });
});
