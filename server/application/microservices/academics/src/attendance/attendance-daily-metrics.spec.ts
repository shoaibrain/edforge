/**
 * #1674 — daily expected/marked rates on the shared library, the trend keeps
 * unmarked school days and marks unavailable ones, and period averages are
 * weighted by expected student-days, not a mean of daily rates.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { AttendanceService, periodMetric } from './attendance.service';

const ctx = { tenantId: 'ten-1', userId: 'u-1', jwtToken: 'jwt' } as any;
const school = { resolveScope: jest.fn<any>().mockResolvedValue({ type: 'school' }), filterByStudentScope: (_s: unknown, a: unknown[]) => a };
const enrolled = [
  ...['s1', 's2', 's3', 's4'].map((studentId) => ({ studentId, status: 'enrolled', entityType: 'ENROLLMENT', gradeLevel: '1' })),
  { studentId: 'test', status: 'enrolled', entityType: 'ENROLLMENT', gradeLevel: '1', isTestRecord: true },
];

function build(byDate: Record<string, Array<{ studentId: string; status: string }>>, opts: { failDate?: string; instructional?: string[] } = {}) {
  const queryGSI = jest.fn<any>(async (...args: any[]) => {
    if (args[3] !== 'SCH_ATTEND#') return { items: enrolled };
    const date = String(args[2]).split('#DATE#')[1];
    if (date === opts.failDate) throw new Error('throttled');
    return { items: (byDate[date] ?? []).map((r) => ({ ...r, date })) };
  });
  const calendar = {
    range: jest.fn<any>(async (_s: string, q: { from: string; to: string }) => ({
      days: (opts.instructional ?? []).filter((d) => d >= q.from && d <= q.to).map((date) => ({ date, isInstructionalDay: true })),
    })),
  };
  const svc = new (AttendanceService as any)({ getClient: jest.fn<any>().mockResolvedValue({}), queryGSI }, {}, {}, school, undefined, calendar);
  return { svc };
}

describe('daily metrics (#1674)', () => {
  it('a partially marked day shows its expected rate and its coverage; test records are not members', async () => {
    const { svc } = build({ '2026-12-13': [{ studentId: 's1', status: 'present' }, { studentId: 's2', status: 'half_day' }] });
    const day = await svc.getDailyAttendanceSummary('sch-1', '2026-12-13', ctx, 'ay');
    expect(day).toMatchObject({ totalStudents: 4, expectedStudents: 4, recordedStudents: 2, attendedWeight: 1.5, expectedRate: 37.5, markedRate: 75, coveragePct: 50, dayState: 'recorded' });
  });
});

describe('trend over school days (#1674)', () => {
  const instructional = ['2026-12-13', '2026-12-14', '2026-12-15'];
  it('keeps an unmarked school day, marks a failed read unavailable, and leaves an empty no-school day out', async () => {
    const { svc } = build(
      { '2026-12-13': [{ studentId: 's1', status: 'present' }], '2026-12-12': [] },
      { failDate: '2026-12-15', instructional },
    );
    const trend = await svc.getAttendanceTrend('sch-1', '2026-12-12', '2026-12-15', ctx, 'ay', { schoolDays: true });
    expect(trend.map((d: any) => [d.date, d.dayState, d.expectedRate])).toEqual([
      ['2026-12-13', 'recorded', 25],
      ['2026-12-14', 'unmarked', 0],
      ['2026-12-15', 'unavailable', null],
    ]);
    expect(trend[1]).toMatchObject({ coveragePct: 0, markedRate: null });
  });

  it('without schoolDays only recorded days come back, as before', async () => {
    const { svc } = build({ '2026-12-13': [{ studentId: 's1', status: 'present' }] }, { instructional });
    const trend = await svc.getAttendanceTrend('sch-1', '2026-12-12', '2026-12-15', ctx, 'ay');
    expect(trend.map((d: any) => d.date)).toEqual(['2026-12-13']);
  });
});

describe('periodMetric — weighted, never a mean of daily rates (#1674)', () => {
  it('weighs each day by its expected students', () => {
    const days = [
      { expectedStudents: 10, recordedStudents: 10, attendedWeight: 10, dayState: 'recorded' },
      { expectedStudents: 30, recordedStudents: 15, attendedWeight: 15, dayState: 'recorded' },
      { expectedStudents: 40, recordedStudents: 0, attendedWeight: 0, dayState: 'unmarked' },
      { dayState: 'unavailable' },
    ] as any[];
    // mean of daily expected rates = (100 + 50 + 0) / 3 = 50; weighted = 25 / 80 = 31.25 -> 31.3
    expect(periodMetric(days)).toEqual({ schoolDays: 3, unmarkedDays: 1, unavailableDays: 1, offDaysWithRecords: 0, expectedRate: 31.3, markedRate: 100, coveragePct: 31.3 });
    expect(periodMetric([])).toMatchObject({ expectedRate: null, markedRate: null, coveragePct: null });
  });
});
