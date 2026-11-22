/// <reference types="node" />
/**
 * Academics Core production smoke — `npm run smoke:academics-core` (ACAD-10.B04).
 *
 * Walks the Academics Core read routes (S1–S10) on one school of a deployed
 * environment with a TenantAdmin token, and writes a sanitized report: per
 * probe, the route template, the status, the row count and the time. Every
 * probe is a GET, except the ACAD-10.B03 repair dry run, which writes nothing
 * by contract (no `apply`). A probe whose arguments were not given is skipped,
 * never guessed. A parked feature's probes (S9 messaging, whose flags stay off
 * while it is parked) are skipped and reported as such unless the run passes
 * `--include messaging`.
 *
 * The report carries no tenant id, school id, student id, hostname, email or
 * token: ids appear only as `{schoolId}`-style placeholders, and the report is
 * checked with the same patterns as `npm run lint:deploy-evidence` before it
 * is written. A sanitized report may be summarised in docs/deploys/INDEX.md;
 * the raw run never is.
 *
 * Run it on the non-production environment first (CLAUDE.md deploy ladder),
 * then on production after the human approval gate:
 *   export EDFORGE_API_BASE=<api gateway invoke url>      # never committed
 *   export EDFORGE_JWT=<TenantAdmin id token>             # never committed
 *   npm run smoke:academics-core -- --school <schoolId> [--year <academicYearId>] \
 *     [--calendar-month <YYYY-MM>] [--from <YYYY-MM-DD> --to <YYYY-MM-DD>] [--report <path outside the repo>] \
 *     [--include messaging]
 * `--calendar-month` is a month of the school's own calendar (a BS month such
 * as 2083-08 on a Bikram Sambat school). Without it, and with `--year`, the
 * month holding today is derived from the calendar system the school-calendar
 * route reports.
 * Exit 1 when any probe that ran did not answer 2xx.
 */
import { writeFileSync } from 'fs';
import { calendarMonthOf } from './lib/academics-contracts';

export type Arg = 'school' | 'year' | 'calendarMonth' | 'from' | 'to';

export interface Probe {
  /** The ticket whose route this proves. */
  ticket: string;
  method: 'GET' | 'POST';
  /** Route template; `{school}`, `{year}` … are filled from the arguments. */
  path: string;
  query?: Record<string, Arg>;
  body?: Record<string, Arg>;
  needs: Arg[];
  /** A parked feature's probe: skipped unless the run names that feature with `--include <feature>`. */
  parked?: 'messaging';
}

export const PROBES: Probe[] = [
  { ticket: 'ACAD-2.B04', method: 'GET', path: '/academics/courses/usage', query: { schoolId: 'school', academicYearId: 'year' }, needs: ['school', 'year'] },
  { ticket: 'ACAD-3.B08', method: 'GET', path: '/academics/sections/grade-mismatches', query: { schoolId: 'school' }, needs: ['school'] },
  { ticket: 'ACAD-3.B09', method: 'GET', path: '/academics/sections', query: { schoolId: 'school' }, needs: ['school'] },
  { ticket: 'ACAD-5.B01', method: 'GET', path: '/academics/students', query: { schoolId: 'school' }, needs: ['school'] },
  { ticket: 'ACAD-5.B05', method: 'GET', path: '/academics/students/duplicate-candidates', query: { schoolId: 'school' }, needs: ['school'] },
  { ticket: 'ACAD-5.B12', method: 'GET', path: '/academics/schools/{school}/movements', query: { from: 'from', to: 'to' }, needs: ['school', 'from', 'to'] },
  { ticket: 'ACAD-6.B09', method: 'GET', path: '/academics/students/import/jobs', query: { schoolId: 'school' }, needs: ['school'] },
  { ticket: 'ACAD-1.B10', method: 'GET', path: '/academics/attendance/chronic', query: { schoolId: 'school', academicYearId: 'year', startDate: 'from', endDate: 'to' }, needs: ['school', 'year', 'from', 'to'] },
  { ticket: 'ACAD-7.B01', method: 'GET', path: '/academics/attendance/school-calendar', query: { schoolId: 'school', academicYearId: 'year', calendarMonth: 'calendarMonth' }, needs: ['school', 'year', 'calendarMonth'] },
  { ticket: 'ACAD-7.B06', method: 'GET', path: '/academics/attendance/monthly-report', query: { schoolId: 'school', academicYearId: 'year', calendarMonth: 'calendarMonth' }, needs: ['school', 'year', 'calendarMonth'] },
  { ticket: 'ACAD-8.B01', method: 'GET', path: '/academics/content-standards', query: { schoolId: 'school' }, needs: ['school'] },
  { ticket: 'ACAD-8.B06', method: 'GET', path: '/academics/learning-standards/coverage', query: { schoolId: 'school', academicYearId: 'year' }, needs: ['school', 'year'] },
  { ticket: 'ACAD-9.B01', method: 'GET', path: '/messages/settings', query: { schoolId: 'school' }, needs: ['school'], parked: 'messaging' },
  { ticket: 'ACAD-9.B02', method: 'GET', path: '/messages/guardians/absence/template', query: { schoolId: 'school' }, needs: ['school'], parked: 'messaging' },
  { ticket: 'ACAD-10.B01', method: 'GET', path: '/academics/audit', query: { schoolId: 'school' }, needs: ['school'] },
  { ticket: 'ACAD-10.B03', method: 'POST', path: '/academics/repairs/section-counters', body: { schoolId: 'school' }, needs: ['school'] },
];

