/// <reference types="node" />
/**
 * ATT-S0.01 (#1653): read-only attendance baseline and drift harness.
 * Run with `npx ts-node` (no npm script, so package.json stays untouched).
 *
 * Reads, for one school, year, date and month: the classrooms list (every
 * page), the sections summary and the attendance overview for the date, the
 * monthly report as JSON, the enrollment summary, and for every operational
 * classroom its roster on the date, its roster now and its attendance rows
 * for the date. `reconcile` (lib/attendance-baseline.ts) labels each reading
 * and reports drift; the report carries counts and categories only.
 *
 * Every request is a GET. The script never calls the IEMIS export or the
 * monthly report's `format=auto` (which logs a download).
 *
 *   export EDFORGE_API_BASE=… EDFORGE_JWT=<TenantAdmin id token>   # never committed
 *   npx ts-node --compiler-options '{"module":"commonjs"}' scripts/smoke-tests/attendance-baseline.ts --school <id> --year <id> --date <YYYY-MM-DD> \
 *     --month <YYYY-MM in the school's calendar> --confirm-tenant <tenant name> \
 *     [--environment non-prod|prod] [--report <path outside the repo>]
 * --date is always Gregorian. --month is a month of the school's own calendar:
 * a Bikram Sambat school (PABSON) takes e.g. 2083-08, and a Gregorian month
 * there is refused with 400 CALENDAR_MONTH_OUTSIDE_YEAR.
 * Exit 1 when the reads fail or drift is found, 2 on a usage error.
 */
import { writeFileSync } from 'fs';
import { flagOf, itemsOf, ok, sanitizationIssues, type ApiResult } from './lib/qa-harness';
import { setup, type Ctx } from './lib/wave1-run';
import { categoryOf, reconcile, renderBaseline, type BaselineSnapshot, type ClassroomRow, type SectionDay } from './lib/attendance-baseline';

const PAGE = 100;

async function read<T>(ctx: Ctx, label: string, res: Promise<ApiResult<T>>): Promise<T | undefined> {
  const r = await res;
  ctx.r.status(label, r, 200);
  return ok(r) ? r.body : undefined;
}

async function classrooms(ctx: Ctx): Promise<{ rows: ClassroomRow[]; truncated: boolean }> {
  const rows: ClassroomRow[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const body = await read<{ items: ClassroomRow[]; lastEvaluatedKey?: string; hasMore?: boolean }>(ctx, 'GET /academics/sections',
      ctx.api.get('/academics/sections', { schoolId: ctx.schoolId, academicYearId: ctx.yearId, limit: PAGE, cursor }));
    if (!body) return { rows, truncated: true };
    rows.push(...itemsOf<ClassroomRow>(body));
    if (!body.hasMore || !body.lastEvaluatedKey) return { rows, truncated: false };
    cursor = body.lastEvaluatedKey;
  }
  return { rows, truncated: true };
}

