/** FE#1050 (#1735, #1736): `GET /academics/sections?view=attention` — the school's setup problems, identity responses mocked. */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { staffResponseSchema, type StaffResponseDto } from '@aibrains/shared-types';
import {
  SectionAttentionService,
  datesToCheck,
  findAttention,
  studentsWithoutGuardian,
  taxIdState,
  teachersWithoutClasses,
  type AttentionInputs,
} from './section-attention.service';
import { SectionsController } from './sections.controller';

const SCHOOL = '00000000-0000-4000-8000-000000000001';
const OTHER_SCHOOL = '00000000-0000-4000-8000-000000000002';
const [T1, T2, T3] = ['00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000c2', '00000000-0000-4000-8000-0000000000c3'];

/** A staff record exactly as identity answers it: parsed by identity's own response schema, so a fixture cannot drift from it. */
const identityStaff = (o: Partial<StaffResponseDto> & Pick<StaffResponseDto, 'staffId' | 'firstName' | 'lastSurname' | 'role' | 'employmentStatus'>): StaffResponseDto =>
  staffResponseSchema.parse({
    staffUniqueId: `S-${o.staffId}`, tenantId: '00000000-0000-4000-8000-0000000000ee', email: `${o.staffId}@example.test`,
    primarySchoolId: SCHOOL, employmentType: 'full_time', hireDate: '2025-04-14', status: 'active',
    createdAt: '2025-04-14T00:00:00.000Z', updatedAt: '2025-04-14T00:00:00.000Z',
    ...o,
  });
const YEAR = '00000000-0000-4000-8000-0000000000aa';
const SUN_FRI = [0, 1, 2, 3, 4, 5];
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
const base = { entityType: 'SECTION', isActive: true, schoolId: SCHOOL, courseId: 'c', academicYearId: YEAR };
const M = (n: number) => `morning-${n}`;
const D = (n: number) => `day-${n}`;

const section = (id: string, o: Record<string, unknown> = {}) => ({
  ...base, sectionId: id, sectionNumber: id, sectionName: id, primaryTeacherId: 't1', currentEnrollment: 20,
  staff: [{ staffId: 't1', classroomPosition: 'TeacherOfRecord' }], meetings: SUN_FRI.map((d) => ({ dayOfWeek: d, classPeriodId: `own-${id}` })),
  ...o,
}) as any;

const bell = (id: string, periods: string[]) => ({
  bellScheduleId: id, name: id, dayType: 'regular', source: 'effective_default' as const,
  periods: periods.map((p, i) => ({ classPeriodId: p, name: p, startTime: null, endTime: null, order: i + 1 })),
});

const input = (o: Partial<AttentionInputs> = {}): AttentionInputs => ({
  sections: [],
  gradesBySection: new Map(),
  schoolWeek: SUN_FRI,
  staff: undefined,
  days: [],
  times: new Map(),
  periodNames: new Map(),
  yearDays: [{ date: '2026-12-14', weekday: 1, calendarDate: '2026-12-14', isInstructionalDay: false, reason: 'holiday', source: 'calendar' }],
  academicYearId: YEAR,
  ...o,
});

describe('no_teacher (#1693)', () => {
  it('flags open classrooms without a teacher of record as a check, not a blocker', () => {
    const items = findAttention(input({
      sections: [section('A'), section('B', { primaryTeacherId: undefined, staff: undefined }), section('C', { primaryTeacherId: undefined, staff: undefined, isActive: false })],
    }));
    const found = items.find((i) => i.kind === 'no_teacher');
    expect(found).toMatchObject({ severity: 'check' });
    expect(found?.sections.map((s) => s.sectionId)).toEqual(['B']);
  });
});

