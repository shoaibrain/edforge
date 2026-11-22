/**
 * ACAD-7.B07 (#1247.6) — breakdowns by each student's own grade and by weekday
 * over the school's own week: attended ÷ recorded under the counting policy,
 * on instructional days only. DynamoDB Local:
 * test/integration/attendance-breakdowns.integration.spec.ts.
 */
import { PLATFORM_ATTENDANCE_COUNTING_POLICY, attendanceOverviewResponseSchema } from '@aibrains/shared-types';
import { AttendanceService, attendanceBreakdowns } from './attendance.service';
import type { AttendanceStatus } from '../common/entities/base.entity';

const day = (date: string, isInstructionalDay = true) => ({
  date, weekday: new Date(`${date}T00:00:00Z`).getUTCDay(), calendarDate: date, isInstructionalDay, source: 'week' as const,
});
// Sun 15 … Sat 21 November 2026; Tuesday 17 is a holiday.
const DAYS = ['2026-11-15', '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21']
  .map((d) => day(d, d !== '2026-11-17' && d !== '2026-11-21'));
const r = (studentId: string, date: string, status: string) => ({ studentId, date, status: status as AttendanceStatus });

describe('attendanceBreakdowns', () => {
  const grades = new Map([['a', '1'], ['b', '1'], ['c', 'LKG'], ['d', '10']]);

  it('grades by each student\'s own grade, ÷ recorded not ÷ enrolled; a grade with no records has no rate', () => {
    const out = attendanceBreakdowns([
      r('a', '2026-11-16', 'present'), r('a', '2026-11-18', 'absent'),
      r('b', '2026-11-16', 'present'),
      r('c', '2026-11-16', 'half_day'),
      r('a', '2026-11-17', 'present'), // holiday: not counted
      r('x', '2026-11-16', 'absent'), // not enrolled this year
    ], grades, DAYS, [0, 1, 2, 3, 4, 5], PLATFORM_ATTENDANCE_COUNTING_POLICY);
    expect(out.byGrade).toEqual([
      { gradeLevel: '1', students: 2, attended: 2, recorded: 3, rate: 66.7 },
      { gradeLevel: '10', students: 1, attended: 0, recorded: 0, rate: null },
      { gradeLevel: 'LKG', students: 1, attended: 0.5, recorded: 1, rate: 50 },
    ]);
    expect([out.from, out.to]).toEqual(['2026-11-15', '2026-11-21']);
  });

  it('weekdays follow the school week, count only instructional days, and keep a weekday with no records', () => {
    const out = attendanceBreakdowns([
      r('a', '2026-11-15', 'present'), r('b', '2026-11-15', 'absent'),
      r('a', '2026-11-16', 'present'),
    ], grades, DAYS, [0, 1, 2, 3, 4, 5], PLATFORM_ATTENDANCE_COUNTING_POLICY);
    expect(out.byWeekday.map((w) => [w.weekday, w.days, w.recorded, w.rate])).toEqual([
      [0, 1, 2, 50], [1, 1, 1, 100], [2, 0, 0, null], [3, 1, 0, null], [4, 1, 0, null], [5, 1, 0, null],
    ]);
    const generic = attendanceBreakdowns([], grades, DAYS.filter((d) => d.weekday !== 0), [1, 2, 3, 4, 5], PLATFORM_ATTENDANCE_COUNTING_POLICY);
    expect(generic.byWeekday.map((w) => w.weekday)).toEqual([1, 2, 3, 4, 5]);
  });

  it('an instructional make-up day outside the school week is in both breakdowns', () => {
    const makeUp = DAYS.map((d) => (d.date === '2026-11-21' ? { ...d, isInstructionalDay: true } : d));
    const out = attendanceBreakdowns([r('a', '2026-11-21', 'present'), r('b', '2026-11-16', 'absent')], grades, makeUp, [0, 1, 2, 3, 4, 5], PLATFORM_ATTENDANCE_COUNTING_POLICY);
    expect(out.byWeekday.find((w) => w.weekday === 6)).toEqual({ weekday: 6, days: 1, attended: 1, recorded: 1, rate: 100 });
    const total = (rows: Array<{ recorded: number }>) => rows.reduce((n, x) => n + x.recorded, 0);
    expect(total(out.byWeekday)).toBe(total(out.byGrade));
  });
});

describe('overview contract (shared-types)', () => {
  it('keeps the day status, the breakdowns and the register fields of each classroom', () => {
    const summary = { date: '2026-11-18', schoolId: '00000000-0000-4000-8000-000000000001', totalStudents: 2, present: 1, absent: 1, late: 0, excused: 0, halfDay: 0, attendanceRate: 50 };
    const overview = {
      isInstructionalDay: false,
      reason: 'holiday',
      todaySummary: { ...summary, totalRecorded: 2 },
      sectionCompletion: {
        totalSections: 1, sectionsWithAttendance: 1,
        sections: [{ sectionId: 's', sectionNumber: '1', courseName: 'Science', studentCount: 2, recordedCount: 2, isComplete: true,
          meetsToday: false, keepsDailyRegister: true, expected: true }],
      },
      trend: [summary],
      periodAverages: { last7Days: 50, last30Days: 50, academicYear: 50 },
      atRiskStudents: [],
      totalAtRiskCount: 0,
      absenceBreakdown: { unexcused: 1, excused: 0, late: 0, halfDay: 0, remote: 0 },
      dayOfWeekPattern: {},
      breakdowns: attendanceBreakdowns([r('a', '2026-11-16', 'present')], new Map([['a', '1'], ['d', '10']]), DAYS, [0, 1, 2, 3, 4, 5], PLATFORM_ATTENDANCE_COUNTING_POLICY),
    };
    expect(attendanceOverviewResponseSchema.parse(overview)).toEqual(overview);
  });
});

describe('overview breakdowns', () => {
  it('are left out when the calendar or the records cannot be read', async () => {
    const svc = new AttendanceService({} as any, {} as any, {} as any, {} as any, undefined, { range: jest.fn().mockRejectedValue(new Error('down')) } as any) as any;
    await expect(svc.breakdowns({}, 'school', 'ay', '2026-10-20', '2026-11-19', { tenantId: 't' })).resolves.toBeUndefined();
    const noCalendar = new AttendanceService({} as any, {} as any, {} as any, {} as any) as any;
    await expect(noCalendar.breakdowns({}, 'school', 'ay', '2026-10-20', '2026-11-19', { tenantId: 't' })).resolves.toBeUndefined();
  });
});
