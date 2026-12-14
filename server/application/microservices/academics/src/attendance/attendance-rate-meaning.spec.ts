/**
 * #1789/#1790/#1796 — one meaning for the day's rate (attended ÷ marked, with
 * coverage), the same figures with or without the year, null when nobody is
 * marked, off-day records flagged and kept out of period figures, unknown
 * statuses left out.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { AttendanceService } from './attendance.service';
import { DashboardService } from '../dashboard/dashboard.service';

const ctx = { tenantId: 'ten-1', userId: 'u-1', jwtToken: 'jwt' } as any;
const YEAR = { yearId: 'ay', startDate: '2026-04-14', endDate: '2027-04-13', isCurrent: true };
const ids = (n: number, p = 's') => Array.from({ length: n }, (_, i) => `${p}${i + 1}`);

function build(
  byDate: Record<string, Array<{ studentId: string; status: string }>>,
  opts: { enrolled?: string[]; instructional?: string[] } = {},
) {
  const enrolled = (opts.enrolled ?? ids(4)).map((studentId) => ({ studentId, status: 'enrolled', entityType: 'ENROLLMENT', gradeLevel: '1' }));
  const queryGSI = jest.fn<any>(async (...args: any[]) => {
    if (args[3] !== 'SCH_ATTEND#') return { items: String(args[3]).startsWith('ENROLLMENT#ay') ? enrolled : [] };
    const date = String(args[2]).split('#DATE#')[1];
    return { items: (byDate[date] ?? []).map((r) => ({ ...r, date })) };
  });
  const calendar = {
    range: jest.fn<any>(async (_s: string, q: { from: string; to: string }) => ({
      days: (opts.instructional ?? []).filter((d) => d >= q.from && d <= q.to).map((date) => ({ date, isInstructionalDay: true })),
    })),
  };
  const identity = {
    getAcademicYears: jest.fn<any>().mockResolvedValue([YEAR]),
    getCurrentAcademicYear: jest.fn<any>().mockResolvedValue(YEAR),
    getTenantTimezone: jest.fn<any>().mockResolvedValue('Asia/Kathmandu'),
  };
  const scope = { resolveScope: jest.fn<any>().mockResolvedValue({ type: 'school' }), filterByStudentScope: (_s: unknown, a: unknown[]) => a };
  const svc = new (AttendanceService as any)({ getClient: jest.fn<any>().mockResolvedValue({}), queryGSI }, {}, identity, scope, undefined, calendar);
  svc.sectionCompletion = jest.fn<any>().mockResolvedValue({ sections: [], totalSections: 0, sectionsWithAttendance: 0 });
  svc.getAttendanceAlerts = jest.fn<any>().mockResolvedValue({ alerts: [], totalAtRiskCount: 0, hasMore: false });
  svc.breakdowns = jest.fn<any>().mockResolvedValue(undefined);
  svc.resolvedPolicy = jest.fn<any>().mockResolvedValue({ policy: undefined, mode: undefined });
  svc.countingPolicy = jest.fn<any>().mockResolvedValue(undefined);
  return { svc, identity };
}

describe('daily rate meaning (#1789)', () => {
  const day = { '2026-12-13': [...ids(9).map((studentId) => ({ studentId, status: 'present' })), ...['s10', 's11', 's12'].map((studentId) => ({ studentId, status: 'absent' }))] };

  it('the same date gives the same rate and coverage with and without the year', async () => {
    const { svc } = build(day, { enrolled: ids(265) });
    const withYear = await svc.getDailyAttendanceSummary('sch', '2026-12-13', ctx, 'ay');
    const without = await svc.getDailyAttendanceSummary('sch', '2026-12-13', ctx);
    for (const s of [withYear, without]) {
      expect(s).toMatchObject({ attendanceRate: 75, markedRate: 75, totalRecorded: 12, totalStudents: 265, coveragePct: 4.53, expectedRate: 3.4 });
    }
  });

  it('a day nobody marked has no rate, not 0%', async () => {
    const { svc } = build({}, { enrolled: ids(4) });
    const s = await svc.getDailyAttendanceSummary('sch', '2026-12-13', ctx, 'ay');
    expect(s).toMatchObject({ attendanceRate: null, markedRate: null, coveragePct: 0, dayState: 'unmarked' });
  });

  it('a status outside the enum is an anomaly, counted in no bucket (#1796)', async () => {
    const { svc } = build({ '2026-12-13': [{ studentId: 's1', status: 'present' }, { studentId: 's2', status: 'absent' }, { studentId: 's3', status: 'weird' }] });
    const s = await svc.getDailyAttendanceSummary('sch', '2026-12-13', ctx, 'ay');
    expect(s).toMatchObject({ attendanceRate: 50, totalRecorded: 2, present: 1, absent: 1, unknownStatusRecords: 1 });
  });
});

describe('overview period figures (#1790)', () => {
  // 2026-12-13 is a Sunday: every classroom marked, 20 of 22 present (≈91%).
  // 12-09, 12-10, 12-11: one classroom of 1 student marked out of 22. 12-12 (Saturday) is an off day with stray records.
  const instructional = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-13'];
  const full = [...ids(20).map((studentId) => ({ studentId, status: 'present' })), { studentId: 's21', status: 'absent' }, { studentId: 's22', status: 'absent' }];
  const one = [{ studentId: 's1', status: 'present' }];
  const byDate = { '2026-12-09': one, '2026-12-10': one, '2026-12-11': one, '2026-12-12': [{ studentId: 's1', status: 'absent' }], '2026-12-13': full };

  it('a fully marked day plus three thinly marked days reads near 91% with its coverage, not 25%', async () => {
    const { svc } = build(byDate, { enrolled: ids(22), instructional });
    const o = await svc.getAttendanceOverview('sch', 'ay', '2026-12-13', ctx);
    expect(o.periodAverages.last7Days).toBeCloseTo(92, 0);
    expect(o.periodAverages.last30Days).toBeCloseTo(92, 0);
    expect(o.periodMetrics.last7Days).toMatchObject({ schoolDays: 6, offDaysWithRecords: 1, unmarkedDays: 2 });
    expect(o.periodMetrics.last7Days.coveragePct).toBeLessThan(25);
  });

  it('records on the off day are flagged, not averaged, and the weekday pattern skips them', async () => {
    const { svc } = build(byDate, { enrolled: ids(22), instructional });
    const o = await svc.getAttendanceOverview('sch', 'ay', '2026-12-13', ctx);
    expect(o.trend.find((d: any) => d.date === '2026-12-12')).toMatchObject({ offDay: true });
    expect(o.trend.some((d: any) => d.dayState === 'unmarked')).toBe(false);
    expect(o.dayOfWeekPattern.Saturday).toBeUndefined();
    expect(o.dayOfWeekPattern.Sunday.avgRate).toBeCloseTo(90.91, 1);
  });

  it('without a year the overview resolves the year holding the date', async () => {
    const { svc, identity } = build(byDate, { enrolled: ids(22), instructional });
    const o = await svc.getAttendanceOverview('sch', undefined, '2026-12-13', ctx);
    expect(identity.getAcademicYears).toHaveBeenCalled();
    expect(o.todaySummary).toMatchObject({ totalStudents: 22, coveragePct: 100 });
  });
});

describe('academics dashboard reads the same daily figure (#1796)', () => {
  it('dashboard and attendance overview give the same rate and coverage for the same day', async () => {
    const day = { '2026-12-13': [{ studentId: 's1', status: 'present' }, { studentId: 's2', status: 'half_day' }, { studentId: 's3', status: 'mystery' }] };
    const { svc } = build(day, { enrolled: ids(4), instructional: ['2026-12-13'] });
    const db = { getClient: jest.fn<any>().mockResolvedValue({}), queryGSI: jest.fn<any>().mockResolvedValue({ items: [] }) };
    const scope = { resolveScope: jest.fn<any>().mockResolvedValue({ type: 'school' }), filterByStudentScope: (_s: unknown, a: unknown[]) => a };
    const dash = await new DashboardService(db as never, scope as never, undefined, svc).getOverview('sch', 'ay', '2026-12-13', ctx);
    const overview = await svc.getAttendanceOverview('sch', 'ay', '2026-12-13', ctx);
    expect(dash.attendance).toMatchObject({ attendanceRate: 75, coveragePct: 50, totalRecorded: 2, unknownStatusRecords: 1 });
    expect(dash.attendance?.attendanceRate).toBe(overview.todaySummary.attendanceRate);
  });
});