async function sectionDay(ctx: Ctx, sectionId: string, date: string): Promise<SectionDay> {
  const [asOf, now, att] = await Promise.all([
    ctx.api.get<{ students: { studentId: string }[] }>(`/academics/sections/${sectionId}/students`, { schoolId: ctx.schoolId, date }),
    ctx.api.get<{ students: { studentId: string }[] }>(`/academics/sections/${sectionId}/students`, { schoolId: ctx.schoolId }),
    ctx.api.get<{ items: { studentId: string }[]; hasMore?: boolean }>('/academics/section-attendance', { sectionId, schoolId: ctx.schoolId, date }),
  ]);
  const failed = [asOf, now, att].some((r) => !ok(r));
  if (failed) ctx.r.record('a classroom day read', 'fail', `roster on date ${asOf.status}, roster now ${now.status}, rows ${att.status}`);
  return {
    sectionId,
    roster: (asOf.body?.students ?? []).map((s) => s.studentId),
    currentRoster: (now.body?.students ?? []).map((s) => s.studentId),
    rows: itemsOf<{ studentId: string }>(att.body).map((r) => r.studentId),
    truncated: failed || att.body?.hasMore === true,
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (!['school', 'year', 'date', 'month', 'confirm-tenant'].every((f) => flagOf(argv, f))) {
    console.error('usage: see the header of scripts/smoke-tests/attendance-baseline.ts');
  }
  const ctx = await setup(argv, { script: 'ts-node scripts/smoke-tests/attendance-baseline.ts', required: ['school', 'year', 'date', 'month', 'confirm-tenant'] });
  const date = flagOf(argv, 'date')!;
  const month = flagOf(argv, 'month')!;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{4}-\d{2}$/.test(month)) {
    console.error('--date is a Gregorian YYYY-MM-DD and --month is YYYY-MM in the school\'s calendar (Bikram Sambat for PABSON)');
    process.exit(2);
  }

  ctx.r.section('reads');
  const list = await classrooms(ctx);
  const q = { schoolId: ctx.schoolId, academicYearId: ctx.yearId };
  const [summary, overview, monthly, enrollments] = await Promise.all([
    read<{ items: { sectionId: string }[] }>(ctx, 'GET /academics/sections/summary', ctx.api.get('/academics/sections/summary', { ...q, date })),
    read<{ sectionCompletion?: { totalSections: number; sectionsWithAttendance: number; sections: any[]; unavailable?: true } }>(ctx, 'GET /academics/attendance/overview',
      ctx.api.get('/academics/attendance/overview', { ...q, date })),
    read<{ rowCount: number; excludedTestRecords: number; schoolDays: number; missingClassroomDays: { date: string; sectionIds: string[] }[] }>(ctx,
      'GET /academics/attendance/monthly-report (format=json)', ctx.api.get('/academics/attendance/monthly-report', { ...q, calendarMonth: month, format: 'json' })),
    read<{ byStatus?: Record<string, number> }>(ctx, 'GET /academics/schools/{school}/years/{year}/enrollments/summary',
      ctx.api.get(`/academics/schools/${ctx.schoolId}/years/${ctx.yearId}/enrollments/summary`)),
  ]);

  const operational = list.rows.filter((c) => categoryOf(c) === 'operational').map((c) => c.sectionId);
  const sectionDays: SectionDay[] = [];
  for (let i = 0; i < operational.length; i += 5) {
    sectionDays.push(...(await Promise.all(operational.slice(i, i + 5).map((id) => sectionDay(ctx, id, date)))));
  }

  const completion = overview?.sectionCompletion;
  const snapshot: BaselineSnapshot = {
    date,
    month,
    classrooms: list.rows,
    classroomsTruncated: list.truncated,
    summarySectionIds: itemsOf<{ sectionId: string }>(summary).map((s) => s.sectionId),
    ...(completion && !completion.unavailable && { overview: completion }),
    ...(monthly && {
      monthly: {
        rowCount: monthly.rowCount,
        excludedTestRecords: monthly.excludedTestRecords,
        schoolDays: monthly.schoolDays,
        missingDays: monthly.missingClassroomDays.length,
        missingOnDate: monthly.missingClassroomDays.find((d) => d.date === date)?.sectionIds ?? [],
      },
    }),
    ...(enrollments?.byStatus && { enrollmentsByStatus: enrollments.byStatus }),
    sectionDays,
  };
  if (completion?.unavailable) ctx.r.record('the overview answered its section completion', 'fail', 'unavailable');

  const baseline = reconcile(snapshot);
  ctx.r.section('drift');
  ctx.r.expect('no drift between the attendance read surfaces', baseline.findings.length === 0,
    baseline.findings.map((f) => `${f.code} ${f.count}`).join(', ') || 'none');

  const report = renderBaseline(baseline, { environment: ctx.environment ?? 'unnamed', date, month, commit: process.env.GIT_COMMIT?.slice(0, 8) });
  const leaks = sanitizationIssues(report);
  if (leaks.length) throw new Error(`Refusing to print the report: it matches ${leaks.join(', ')}`);
  const path = flagOf(argv, 'report');
  if (path) writeFileSync(path, report);
  process.stdout.write(`\n${report}`);
  process.exit(ctx.r.failed() ? 1 : 0);
}

if (require.main === module) {
  main().catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
  });
}
