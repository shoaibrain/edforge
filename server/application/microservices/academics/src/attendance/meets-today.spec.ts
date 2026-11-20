/**
 * ACAD-7.B08 (#1247.7, POL-A5) — `meetsToday` from the classroom's timetable in
 * effect on the date and the school calendar; under `acadRegisterSections`
 * only the classrooms due to keep the daily register count towards the day.
 */
import { meetingsOn, meetsOn, registerDue } from '../common/school-calendar';
import { AttendanceService } from './attendance.service';

const P = '11111111-1111-4111-8111-111111111111';
const WEEK = [0, 1, 2, 3, 4, 5];

describe('meetsOn', () => {
  it('meets on a timetabled weekday of a school day, not on another weekday, never on a non-instructional day', () => {
    const section = { meetings: [{ dayOfWeek: 2, classPeriodId: P }, { dayOfWeek: 4, classPeriodId: P }] };
    expect(meetsOn(section, '2026-11-17', WEEK, true)).toBe(true); // Tuesday
    expect(meetsOn(section, '2026-11-18', WEEK, undefined)).toBe(false); // Wednesday
    expect(meetsOn(section, '2026-11-17', WEEK, false)).toBe(false);
  });

  it('a single class period means every school day; no timetable is unknown', () => {
    expect(meetsOn({ classPeriodId: P }, '2026-11-15', WEEK, true)).toBe(true); // Sunday in a Sun–Fri week
    expect(meetsOn({ classPeriodId: P }, '2026-11-14', WEEK, undefined)).toBe(false); // Saturday
    expect(meetsOn({}, '2026-11-17', WEEK, true)).toBeUndefined();
  });

  it('before the current timetable began, the replaced one applies', () => {
    const section = {
      meetings: [{ dayOfWeek: 1, classPeriodId: P }],
      meetingsBeginDate: '2026-11-10',
      meetingHistory: [{ meetings: [{ dayOfWeek: 3, classPeriodId: P }], endDate: '2026-11-09' }],
    };
    expect(meetingsOn(section, '2026-11-04', WEEK)).toEqual([{ dayOfWeek: 3, classPeriodId: P }]);
    expect(meetsOn(section, '2026-11-04', WEEK, true)).toBe(true); // Wednesday, old timetable
    expect(meetsOn(section, '2026-11-16', WEEK, true)).toBe(true); // Monday, current
    expect(meetsOn(section, '2026-11-11', WEEK, true)).toBe(false);
  });
});

describe('registerDue (POL-A5 recommended default)', () => {
  it('designated register classrooms that meet are due; subject classrooms are not', () => {
    expect(registerDue([{ keepsDailyRegister: true, meetsToday: true }, { keepsDailyRegister: false }, {}, { keepsDailyRegister: true, meetsToday: false }]))
      .toEqual([true, false, false, false]);
  });

  it('a school with no designated classroom keeps every meeting classroom due', () => {
    expect(registerDue([{}, { meetsToday: false }, { keepsDailyRegister: false, meetsToday: true }])).toEqual([true, false, true]);
  });
});

describe('overview register policy', () => {
  const svc = () => new AttendanceService({} as never, {} as never, {} as never, {} as never) as any;
  const completion = () => ({
    totalSections: 3, sectionsWithAttendance: 1,
    sections: [
      { sectionId: 'home', isComplete: true, meetsToday: true, keepsDailyRegister: true },
      { sectionId: 'math', isComplete: false, meetsToday: true },
      { sectionId: 'art', isComplete: false },
    ],
  });
  afterAll(() => { delete process.env.CORE_FLAGS_JSON; });

  it('off: counts unchanged, no expected flag; a holiday still means no classroom meets', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadRegisterSections: 'off' } });
    const c = completion();
    await svc().applyRegisterPolicy(c, { isInstructionalDay: false });
    expect(c).toMatchObject({ totalSections: 3, sectionsWithAttendance: 1 });
    expect(c.sections.map((s: any) => [s.meetsToday, s.expected])).toEqual([[false, undefined], [false, undefined], [undefined, undefined]]);
  });

  it('on: only the register classroom counts, so the subject classroom is not missing', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadRegisterSections: 'on' } });
    const c = completion();
    await svc().applyRegisterPolicy(c, { isInstructionalDay: true });
    expect(c).toMatchObject({ totalSections: 1, sectionsWithAttendance: 1 });
    expect(c.sections.map((s: any) => s.expected)).toEqual([true, false, false]);
  });
});
