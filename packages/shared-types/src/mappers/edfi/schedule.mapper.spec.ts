import { toEdFiBellSchedule, toEdFiTime } from './calendar.mapper';
import {
  edFiClassPeriodNames,
  toEdFiAcademicWeeks,
  toEdFiClassPeriod,
  toEdFiClassPeriodBatch,
  toEdFiSection,
  toEdFiSectionClassPeriods,
  toEdFiSession,
} from './schedule.mapper';

const SCHOOL = 255901;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const period = (n: number, name: string, start: string, end: string, extra: Record<string, unknown> = {}) => ({
  periodId: id(n), schoolId: id(100), tenantId: id(200), classPeriodName: name, startTime: start, endTime: end,
  durationMinutes: 40, sortOrder: n, periodType: 'regular', isAcademic: true, createdAt: '', updatedAt: '', ...extra,
}) as any;

const block = (name: string, start: string, end: string, extra: Record<string, unknown> = {}) => ({
  classPeriodName: name, periodNumber: 0, periodType: 'instructional', startTime: start, endTime: end, durationMinutes: 40, isAcademic: true, ...extra,
});

const bell = (blocks: any[], extra: Record<string, unknown> = {}) => ({
  bellScheduleId: id(1), schoolId: id(100), tenantId: id(200), bellScheduleName: 'Regular', totalInstructionalTime: 0,
  dayType: 'regular', classPeriods: blocks, effectiveDate: '2026-04-14', isDefault: true, isActive: true,
  periodCount: blocks.length, instructionalPeriodCount: 0, createdAt: '', updatedAt: '', ...extra,
}) as any;

describe('toEdFiBellSchedule', () => {
  const blocks = [
    block('Period 1', '10:00', '10:40', { classPeriodId: id(11) }),
    block('Tiffin', '10:40', '11:10', { periodType: 'lunch', isAcademic: false }),
    block('Period 2', '11:10', '11:50', { classPeriodId: id(12) }),
    block('Assembly', '09:45', '10:00', { periodType: 'assembly', isAcademic: false }),
  ];

  it('counts instructional time and class periods by isAcademic, and spans every block', () => {
    const out = toEdFiBellSchedule(bell(blocks), SCHOOL)!;
    expect(out.totalInstructionalTime).toBe(80);
    expect(out.classPeriods.map((c) => c.classPeriodReference)).toEqual([
      { classPeriodName: 'Period 1', schoolId: SCHOOL },
      { classPeriodName: 'Period 2', schoolId: SCHOOL },
    ]);
    expect([out.startTime, out.endTime]).toEqual(['09:45:00', '11:50:00']);
    expect(out).not.toHaveProperty('dates');
    expect(out).not.toHaveProperty('gradeLevels');
    expect(out).not.toHaveProperty('alternateDayName');
  });

  it('counts an academic block whose type is not "instructional" (homeroom)', () => {
    const out = toEdFiBellSchedule(bell([block('Homeroom', '10:00', '10:15', { periodType: 'homeroom' })]), SCHOOL)!;
    expect(out.totalInstructionalTime).toBe(15);
  });

  it('carries the alternate day name, dates and grade levels, and names periods by their Ed-Fi class period', () => {
    const out = toEdFiBellSchedule(bell(blocks, { alternateDayName: 'B Day' }), SCHOOL, {
      dates: ['2026-12-15', '2026-12-14', '2026-12-15'],
      gradeLevelDescriptors: ['uri://ed-fi.org/GradeLevelDescriptor#First grade'],
      classPeriodNames: new Map([[id(11), 'Day Period 1']]),
    })!;
    expect(out.alternateDayName).toBe('B Day');
    expect(out.dates).toEqual([{ date: '2026-12-14' }, { date: '2026-12-15' }]);
    expect(out.gradeLevels).toEqual([{ gradeLevelDescriptor: 'uri://ed-fi.org/GradeLevelDescriptor#First grade' }]);
    expect(out.classPeriods.map((c) => c.classPeriodReference.classPeriodName)).toEqual(['Day Period 1', 'Period 2']);
  });

  it('returns null for a bell with no academic block (Ed-Fi needs at least one class period)', () => {
    expect(toEdFiBellSchedule(bell([block('Tiffin', '10:40', '11:10', { periodType: 'lunch', isAcademic: false })]), SCHOOL)).toBeNull();
  });
});

describe('ClassPeriod', () => {
  it('keeps every name within 60 characters, shortening the period set before the name', () => {
    const longSet = 'S'.repeat(50);
    const names = edFiClassPeriodNames([
      period(1, 'Period 1', '10:00', '10:40', { periodSet: longSet }),
      period(2, 'Period 1', '06:00', '06:40', { periodSet: `${'T'.repeat(55)}` }),
      period(3, 'N'.repeat(70), '11:00', '11:40'),
    ]);
    expect([...names.values()].every((n) => n.length <= 60)).toBe(true);
    expect(names.get(id(1))).toBe(`${'S'.repeat(50)} Period 1`);
    expect(names.get(id(2))).toBe(`${'T'.repeat(51)} Period 1`);
    expect(toEdFiClassPeriod(period(3, 'N'.repeat(70), '11:00', '11:40'), SCHOOL).classPeriodName).toHaveLength(60);
  });

  it('maps the meeting time as HH:MM:SS with the EdForge fields in _ext', () => {
    expect(toEdFiClassPeriod(period(1, 'Period 1', '10:00', '10:40', { periodSet: 'Day' }), SCHOOL, { officialAttendancePeriod: true })).toEqual({
      classPeriodName: 'Period 1',
      schoolReference: { schoolId: SCHOOL },
      meetingTimes: [{ startTime: '10:00:00', endTime: '10:40:00' }],
      officialAttendancePeriod: true,
      _ext: { edforge_periodId: id(1), edforge_periodSet: 'Day', edforge_sortOrder: 1, edforge_periodType: 'regular', edforge_isAcademic: true },
    });
    expect(toEdFiTime('10:00:30')).toBe('10:00:30');
  });

  it('qualifies only the names that collide across period sets', () => {
    const periods = [
      period(1, 'Period 1', '10:00', '10:40', { periodSet: 'Day' }),
      period(2, 'Period 1', '06:00', '06:40', { periodSet: 'Morning' }),
      period(3, 'Period 2', '10:40', '11:20', { periodSet: 'Day' }),
      period(4, 'Period 1', '07:00', '07:40'),
    ];
    expect([...edFiClassPeriodNames(periods).values()]).toEqual(['Day Period 1', 'Morning Period 1', 'Period 2', '#4 Period 1']);
    const batch = toEdFiClassPeriodBatch(periods, SCHOOL).map((p) => p.classPeriodName);
    expect(new Set(batch).size).toBe(4);
  });
});