export interface ProbeResult {
  ticket: string;
  method: string;
  path: string;
  status: number | 'skipped' | 'error';
  count?: number;
  ms?: number;
  note?: string;
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; json(): Promise<unknown> }>;

export function fill(template: string, args: Partial<Record<Arg, string>>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: Arg) => encodeURIComponent(args[k] ?? ''));
}

export function urlOf(base: string, probe: Probe, args: Partial<Record<Arg, string>>): string {
  const qs = new URLSearchParams(Object.entries(probe.query ?? {}).map(([k, a]): [string, string] => [k, args[a] ?? '']));
  const q = qs.toString();
  return `${base.replace(/\/$/, '')}${fill(probe.path, args)}${q ? `?${q}` : ''}`;
}

/** Rows in a list answer (`items`, `sections`, `data` or a bare array), or none. */
export function countOf(body: unknown): number | undefined {
  if (Array.isArray(body)) return body.length;
  const b = body as Record<string, unknown> | null;
  for (const k of ['items', 'sections', 'data', 'students', 'groups']) if (b && Array.isArray(b[k])) return (b[k] as unknown[]).length;
  return undefined;
}

export async function runProbes(
  fetchImpl: Fetch, base: string, token: string, args: Partial<Record<Arg, string>>, probes = PROBES, now: () => number = Date.now,
  include: ReadonlyArray<string> = [],
): Promise<ProbeResult[]> {
  const out: ProbeResult[] = [];
  for (const probe of probes) {
    const row: ProbeResult = { ticket: probe.ticket, method: probe.method, path: probe.path, status: 'skipped' };
    out.push(row);
    if (probe.parked && !include.includes(probe.parked)) {
      row.note = `skipped (${probe.parked} parked)`;
      continue;
    }
    const missing = probe.needs.filter((a) => !args[a]);
    if (missing.length) {
      row.note = `needs --${missing.join(', --')}`;
      continue;
    }
    const started = now();
    try {
      const res = await fetchImpl(urlOf(base, probe, args), {
        method: probe.method,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(probe.body && { 'Content-Type': 'application/json' }) },
        ...(probe.body && { body: JSON.stringify(Object.fromEntries(Object.entries(probe.body).map(([k, a]) => [k, args[a]]))) }),
      });
      row.status = res.status;
      row.ms = now() - started;
      const count = countOf(await res.json().catch(() => undefined));
      if (count !== undefined) row.count = count;
    } catch (err) {
      row.status = 'error';
      row.ms = now() - started;
      row.note = (err as { name?: string })?.name ?? 'error';
    }
  }
  return out;
}

