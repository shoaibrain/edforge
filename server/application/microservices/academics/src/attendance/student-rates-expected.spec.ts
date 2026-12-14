/**
 * #1673, #1670 — a student's list rate, profile summary and trend are over the
 * school days inside their enrollment span: orphan, pending, test and
 * out-of-span records never count, and an unmarked day is "unknown", shown as
 * coverage, never as an absence (markedRate is the per-student headline).
 */
import { describe, expect, it, jest } from '@jest/globals';
import { PLATFORM_ATTENDANCE_COUNTING_POLICY, studentListAttendanceRateSchema, studentAttendanceSummarySchema } from '@aibrains/shared-types';
import { AttendanceService } from './attendance.service';

const ctx = { tenantId: 'ten-1', userId: 'u-1', jwtToken: 'jwt' } as any;
const W = ['2026-04-12', '2026-04-13', '2026-04-14', '2026-04-15', '2026-04-16'];
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const S3 = '33333333-3333-4333-8333-333333333333';
const ORPHAN = '44444444-4444-4444-8444-444444444444';
const OPEN = [{ from: '2026-04-01', to: '9999-12-31' }];

type Rec = { studentId: string; date: string; status: string; schoolId?: string };

function build(records: Rec[], members: Array<[string, { gradeLevel: string; spans: { from: string; to: string }[] }]>, dates: string[] | null = W) {
  const byDate = (d: string) => records.filter((r) => r.date === d);
  const dynamo = {
    getClient: jest.fn<any>().mockResolvedValue({}),
    queryGSI: jest.fn<any>().mockImplementation(async (_c: unknown, _i: unknown, key: string) => ({ items: byDate(String(key).split('#').pop() as string), lastEvaluatedKey: undefined })),
  };
  const svc = new AttendanceService(dynamo as never, {} as never, { getTenantTimezone: jest.fn<any>().mockResolvedValue('Asia/Kathmandu') } as never, {} as never) as any;
  svc.dataScopeService = { filterByStudentScope: (_s: unknown, r: unknown) => r, resolveScope: jest.fn<any>().mockResolvedValue({}) };
  svc.resolvedPolicy = jest.fn<any>().mockResolvedValue({ policy: PLATFORM_ATTENDANCE_COUNTING_POLICY });
  svc.countingPolicy = jest.fn<any>().mockResolvedValue(PLATFORM_ATTENDANCE_COUNTING_POLICY);
  svc.yearMembers = jest.fn<any>().mockResolvedValue(new Map(members));
  svc.instructionalDatesThroughToday = jest.fn<any>().mockResolvedValue(dates);
  svc.yearForDate = jest.fn<any>().mockResolvedValue('ay-1');
  return svc;
}
const rates = (svc: any, studentIds?: string[]) =>
  svc.getStudentRates('sch-1', { studentIds, academicYearId: 'ay-1', startDate: W[0], endDate: W[4], scope: {} }, ctx);