describe('Section ↔ ClassPeriod', () => {
  const names = new Map([[id(1), 'Period 1'], [id(2), 'Period 2']]);
  const section = {
    sectionId: id(50), sectionNumber: '7A', sectionName: 'Math 7A', courseId: id(60), courseCode: 'MATH7', academicYearId: id(70),
    meetings: [{ dayOfWeek: 0, classPeriodId: id(1) }, { dayOfWeek: 1, classPeriodId: id(1) }, { dayOfWeek: 2, classPeriodId: id(2) }, { dayOfWeek: 3, classPeriodId: id(9) }],
  } as any;

  it('references each class period the section meets in once, skipping unknown ones', () => {
    expect(toEdFiSectionClassPeriods(section, SCHOOL, names)).toEqual([
      { classPeriodReference: { classPeriodName: 'Period 1', schoolId: SCHOOL } },
      { classPeriodReference: { classPeriodName: 'Period 2', schoolId: SCHOOL } },
    ]);
  });

  it('falls back to a legacy single class period when there are no meetings', () => {
    expect(toEdFiSectionClassPeriods({ meetings: [], classPeriodId: id(2) } as any, SCHOOL, names)).toEqual([
      { classPeriodReference: { classPeriodName: 'Period 2', schoolId: SCHOOL } },
    ]);
    expect(toEdFiSectionClassPeriods({ meetings: [] } as any, SCHOOL, names)).toEqual([]);
  });

  it('maps a section with its course offering reference', () => {
    expect(toEdFiSection(section, { schoolEdFiId: SCHOOL, schoolYear: 2083, sessionName: 'Year 2083', classPeriodNames: names })).toMatchObject({
      sectionIdentifier: id(50),
      sectionName: 'Math 7A',
      courseOfferingReference: { localCourseCode: 'MATH7', schoolId: SCHOOL, schoolYear: 2083, sessionName: 'Year 2083' },
      _ext: { edforge_sectionId: id(50), edforge_sectionNumber: '7A', edforge_courseId: id(60) },
    });
  });
});

describe('AcademicWeek and Session', () => {
  // 2026-12-13 is a Sunday.
  const dates = [
    { date: '2026-12-13', isInstructionalDay: true },
    { date: '2026-12-18', isInstructionalDay: true },
    { date: '2026-12-19', isInstructionalDay: false },
    { date: '2026-12-20', isInstructionalDay: true },
    { date: '2026-12-15', isInstructionalDay: false },
  ];

  it('groups dates into weeks that start on the school\'s first day, counting instructional days', () => {
    expect(toEdFiAcademicWeeks(dates, SCHOOL, 0)).toEqual([
      { weekIdentifier: '2026-12-13', schoolReference: { schoolId: SCHOOL }, beginDate: '2026-12-13', endDate: '2026-12-19', totalInstructionalDays: 2 },
      { weekIdentifier: '2026-12-20', schoolReference: { schoolId: SCHOOL }, beginDate: '2026-12-20', endDate: '2026-12-26', totalInstructionalDays: 1 },
    ]);
    expect(toEdFiAcademicWeeks(dates, SCHOOL, 1).map((w) => w.beginDate)).toEqual(['2026-12-07', '2026-12-14']);
  });

  it('maps a session with its term descriptor and the weeks that overlap it', () => {
    const weeks = toEdFiAcademicWeeks(dates, SCHOOL, 0);
    const session = {
      academicSessionId: id(80), schoolId: id(100), academicYearId: id(70), sessionName: 'Term 1', beginDate: '2026-12-01', endDate: '2026-12-15',
      totalInstructionalDays: 10, termDescriptor: 'first_quarter', createdAt: '', updatedAt: '',
    } as any;
    expect(toEdFiSession(session, { schoolEdFiId: SCHOOL, schoolYear: 2083, academicWeeks: weeks })).toEqual({
      sessionName: 'Term 1',
      schoolReference: { schoolId: SCHOOL },
      schoolYearTypeReference: { schoolYear: 2083 },
      beginDate: '2026-12-01',
      endDate: '2026-12-15',
      termDescriptor: 'uri://ed-fi.org/TermDescriptor#First Quarter',
      totalInstructionalDays: 10,
      academicWeeks: [{ academicWeekReference: { schoolId: SCHOOL, weekIdentifier: '2026-12-13' } }],
      _ext: { edforge_academicSessionId: id(80), edforge_academicYearId: id(70) },
    });
  });
});