describe('findAttention', () => {
  it('names a resigned teacher once with every open class they still hold, and leaves active and closed classes out', () => {
    const items = findAttention(input({
      sections: [
        section('1A Nepali', { primaryTeacherId: 'anjali', staff: [{ staffId: 'anjali', classroomPosition: 'TeacherOfRecord' }] }),
        section('3B Nepali', { primaryTeacherId: 'anjali', staff: [{ staffId: 'anjali', classroomPosition: 'TeacherOfRecord' }] }),
        section('Old', { status: 'closed', primaryTeacherId: 'anjali', staff: [{ staffId: 'anjali', classroomPosition: 'TeacherOfRecord' }] }),
        section('2 Math'),
      ],
      staff: new Map([['anjali', { name: 'Anjali Y', employmentStatus: 'resigned' }], ['t1', { name: 'T One', employmentStatus: 'active' }]]),
    }));
    expect(items).toEqual([expect.objectContaining({
      kind: 'inactive_teacher', severity: 'blocker', staffId: 'anjali', staffName: 'Anjali Y', employmentStatus: 'resigned',
      sections: [expect.objectContaining({ sectionId: '1A Nepali' }), expect.objectContaining({ sectionId: '3B Nepali' })],
    })]);
  });

  it('asks for a check, by the classroom\'s name for them, when a teacher is not on the school\'s staff list at all', () => {
    const items = findAttention(input({ sections: [section('A', { primaryTeacherName: 'Gone Person' })], staff: new Map() }));
    expect(items).toEqual([expect.objectContaining({ kind: 'inactive_teacher', severity: 'check', staffId: 't1', staffName: 'Gone Person', employmentStatus: 'not_on_staff' })]);
  });

  it('asks only for a check when the teacher is on leave, and skips the staff check when the staff read failed', () => {
    const sections = [section('A')];
    expect(findAttention(input({ sections, staff: new Map([['t1', { name: null, employmentStatus: 'on_leave' }]]) }))[0]).toMatchObject({ kind: 'inactive_teacher', severity: 'check' });
    expect(findAttention(input({ sections, staff: undefined }))).toEqual([]);
  });

  it('lists open classes with no weekly periods; a legacy class with one period meets every school day', () => {
    const items = findAttention(input({ sections: [section('9 English', { meetings: [] }), section('Legacy', { meetings: undefined, classPeriodId: M(2) }), section('Ok')] }));
    expect(items).toEqual([{ kind: 'no_meetings', severity: 'blocker', sections: [{ sectionId: '9 English', name: '9 English', gradeLevels: [] }] }]);
  });

  it('finds class periods the grade bell does not time on a school day (the one-period whole-school bell)', () => {
    const sections = [
      section('3A Math', { meetings: [{ dayOfWeek: 1, classPeriodId: D(1) }, { dayOfWeek: 1, classPeriodId: D(2) }, { dayOfWeek: 2, classPeriodId: D(2) }] }),
      section('3B Math', { primaryTeacherId: 't2', staff: [{ staffId: 't2', classroomPosition: 'TeacherOfRecord' }], meetings: [{ dayOfWeek: 1, classPeriodId: D(2) }] }),
    ]
    const items = findAttention(input({
      sections,
      gradesBySection: new Map([['3A Math', ['3']], ['3B Math', ['3']]]),
      periodNames: new Map([[D(2), 'Period 2']]),
      days: [
        { date: '2026-12-14', day: { isInstructionalDay: true, bell: bell('regular', [D(1)]), gradeBells: [] } },
        { date: '2026-12-15', day: { isInstructionalDay: true, bell: bell('regular', [D(1)]), gradeBells: [] } },
      ],
    }));
    expect(items).toEqual([{
      kind: 'untimed_period', severity: 'blocker', classPeriodId: D(2), periodName: 'Period 2', bellScheduleId: 'regular', bellName: 'regular', weekdays: [1, 2],
      sections: [expect.objectContaining({ sectionId: '3A Math', gradeLevels: ['3'] }), expect.objectContaining({ sectionId: '3B Math' })],
    }]);
  });

  it("uses each grade's own shift bell, and says nothing on a day off or for a class whose grade has no bell", () => {
    const morning = section('7 Science', { meetings: [{ dayOfWeek: 1, classPeriodId: M(1) }] });
    const day = section('2 Nepali', { meetings: [{ dayOfWeek: 1, classPeriodId: D(1) }] });
    const shiftDay = { isInstructionalDay: true, bell: null, gradeBells: [{ gradeLevels: ['7'], bell: bell('Morning shift', [M(1)]) }, { gradeLevels: ['2'], bell: bell('Day shift', [D(1)]) }] };
    const grades = new Map([['7 Science', ['7']], ['2 Nepali', ['2']]]);
    expect(findAttention(input({ sections: [morning, day], gradesBySection: grades, days: [{ date: '2026-12-14', day: shiftDay }] }))).toEqual([]);
    const off = { isInstructionalDay: false, bell: bell('x', [D(9)]), gradeBells: [] };
    expect(findAttention(input({ sections: [morning], gradesBySection: grades, days: [{ date: '2026-12-14', day: off }] }))).toEqual([]);
  });

  it('finds a support teacher booked in two classes at the same time, by the same period or overlapping times', () => {
    const english = section('9 English', { primaryTeacherId: 'sunil', primaryTeacherName: 'Sunil J', staff: [{ staffId: 'sunil', classroomPosition: 'TeacherOfRecord' }], meetings: [{ dayOfWeek: 0, classPeriodId: M(1) }, { dayOfWeek: 1, classPeriodId: M(1) }] });
    const science = section('7 Science', {
      staff: [{ staffId: 't1', classroomPosition: 'TeacherOfRecord' }, { staffId: 'sunil', classroomPosition: 'SupportTeacher' }],
      meetings: [{ dayOfWeek: 0, classPeriodId: M(1) }, { dayOfWeek: 1, classPeriodId: 'other-set-1' }],
    });
    const times = new Map([[M(1), { start: 345, end: 380 }], ['other-set-1', { start: 360, end: 400 }]]);
    const items = findAttention(input({ sections: [english, science], times, periodNames: new Map([[M(1), 'Morning 1']]) }));
    expect(items).toEqual([{
      kind: 'teacher_clash', severity: 'check', staffId: 'sunil', staffName: 'Sunil J', periodName: 'Morning 1', weekdays: [0, 1],
      sections: [expect.objectContaining({ sectionId: '7 Science' }), expect.objectContaining({ sectionId: '9 English' })],
    }]);
  });

  it('calls it a blocker only when the person is the teacher of record in both classes', () => {
    const a = section('A', { meetings: [{ dayOfWeek: 1, classPeriodId: M(1) }] });
    const b = section('B', { meetings: [{ dayOfWeek: 1, classPeriodId: M(1) }] });
    expect(findAttention(input({ sections: [a, b] }))).toEqual([expect.objectContaining({ kind: 'teacher_clash', severity: 'blocker', staffId: 't1' })]);
  });

  it('does not call two terms of the same year, or a past staff member, a clash', () => {
    const a = section('A', { termId: 'term-1' });
    const b = section('B', { termId: 'term-2' });
    const c = section('C', { primaryTeacherId: 't2', staff: [{ staffId: 't2', classroomPosition: 'TeacherOfRecord' }], staffHistory: [{ staffId: 't1', classroomPosition: 'TeacherOfRecord', endDate: '2026-11-01' }] });
    expect(findAttention(input({ sections: [a, b] }))).toEqual([]);
    expect(findAttention(input({ sections: [a, c] }))).toEqual([]);
  });

  it('asks for holidays when no school weekday of the year is closed, and only then', () => {
    const open = (date: string, weekday: number, isInstructionalDay = true) => ({ date, weekday, calendarDate: date, isInstructionalDay, source: 'week' as const });
    const saturdaysOnly = [open('2026-12-12', 6, false), open('2026-12-14', 1)];
    expect(findAttention(input({ yearDays: saturdaysOnly }))).toEqual([{ kind: 'no_days_off', severity: 'check', academicYearId: YEAR, sections: [] }]);
    expect(findAttention(input({ yearDays: [...saturdaysOnly, open('2026-12-15', 2, false)] }))).toEqual([]);
    expect(findAttention(input({ yearDays: undefined }))).toEqual([]);
  });

  it('flags a class group roster smaller than the group\'s largest, as a check', () => {
    const items = findAttention(input({
      sections: [
        section('3A Nepali', { sectionNumber: '3A', currentEnrollment: 29 }),
        section('3A Computer', { sectionNumber: '3A', currentEnrollment: 16 }),
        section('3B Nepali', { sectionNumber: '3B', currentEnrollment: 28 }),
      ],
      gradesBySection: new Map([['3A Nepali', ['3']], ['3A Computer', ['3']], ['3B Nepali', ['3']]]),
    }));
    expect(items).toEqual([{
      kind: 'small_roster', severity: 'check', sectionNumber: '3A', groupSize: 29,
      sections: [{ sectionId: '3A Computer', name: '3A Computer', gradeLevels: ['3'], enrolled: 16 }],
    }]);
  });
});