describe('getStudentRates over expected school days (#1673)', () => {
  it('F1-style: unmarked days lower coverage and expectedRate, never the marked rate', async () => {
    const svc = build(
      [
        ...['present', 'absent', 'present', 'absent', 'present'].map((status, i) => ({ studentId: S1, date: W[i], status })),
        ...['present', 'late', 'early_departure'].map((status, i) => ({ studentId: S2, date: W[i], status })),
      ],
      [[S1, { gradeLevel: '5', spans: OPEN }], [S2, { gradeLevel: '5', spans: OPEN }], [S3, { gradeLevel: '5', spans: OPEN }]],
    );
    const { rates: out } = await rates(svc);
    expect(out.get(S1)).toMatchObject({ expectedDays: 5, recordedDays: 5, attendedDays: 3, expectedRate: 60, markedRate: 60, coveragePct: 100, rate: 60 });
    expect(out.get(S2)).toMatchObject({ expectedDays: 5, recordedDays: 3, attendedDays: 3, expectedRate: 60, markedRate: 100, coveragePct: 60, rate: 100 });
    expect(out.get(S3)).toMatchObject({ expectedDays: 5, recordedDays: 0, attendedDays: 0, expectedRate: 0, markedRate: null, coveragePct: 0, rate: null });
    for (const r of out.values()) expect(studentListAttendanceRateSchema.parse(r)).toEqual(r);
  });

  it('records before entry, after exit, off the school days, and for orphans are not counted', async () => {
    const svc = build(
      [
        { studentId: S1, date: W[0], status: 'present' }, // before entry
        { studentId: S1, date: W[2], status: 'present' },
        { studentId: S1, date: W[3], status: 'absent' },
        { studentId: S1, date: '2026-04-18', status: 'present' }, // Saturday, not a school day
        { studentId: S1, date: W[4], status: 'present' }, // after exit
        { studentId: ORPHAN, date: W[1], status: 'present' },
      ],
      [[S1, { gradeLevel: '5', spans: [{ from: W[1], to: W[3] }] }]],
    );
    const { rates: out } = await rates(svc, [S1, ORPHAN]);
    expect(out.get(S1)).toMatchObject({ expectedDays: 3, recordedDays: 2, attendedDays: 1, markedRate: 50, expectedRate: 33.3, coveragePct: 66.7 });
    expect(out.has(ORPHAN)).toBe(false);
  });

  it('a half day weighs 0.5 and a date with two records counts once', async () => {
    const svc = build(
      [{ studentId: S1, date: W[0], status: 'absent' }, { studentId: S1, date: W[0], status: 'half_day' }],
      [[S1, { gradeLevel: '5', spans: OPEN }]],
    );
    expect((await rates(svc, [S1])).rates.get(S1)).toMatchObject({ recordedDays: 1, attendedDays: 0.5, markedRate: 50 });
  });

  it('keeps the recorded-day rate, without the new fields, when the calendar cannot be read', async () => {
    const svc = build([{ studentId: S1, date: W[0], status: 'present' }], [[S1, { gradeLevel: '5', spans: OPEN }]], null);
    const r = (await rates(svc, [S1])).rates.get(S1);
    expect(r).toMatchObject({ presentDays: 1, recordedDays: 1, rate: 100 });
    expect(r).not.toHaveProperty('expectedDays');
  });
});

describe('getStudentTrends over expected school days (#1673)', () => {
  it('counts only in-span school-day marks and reports expectedDays and coverage', async () => {
    const svc = build(
      [
        { studentId: S1, date: W[0], status: 'absent' }, // before entry
        { studentId: S1, date: W[2], status: 'present' },
        { studentId: S1, date: W[3], status: 'present' },
        { studentId: ORPHAN, date: W[3], status: 'present' },
      ],
      [[S1, { gradeLevel: '5', spans: [{ from: W[1], to: '9999-12-31' }] }]],
    );
    const out = await svc.getStudentTrends('sch-1', [S1, ORPHAN], W[0], W[4], ctx);
    expect(out.trends[S1]).toMatchObject({ rate: 100, totalDays: 2, expectedDays: 4, coveragePct: 50 });
    expect(out.trends[ORPHAN]).toBeUndefined();
  });
});

describe('getStudentAttendanceSummary expected-day fields (#1673)', () => {
  it('adds expectedDays, recordedDays, expectedRate, markedRate and coveragePct next to the unchanged attendanceRate', async () => {
    const svc = build([], [[S1, { gradeLevel: '5', spans: OPEN }]]);
    svc.dataScopeService = { resolveScope: jest.fn<any>().mockResolvedValue({}), checkStudentInScope: jest.fn<any>().mockResolvedValue(true) };
    svc.getStudentAttendance = jest.fn<any>().mockResolvedValue([
      { date: W[0], status: 'present' }, { date: W[1], status: 'absent' }, { date: W[2], status: 'present' },
    ]);
    svc.identityClient = { getTenantTimezone: jest.fn<any>().mockResolvedValue('Asia/Kathmandu'), getAcademicYears: jest.fn<any>().mockResolvedValue([]) };
    const out = await svc.getStudentAttendanceSummary(S1, S2, S3, W[0], W[4], ctx, 'Elina');
    expect(out).toMatchObject({ attendanceRate: 66.67, expectedDays: 5, recordedDays: 3, expectedRate: 40, markedRate: 66.7, coveragePct: 60 });
    expect(studentAttendanceSummarySchema.parse(out)).toEqual(out);
  });
});
