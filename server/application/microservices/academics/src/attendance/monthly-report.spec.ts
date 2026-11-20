/**
 * ACAD-7.B06 (#1250) — `GET /academics/attendance/monthly-report` keeps the
 * IEMIS export's gate (`attendance:export`) over the 14 personas, reads the
 * school-calendar month, scopes rows and fails rather than shortens a month.
 * DynamoDB Local: test/integration/monthly-report.integration.spec.ts.
 */
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { AttendanceController } from './attendance.controller';
import { MonthlyReportService } from './monthly-report.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
const calendarOf = (dates: string[]) => ({
  range: jest.fn().mockResolvedValue({ academicYearId: 'ay', calendarSystem: 'bikram_sambat', startDate: dates[0], endDate: dates[dates.length - 1], days: dates.map((date) => ({ date })) }),
});

function make(opts: { fail?: string; records?: Record<string, unknown>[]; inScope?: (id: string) => boolean } = {}) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn(async (_c: unknown, index: string, pk: string) => {
      if (index === 'GSI1') return { items: [{ studentId: 's1', gradeLevel: 'NUR' }] };
      if (opts.fail && pk.endsWith(opts.fail)) throw new Error('throttled');
      return { items: pk.endsWith('2026-10-17') ? opts.records ?? [] : [] };
    }),
  };
  const scope = { resolveScope: jest.fn().mockResolvedValue({}), filterByStudentScope: (_s: unknown, rows: Array<{ studentId: string }>) => rows.filter((r) => (opts.inScope ?? (() => true))(r.studentId)) };
  const calendar = calendarOf(['2026-10-17', '2026-10-18']);
  return { svc: new MonthlyReportService(ddb as any, scope as any, calendar as any), calendar };
}

describe('MonthlyReportService', () => {
  it('counts the month\'s records of the year, in the caller\'s scope, with the school grade', async () => {
    const { svc, calendar } = make({
      records: [
        { studentId: 's1', status: 'late', academicYearId: 'ay', studentName: 'A' },
        { studentId: 's2', status: 'excused', academicYearId: 'ay' },
        { studentId: 's3', status: 'absent', academicYearId: 'other-year' },
      ],
      inScope: (id) => id !== 's2',
    });
    const out = await svc.report(SCHOOL, { academicYearId: 'ay', calendarMonth: '2083-07' }, ctx);
    expect(calendar.range).toHaveBeenCalledWith(SCHOOL, { academicYearId: 'ay', calendarMonth: '2083-07' }, ctx);
    expect(out.rows).toEqual([{ studentId: 's1', studentName: 'A', gradeLevel: 'NUR', presentDays: 1, absentDays: 0, excusedDays: 0, totalSchoolDays: 1 }]);
    expect(out).toMatchObject({ calendarMonth: '2083-07', calendarSystem: 'bikram_sambat', startDate: '2026-10-17', endDate: '2026-10-18', rowCount: 1 });
  });

  it('an unreadable date is 503 MONTHLY_REPORT_INCOMPLETE, and calendarMonth is required', async () => {
    await expect(make({ fail: '2026-10-18' }).svc.report(SCHOOL, { calendarMonth: '2083-07' }, ctx))
      .rejects.toMatchObject({ status: 503, response: { code: 'MONTHLY_REPORT_INCOMPLETE', meta: { dates: ['2026-10-18'] } } });
    await expect(make().svc.report(SCHOOL, { calendarMonth: '' }, ctx)).rejects.toMatchObject({ status: 400, response: { code: 'INVALID_CALENDAR_MONTH' } });
  });
});

describe('GET /academics/attendance/monthly-report role table', () => {
  afterEach(() => jest.restoreAllMocks());

  it('attendance:export over the 14 personas, as POST /attendance/iemis-export', async () => {
    const run = (route: 'monthly' | 'iemis') => {
      const h = createAccessHarness({ service: 'academics' });
      const attendance = { getIemisAttendanceExport: jest.fn().mockResolvedValue({ rows: [] }) };
      const monthly = { report: jest.fn().mockResolvedValue({ rows: [] }) };
      const controller = new AttendanceController(attendance as never, {} as never, {} as never, monthly as never);
      return route === 'monthly'
        ? roleTable(h, { controller: AttendanceController, handler: AttendanceController.prototype.getMonthlyReport, query: { schoolId: SCHOOL } },
          (tenant, req) => controller.getMonthlyReport(SCHOOL, undefined, '2083-07', tenant as never, req))
        : roleTable(h, { controller: AttendanceController, handler: AttendanceController.prototype.getIemisAttendanceExport, query: { schoolId: SCHOOL } },
          (tenant, req) => controller.getIemisAttendanceExport(SCHOOL, '2026-11', '', tenant as never, req));
    };
    const table = await run('monthly');
    expect(table).toEqual(await run('iemis'));
    expect(table.Teacher).toBe(403);
    expect(table.Principal).toBe('allow');
  });
});