describe('school-owned settings', () => {
  it('calls a blank PAN, or a PAN or VAT of one repeated digit or no digits, a placeholder', () => {
    expect(['', undefined, '0000000000000', '000-000-000', '111111111', 'N/A', '123456789'].map(taxIdState))
      .toEqual(['missing', 'missing', 'placeholder', 'placeholder', 'placeholder', 'placeholder', 'ok']);
    expect(findAttention(input({ taxIds: { panNumber: '0000000000000' } }))).toContainEqual({ kind: 'tax_ids', severity: 'blocker', pan: 'placeholder', vat: 'missing', sections: [] });
    expect(findAttention(input({ taxIds: { panNumber: '301234567' } })).filter((i) => i.kind === 'tax_ids')).toEqual([]);
    expect(findAttention(input({ taxIds: { panNumber: '301234567', vatNumber: '000' } }))).toContainEqual(expect.objectContaining({ kind: 'tax_ids', pan: 'ok', vat: 'placeholder' }));
  });

  it('asks the school to confirm a grading policy only while it is the untouched default', () => {
    const g = (state: 'seed' | 'none' | 'saved') => ({ state, policyId: 'p', policyName: 'PABSON', passMark: 35 });
    expect(findAttention(input({ grading: g('seed') }))).toContainEqual({ kind: 'grading_unconfirmed', severity: 'check', policyId: 'p', policyName: 'PABSON', passMark: 35, sections: [] });
    expect(findAttention(input({ grading: g('none') })).map((i) => i.kind)).toContain('grading_unconfirmed');
    expect(findAttention(input({ grading: g('saved') })).map((i) => i.kind)).not.toContain('grading_unconfirmed');
  });

  it('flags an exam starting within three weeks with no papers, or still a draft', () => {
    const exam = (o: Partial<{ examId: string; startDate: string; endDate: string; status: string; papers: number }>) => ({
      examId: 'e', examName: 'Exam', startDate: '2026-12-20', endDate: '2026-12-28', status: 'scheduled', papers: 6, ...o,
    });
    const kinds = (exams: ReturnType<typeof exam>[]) => findAttention(input({ today: '2026-12-14', exams })).filter((i) => i.kind === 'exam_not_ready');
    expect(kinds([exam({ papers: 0 })])).toEqual([expect.objectContaining({ severity: 'blocker', papers: 0 })]);
    expect(kinds([exam({ status: 'draft' })])).toEqual([expect.objectContaining({ severity: 'check', status: 'draft' })]);
    expect(kinds([exam({}), exam({ papers: 0, startDate: '2027-01-10', endDate: '2027-01-15' }), exam({ papers: 0, status: 'closed' }), exam({ papers: 0, endDate: '2026-12-10', startDate: '2026-12-01' })])).toEqual([]);
  });
});

