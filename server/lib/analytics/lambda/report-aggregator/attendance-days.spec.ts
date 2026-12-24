import {
  PLATFORM_ATTENDANCE_COUNTING_POLICY,
  expectedDatesFor,
  iemisWholeDays,
  resolveAttendanceMembership,
  studentAttendanceMetrics,
} from '@aibrains/shared-types';
import { marshall } from '@aws-sdk/util-dynamodb';
import { readStudentAttendanceRecords } from './reader';
import { flashIIAttendance, instructionalDates, rulesFor, schoolMonthOf, schoolToday, type AttendanceRules } from './attendance-days';

const PABSON = rulesFor('PABSON', undefined);
const enrolled = (o: Record<string, string> = {}) => [{ studentId: 's1', status: 'enrolled', entryDate: '2026-04-14', ...o }];

describe('#1791 Flash II attendance days', () => {
  it('a calendar row decides its day; otherwise the school week (PABSON Sun-Fri)', () => {
    // 2026-04-14 Tue … 2026-04-20 Mon. Saturday the 18th is off; the 16th is a holiday row; Saturday-as-school-day row on none.
    const rows = new Map([['2026-04-16', false]]);
    expect(instructionalDates('2026-04-14', '2026-04-20', PABSON.schoolWeek, rows)).toEqual([
      '2026-04-14', '2026-04-15', '2026-04-17', '2026-04-19', '2026-04-20',
    ]);
    expect(instructionalDates('2026-04-18', '2026-04-18', PABSON.schoolWeek, new Map([['2026-04-18', true]]))).toEqual(['2026-04-18']);
  });

  it('a configured school week wins over the archetype week', () => {
    expect(rulesFor('PABSON', [1, 2, 3, 4, 5]).schoolWeek).toEqual([1, 2, 3, 4, 5]);
    expect(rulesFor(undefined, undefined).schoolWeek).toEqual([1, 2, 3, 4, 5]);
    expect(PABSON.calendarSystem).toBe('bikram_sambat');
  });

  it('one half day is half a day, never 1 present + 1 absent', () => {
    const a = flashIIAttendance(enrolled(), ['2026-04-15'], [{ date: '2026-04-15', status: 'half_day' }], PABSON);
    expect(a.totalInstructionalDays).toBe(1);
    expect(a.presentDays + a.absentDays).toBeLessThanOrEqual(a.totalInstructionalDays);
  });

  it('a row flagged as a half day still counts whole, as on the monthly IEMIS return', async () => {
    const items = ['2026-05-04', '2026-05-05'].map((date) => marshall({ entityType: 'SCHOOL_ATTENDANCE', date, status: 'present', halfDay: true }));
    const records = await readStudentAttendanceRecords({ send: async () => ({ Items: items }) } as never, 'tbl', 't', 's1', '2026-05-04', '2026-05-05');
    expect(flashIIAttendance(enrolled(), ['2026-05-04', '2026-05-05'], records, PABSON).presentDays).toBe(2);
  });

  it('holiday and out-of-span records do not count; an unmarked day is not absent', () => {
    const days = ['2026-05-03', '2026-05-04', '2026-05-05', '2026-05-06'];
    const a = flashIIAttendance(enrolled({ entryDate: '2026-05-04' }), days, [
      { date: '2026-05-02', status: 'present' }, // Saturday, not a school day
      { date: '2026-05-03', status: 'present' }, // before entry
      { date: '2026-05-04', status: 'present' },
      { date: '2026-05-05', status: 'absent' },
    ], PABSON);
    expect(a).toEqual({ presentDays: 1, absentDays: 1, totalInstructionalDays: 3, recordedDays: 2, unmarkedDays: 1, offCalendarRecords: 2 });
  });

  it('excused counts as not attended under the platform policy and stays inside the school days', () => {
    const a = flashIIAttendance(enrolled(), ['2026-05-04', '2026-05-05'], [
      { date: '2026-05-04', status: 'excused' }, { date: '2026-05-05', status: 'late' },
    ], PABSON);
    expect(a.presentDays + a.absentDays + (a.unmarkedDays ?? 0)).toBe(a.totalInstructionalDays);
  });

  it('equals the sum of the monthly returns for the same student (parity fixture)', () => {
    // Two BS months (Baisakh 2083 ends 2026-05-14), half days in each, a withdrawal mid-way.
    const rules: AttendanceRules = PABSON;
    const yearDates = instructionalDates('2026-04-14', '2026-06-10', rules.schoolWeek, new Map([['2026-04-24', false]]));
    const enrollment = enrolled({ status: 'withdrawn', exitWithdrawDate: '2026-06-01' });
    const records = yearDates.map((date, i) => ({ date, status: i % 7 === 0 ? 'half_day' : i % 5 === 0 ? 'absent' : 'present' }));
    const flash = flashIIAttendance(enrollment, yearDates, records, rules);

    // The monthly return's computation, month by month.
    const member = resolveAttendanceMembership(enrollment).students.get('s1')!;
    const months = new Map<string, string[]>();
    for (const d of yearDates) {
      const m = schoolMonthOf(d, 'bikram_sambat');
      months.set(m, [...(months.get(m) ?? []), d]);
    }
    let monthlyTotal = 0;
    let monthlySchoolDays = 0;
    for (const dates of months.values()) {
      const metrics = studentAttendanceMetrics(expectedDatesFor(dates, member.spans), records, PLATFORM_ATTENDANCE_COUNTING_POLICY);
      monthlyTotal += iemisWholeDays(metrics.attendedDays);
      monthlySchoolDays += metrics.expectedDays;
    }
    expect(months.size).toBeGreaterThanOrEqual(2);
    expect(flash.presentDays).toBe(monthlyTotal);
    expect(flash.totalInstructionalDays).toBe(monthlySchoolDays);
    expect(flash.presentDays + flash.absentDays).toBeLessThanOrEqual(flash.totalInstructionalDays);
  });

  it('a student with no valid span has no school days', () => {
    const a = flashIIAttendance([{ studentId: 's1', status: 'pending' }], ['2026-05-04'], [{ date: '2026-05-04', status: 'present' }], PABSON);
    expect(a).toMatchObject({ presentDays: 0, absentDays: 0, totalInstructionalDays: 0, offCalendarRecords: 1 });
  });

  it('counts the school day in the school time zone', () => {
    expect(schoolToday('Asia/Kathmandu', new Date('2026-12-14T19:00:00Z'))).toBe('2026-12-15');
    expect(schoolToday(undefined, new Date('2026-12-14T19:00:00Z'))).toBe('2026-12-14');
    expect(schoolToday('Not/AZone', new Date('2026-12-14T19:00:00Z'))).toBe('2026-12-14');
  });

  it('#1791: school-level counting choices apply to Flash II; an invalid stored value is ignored', () => {
    const days = ['2026-05-04', '2026-05-05', '2026-05-06', '2026-05-07'];
    const records = [
      { date: '2026-05-04', status: 'present' }, { date: '2026-05-05', status: 'excused' },
      { date: '2026-05-06', status: 'half_day' }, { date: '2026-05-07', status: 'half_day' },
    ];
    const run = (counting?: unknown) => flashIIAttendance(enrolled(), days, records, rulesFor('PABSON', undefined, counting)).presentDays;
    expect(run()).toBe(2); // 1 + 0 + 0.5 + 0.5
    expect(run({ excusedTreatment: 'present_for_rate' })).toBe(3);
    expect(run({ halfDayWeight: 1 })).toBe(3);
    expect(run({ halfDayWeight: 0 })).toBe(1);
    expect(run({ halfDayWeight: 0.3 })).toBe(2);
  });
});
