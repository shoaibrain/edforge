import { attendanceWriteBlock, isLive, sectionOpenOn, sectionOperational, sectionsDueOn } from './section-operational';

describe('section-operational (#1664)', () => {
  const open = { courseId: 'c1', isActive: true };
  const closed = { ...open, status: 'closed' as const, endDate: '2026-12-05' };

  it('needs a course and a live flag', () => {
    expect(sectionOperational(open)).toBe(true);
    expect(sectionOperational({ ...open, courseId: undefined })).toBe(false);
    expect(sectionOperational({ ...open, isActive: false })).toBe(false);
    expect(sectionOperational({ ...open, isActive: 'false' })).toBe(false);
    expect(sectionOperational({ ...open, isActive: 'true' })).toBe(true);
  });

  it('operational surfaces leave out a closed classroom', () => {
    expect(sectionOperational(closed)).toBe(false);
  });

  it('a past-day report keeps a closed classroom through its last day, inclusive', () => {
    expect(sectionOpenOn(closed, '2026-12-05')).toBe(true);
    expect(sectionOpenOn(closed, '2026-12-06')).toBe(false);
    expect(sectionOpenOn({ ...closed, endDate: undefined }, '2026-12-01')).toBe(false);
    expect(sectionOpenOn({ ...open, courseId: undefined }, '2026-12-01')).toBe(false);
  });

  it('a classroom does not carry its course archive: a legacy live classroom of an archived course stays operational', () => {
    // #1664: archiving is refused while the course has an active classroom (COURSE_HAS_ACTIVE_SECTIONS),
    // so the only live classroom an archived course can have is a legacy row whose isActive is the
    // string 'true', which that check reads past. Such a row keeps roll call; closing it stops it.
    const legacyOfArchivedCourse = { courseId: 'archived-course', isActive: 'true' as const };
    expect(sectionOperational(legacyOfArchivedCourse)).toBe(true);
    expect(sectionsDueOn([{ ...legacyOfArchivedCourse, sectionId: 's' }], '2026-12-13', { schoolWeek: [0, 1, 2, 3, 4, 5], registerFlagOn: false, mode: 'per_section_granular' }))
      .toHaveLength(1);
    expect(sectionOperational({ ...legacyOfArchivedCourse, status: 'closed' as const })).toBe(false);
  });

  it('reads only true and the string true as live', () => {
    expect([true, 'true', false, 'false', undefined, 1].map(isLive)).toEqual([true, true, false, false, false, false]);
  });
});

describe('attendance write eligibility and the due-on-date selector (#1664, #1667)', () => {

  const SUN_FRI = [0, 1, 2, 3, 4, 5];
  const P = '00000000-0000-4000-8000-000000000001';
  // Sunday and Tuesday only; 2026-12-13 is a Sunday, 2026-12-14 a Monday.
  const twiceAWeek = { courseId: 'c', isActive: true, meetings: [{ dayOfWeek: 0, classPeriodId: P }, { dayOfWeek: 2, classPeriodId: P }] };

  it('refuses a missing, deleted (string flag too) or closed classroom', () => {
    expect(attendanceWriteBlock(null, '2026-12-13', SUN_FRI)).toBe('SECTION_NOT_FOUND');
    expect(attendanceWriteBlock({ ...twiceAWeek, isActive: 'false' }, '2026-12-13', SUN_FRI)).toBe('SECTION_DELETED');
    expect(attendanceWriteBlock({ ...twiceAWeek, status: 'closed' }, '2026-12-13', SUN_FRI)).toBe('SECTION_CLOSED');
  });

  it('refuses a day the classroom does not meet; a meeting day or no timetable is fine', () => {
    expect(attendanceWriteBlock(twiceAWeek, '2026-12-13', SUN_FRI)).toBeUndefined();
    expect(attendanceWriteBlock(twiceAWeek, '2026-12-14', SUN_FRI)).toBe('ATTENDANCE_SECTION_NOT_MEETING');
    expect(attendanceWriteBlock({ isActive: true }, '2026-12-14', SUN_FRI)).toBeUndefined();
    expect(attendanceWriteBlock(twiceAWeek, '2026-12-14', null)).toBeUndefined();
  });

  it('a past correction follows the timetable in effect then (meeting history)', () => {
    const changed = { ...twiceAWeek, meetingsBeginDate: '2026-12-10', meetingHistory: [{ meetings: [{ dayOfWeek: 1, classPeriodId: P }], endDate: '2026-12-09' }] };
    expect(attendanceWriteBlock(changed, '2026-12-07', SUN_FRI)).toBeUndefined();
    expect(attendanceWriteBlock(changed, '2026-12-14', SUN_FRI)).toBe('ATTENDANCE_SECTION_NOT_MEETING');
  });

  it('due on a day: operational, existing by then, teacher scope, meeting and register rule', () => {
    const a = { ...twiceAWeek, sectionId: 'a', keepsDailyRegister: true };
    const b = { courseId: 'c', isActive: 'true', sectionId: 'b' };
    const courseless = { isActive: true, sectionId: 'x' };
    const later = { courseId: 'c', isActive: true, sectionId: 'l', createdAt: '2026-12-20T00:00:00Z' };
    const all = [a, b, courseless, later] as any[];
    const ids = (r: any[]) => r.map((s) => s.sectionId);
    expect(ids(sectionsDueOn(all, '2026-12-13', { schoolWeek: SUN_FRI, registerFlagOn: false, mode: 'per_section_granular' }))).toEqual(['a', 'b']);
    expect(ids(sectionsDueOn(all, '2026-12-14', { schoolWeek: SUN_FRI, registerFlagOn: false, mode: 'per_section_granular' }))).toEqual(['b']);
    expect(ids(sectionsDueOn(all, '2026-12-13', { schoolWeek: SUN_FRI, registerFlagOn: true, mode: undefined }))).toEqual(['a']);
    expect(ids(sectionsDueOn(all, '2026-12-13', { schoolWeek: SUN_FRI, registerFlagOn: false, mode: 'per_section_granular', teaches: (s) => s.sectionId === 'b' }))).toEqual(['b']);
  });
});