describe('readiness counts (#1892)', () => {
  const facts = (role: string, employmentStatus = 'active', name: string | null = role) => ({ role, employmentStatus, name });
  it('counts active teachers on no open classroom; a closed or inactive classroom does not count as a class', () => {
    const staff = new Map([
      ['t1', facts('teacher', 'active', 'Asha')],
      ['t2', facts('teacher', 'active', 'Bina')],
      ['t3', facts('teacher', 'active', 'Chandra')],
      ['t4', facts('teacher', 'on_leave', 'Dev')],
      ['p1', facts('Principal')],
    ]);
    const sections = [
      section('A'),
      section('B', { staff: [{ staffId: 't2', classroomPosition: 'AssistantTeacher' }], primaryTeacherId: undefined }),
      section('C', { staff: [{ staffId: 't3', classroomPosition: 'TeacherOfRecord' }], status: 'closed' }),
    ];
    expect(teachersWithoutClasses(sections, staff)).toEqual({ count: 1, staff: [{ staffId: 't3', name: 'Chandra' }] });
  });

  it('names at most 50 teachers but counts all of them', () => {
    const staff = new Map(Array.from({ length: 60 }, (_, i) => [`t${i}`, facts('teacher', 'active', `T${String(i).padStart(2, '0')}`)] as const));
    const out = teachersWithoutClasses([], staff);
    expect(out.count).toBe(60);
    expect(out.staff).toHaveLength(50);
    expect(out.staff[0].name).toBe('T00');
  });

  it('counts only active, real, unmerged students with no guardian', () => {
    expect(studentsWithoutGuardian([
      { status: 'active', guardians: [] } as any,
      { status: 'active' } as any,
      { status: 'active', guardians: [{}] } as any,
      { status: 'active', guardians: [], isTestRecord: true } as any,
      { status: 'active', guardians: [], mergedIntoStudentId: 'x' } as any,
      { status: 'withdrawn', guardians: [] } as any,
    ])).toBe(2);
  });
});