/** The patterns `scripts/lint/check-deploy-evidence-hygiene.sh` refuses, plus bearer tokens and URLs. */
const FORBIDDEN: Array<[string, RegExp]> = [
  ['a UUID', /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i],
  ['an ARN', /arn:aws/i],
  ['an account id', /(?<![0-9])[0-9]{12}(?![0-9])/],
  ['an email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/],
  ['a JWT', /eyJ[A-Za-z0-9_-]{10,}/],
  ['an AWS host', /amazonaws\.com/i],
  ['a URL', /https?:\/\//i],
];

/**
 * The school-calendar month holding `date` in `--year`, from the calendar
 * system and bounds the school-calendar route reports; a date outside the
 * year falls back to its nearest end, so a past or future `--year` still gets
 * one of its own months. Undefined if it cannot be read.
 */
export async function derivedCalendarMonth(fetchImpl: Fetch, base: string, token: string, args: { school?: string; year?: string }, date: string): Promise<string | undefined> {
  if (!args.school || !args.year) return undefined;
  const qs = new URLSearchParams({ schoolId: args.school, academicYearId: args.year });
  try {
    const res = await fetchImpl(`${base.replace(/\/$/, '')}/academics/attendance/school-calendar?${qs}`, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
    const body = (await res.json().catch(() => undefined)) as { calendarSystem?: string; startDate?: string; endDate?: string } | undefined;
    if (res.status !== 200 || !body?.calendarSystem || !body.startDate || !body.endDate) return undefined;
    const day = date < body.startDate ? body.startDate : date > body.endDate ? body.endDate : date;
    return calendarMonthOf(day, body.calendarSystem);
  } catch {
    return undefined;
  }
}

/** Exit 1 when any probe that ran did not answer 2xx; a skipped probe never fails the run. */
export function failed(results: ProbeResult[]): boolean {
  return results.some((r) => r.status === 'error' || (typeof r.status === 'number' && (r.status < 200 || r.status >= 300)));
}

export function sanitizationIssues(text: string): string[] {
  return FORBIDDEN.filter(([, re]) => re.test(text)).map(([kind]) => kind);
}

export function renderReport(results: ProbeResult[], meta: { environment: (typeof ENVIRONMENTS)[number] | 'unnamed'; date: string; commit?: string }): string {
  const ran = results.filter((r) => typeof r.status === 'number' || r.status === 'error');
  const ok = ran.filter((r) => typeof r.status === 'number' && r.status >= 200 && r.status < 300);
  const lines = [
    `# Academics Core smoke — ${meta.environment}, ${meta.date}${meta.commit ? `, ${meta.commit}` : ''}`,
    '',
    `${ok.length} of ${ran.length} probes answered 2xx; ${results.length - ran.length} skipped.`,
    '',
    '| Ticket | Route | Status | Rows | ms | Note |',
    '|---|---|---|---|---|---|',
    ...results.map((r) => `| ${r.ticket} | ${r.method} ${r.path} | ${r.status} | ${r.count ?? ''} | ${r.ms ?? ''} | ${r.note ?? ''} |`),
    '',
  ];
  const text = lines.join('\n');
  const issues = sanitizationIssues(text);
  if (issues.length) throw new Error(`smoke report is not sanitized: it contains ${issues.join(', ')}`);
  return text;
}

/** The report header names the environment only as one of these labels, so a hostname cannot land in it. */
export const ENVIRONMENTS = ['non-prod', 'prod'] as const;

export function parseArgs(argv: string[]): Partial<Record<Arg, string>> & { report?: string; environment?: (typeof ENVIRONMENTS)[number]; include: string[] } {
  const flag = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return {
    school: flag('school'), year: flag('year'), calendarMonth: flag('calendar-month'), from: flag('from'), to: flag('to'),
    report: flag('report'),
    environment: ENVIRONMENTS.find((e) => e === flag('environment')),
    include: argv.flatMap((a, i) => (a === '--include' && argv[i + 1] ? [argv[i + 1]] : [])),
  };
}

async function main(): Promise<void> {
  const base = process.env.EDFORGE_API_BASE;
  const token = process.env.EDFORGE_JWT;
  const args = parseArgs(process.argv.slice(2));
  if (!base || !token || !args.school || (process.argv.includes('--environment') && !args.environment)) {
    console.error('usage: EDFORGE_API_BASE=… EDFORGE_JWT=… npm run smoke:academics-core -- --school <schoolId> [--year …] [--calendar-month …] [--from … --to …] [--report <path>] [--environment non-prod|prod] [--include messaging]');
    process.exit(2);
  }
  const fetchImpl = globalThis.fetch as unknown as Fetch;
  args.calendarMonth ??= await derivedCalendarMonth(fetchImpl, base, token, args, new Date().toISOString().slice(0, 10));
  const results = await runProbes(fetchImpl, base, token, args, PROBES, Date.now, args.include);
  const report = renderReport(results, { environment: args.environment ?? 'unnamed', date: new Date().toISOString().slice(0, 10), commit: process.env.GIT_COMMIT?.slice(0, 8) });
  if (args.report) writeFileSync(args.report, report);
  process.stdout.write(report);
  process.exit(failed(results) ? 1 : 0);
}

if (require.main === module) void main();