describe('datesToCheck', () => {
  it('takes the next school day of each weekday within two weeks, skipping holidays', () => {
    const days = ['2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21'].map((date) => {
      const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
      return { date, weekday, calendarDate: date, isInstructionalDay: weekday !== 6 && date !== '2026-12-14', source: 'week' as const };
    });
    expect(datesToCheck(days, '2026-12-14', SUN_FRI)).toEqual(['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-20', '2026-12-21']);
  });
});

describe('SectionAttentionService', () => {
  const year = { yearId: YEAR, schoolId: SCHOOL, name: '2083', startDate: '2026-04-28', endDate: '2027-04-13', status: 'active', isCurrent: true };
  function make(o: { scope?: string; staff?: Error; shift?: Error; legacyDefault?: boolean; students?: Error } = {}) {
    const sections = [section('A', { meetings: [] })];
    const dynamo = {
      getClient: jest.fn().mockResolvedValue({}),
      batchGetItems: jest.fn().mockResolvedValue([{ courseId: 'c', gradeLevels: ['4'] }]),
      getItem: jest.fn().mockResolvedValue(null),
      query: jest.fn().mockResolvedValue({
        items: o.legacyDefault ? [{ policyId: 'p-old', policyName: 'School scale', isActive: true, isDefault: true, minimumPassingGrade: 32, version: 1, createdAt: 'x', updatedAt: 'x' }] : [],
      }),
      queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, prefix: string) => {
        if (prefix === 'STUDENT#') {
          if (o.students) throw o.students;
          return { items: [{ status: 'active', guardians: [] }, { status: 'active', guardians: [{ guardianId: 'g' }] }], hasMore: false };
        }
        return {
        items: prefix.startsWith('exam#') ? [{ entityType: 'EXAM', examId: 'e1', examName: 'Second Term', startDate: '2026-12-20', endDate: '2026-12-28', status: 'scheduled', isActive: true }] : [],
        hasMore: false,
        };
      }),
    };
    const identity = {
      getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
      listClassPeriods: jest.fn().mockResolvedValue([]),
      getSchoolStaff: o.staff ? jest.fn().mockRejectedValue(o.staff) : jest.fn().mockResolvedValue({ items: [
        identityStaff({ staffId: T1, firstName: 'T', lastSurname: 'One', employmentStatus: 'resigned', role: 'teacher' }),
        identityStaff({
          staffId: T2, firstName: 'Sita', lastSurname: 'Rai', employmentStatus: 'active', role: 'admin_staff',
          schoolAssignments: [{ schoolId: SCHOOL, isPrimary: true, role: 'teacher', beginDate: '2025-04-14' }, { schoolId: OTHER_SCHOOL, isPrimary: false, role: 'admin_staff', beginDate: '2025-04-14' }],
        }),
        identityStaff({ staffId: T3, firstName: 'Office', lastSurname: 'Clerk', employmentStatus: 'active', role: 'admin_staff' }),
      ], hasMore: false }),
      getShiftDay: o.shift ? jest.fn().mockRejectedValue(o.shift) : jest.fn().mockResolvedValue(null),
      getBranding: jest.fn().mockResolvedValue({ branding: { panNumber: '0000000000000' } }),
    };
    const scope = { resolveScope: jest.fn().mockResolvedValue({ type: o.scope ?? 'school' }) };
    const rules = { yearSections: jest.fn().mockResolvedValue(sections) };
    const calendar = {
      academicYear: jest.fn().mockResolvedValue(year),
      schoolWeek: jest.fn().mockResolvedValue(SUN_FRI),
      days: jest.fn().mockResolvedValue([{ date: '2026-12-15', weekday: 2, calendarDate: '2026-12-15', isInstructionalDay: true, source: 'week' }]),
    };
    const service = new SectionAttentionService(dynamo as never, identity as never, scope as never, rules as never, calendar as never);
    return { service, identity, dynamo };
  }

  it('reports the problems for a school-wide role, with the dates it checked', async () => {
    const { service, identity } = make();
    const out = await service.attention({ schoolId: SCHOOL, view: 'attention', date: '2026-12-14' }, ctx);
    expect(identity.getShiftDay).toHaveBeenCalledWith(SCHOOL, '2026-12-15', ctx);
    expect(out).toMatchObject({ schoolId: SCHOOL, academicYearId: YEAR, checkedDates: ['2026-12-15'], unchecked: [] });
    expect(out.items.map((i) => i.kind)).toEqual(['inactive_teacher', 'no_meetings', 'exam_not_ready', 'tax_ids', 'no_days_off', 'grading_unconfirmed']);
    expect(out.items.find((i) => i.kind === 'exam_not_ready')).toMatchObject({ severity: 'blocker', examName: 'Second Term', papers: 0 });
    expect(out.items.find((i) => i.kind === 'grading_unconfirmed')).toMatchObject({ policyId: null, passMark: null });
    expect(out.items[1].sections[0].gradeLevels).toEqual(['4']);
  });

  it('treats a default saved before default selections existed as the school\'s choice', async () => {
    const { service } = make({ legacyDefault: true });
    const out = await service.attention({ schoolId: SCHOOL, view: 'attention', date: '2026-12-14' }, ctx);
    expect(out.items.map((i) => i.kind)).not.toContain('grading_unconfirmed');
  });

  it('names the checks whose reads failed instead of reporting them clear', async () => {
    const { service } = make({ staff: new Error('down'), shift: new Error('down') });
    const out = await service.attention({ schoolId: SCHOOL, view: 'attention', date: '2026-12-14' }, ctx);
    expect(out.unchecked.sort()).toEqual(['inactive_teacher', 'untimed_period']);
    expect(out.checkedDates).toEqual([]);
  });

  it('#1892 adds the readiness counts: active students with no guardian, and teachers on no class (school role wins)', async () => {
    const { service, dynamo } = make();
    const out = await service.attention({ schoolId: SCHOOL, view: 'attention', date: '2026-12-14' }, ctx);
    expect(out.readiness).toEqual({ studentsWithoutGuardian: 1, teachersWithoutClasses: { count: 1, staff: [{ staffId: T2, name: 'Sita Rai' }] } });
    const studentRead = (dynamo.queryGSI.mock.calls as unknown as unknown[][]).find((c) => c[3] === 'STUDENT#')!;
    expect(studentRead[2]).toBe(`TENANT#t#SCHOOL#${SCHOOL}`);
    expect(studentRead[6]).toEqual({ ':entityType': 'STUDENT', ':active': 'active' });
  });

  it('#1892 a failed read leaves its readiness count null and keeps the rest', async () => {
    const students = await make({ students: new Error('down') }).service.attention({ schoolId: SCHOOL, view: 'attention', date: '2026-12-14' }, ctx);
    expect(students.readiness).toMatchObject({ studentsWithoutGuardian: null, teachersWithoutClasses: { count: 1 } });
    expect(students.items.length).toBeGreaterThan(0);
    const staff = await make({ staff: new Error('down') }).service.attention({ schoolId: SCHOOL, view: 'attention', date: '2026-12-14' }, ctx);
    expect(staff.readiness).toEqual({ studentsWithoutGuardian: 1, teachersWithoutClasses: null });
  });

  it('refuses a teacher, and a date after the year', async () => {
    await expect(make({ scope: 'section' }).service.attention({ schoolId: SCHOOL, view: 'attention' }, ctx)).rejects.toThrow(ForbiddenException);
    await expect(make().service.attention({ schoolId: SCHOOL, view: 'attention', date: '2027-05-01' }, ctx)).rejects.toThrow(BadRequestException);
  });
});

describe('attention query on GET /academics/sections', () => {
  const tenant = { userId: 'u', tenantId: 't' } as any;
  const req = { headers: {} } as any;
  const call = (controller: SectionsController, date?: string, res?: any) =>
    controller.listSections(SCHOOL, '', '', '', '', '', undefined as never, tenant, req, undefined, undefined, undefined, date, 'attention', undefined, undefined, undefined, undefined, res);

  it('validates the date, passes the query through and is never cached', async () => {
    const attention = { attention: jest.fn().mockResolvedValue({ items: [] }) };
    const controller = new SectionsController({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, attention as never, {} as never, {} as never);
    await expect(call(controller, '14-12-2026')).rejects.toThrow(BadRequestException);
    const res = { setHeader: jest.fn() };
    await call(controller, '2026-12-14', res);
    expect(attention.attention).toHaveBeenCalledWith({ schoolId: SCHOOL, view: 'attention', date: '2026-12-14' }, expect.anything());
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  });
});
