/// <reference types="node" />
/**
 * Setup and shared steps of the Wave 1 QA scripts: argument and token
 * checks, the test-tenant guard, reading the school and the year, admitting
 * fresh QA students, counting audit rows, and comparing the grade overview
 * with a local recomputation.
 */
import { randomUUID } from 'crypto';
import { writeFileSync } from 'fs';
import {
  Api,
  apiBaseFromEnv,
  assertRoleToken,
  assertTestTenant,
  environmentOf,
  flagOf,
  itemsOf,
  newRunId,
  ok,
  pollUntil,
  Recorder,
  renderChecks,
  statusText,
  tenantOfToken,
  type ApiResult,
  type Environment,
  type FetchLike,
} from './qa-harness';
import {
  admissionBody,
  calendarMonthOf,
  courseBody,
  recomputeCoursePerformance,
  sectionBody,
  samePerformance,
  schoolGrade,
  type CoursePerformance,
  type OverviewGrade,
} from './academics-contracts';

export interface RoleApis {
  teacher?: Api;
  accountant?: Api;
}

export interface Ctx {
  api: Api;
  roles: RoleApis;
  r: Recorder;
  runId: string;
  /** ISO instant the run began: audit reads start here. */
  since: string;
  schoolId: string;
  yearId: string;
  termId?: string;
  otherSchoolId?: string;
  enabledGradeLevels: string[];
  grade: string;
  year: { startDate: string; endDate: string };
  /** A date inside the year: today when the year holds it, else its first day. */
  entryDate: string;
  argv: string[];
  environment?: Environment;
}

export interface Usage {
  script: string;
  required: string[];
}

const fetchImpl = globalThis.fetch as unknown as FetchLike;

export function dateInYear(year: { startDate: string; endDate: string }, today = new Date().toISOString().slice(0, 10)): string {
  const start = year.startDate.slice(0, 10);
  const end = year.endDate.slice(0, 10);
  return today >= start && today <= end ? today : start;
}

/** Reads arguments, applies the guards and reads the school and the year; exits 2 on a usage error. */
export async function setup(argv: string[], usage: Usage): Promise<Ctx> {
  const base = apiBaseFromEnv();
  const token = process.env.EDFORGE_JWT;
  const environment = environmentOf(argv);
  const missing = usage.required.filter((f) => !flagOf(argv, f));
  if (!base || !token || missing.length || (argv.includes('--environment') && !environment)) {
    console.error(`usage: EDFORGE_API_BASE=… EDFORGE_JWT=… npm run ${usage.script} -- ${usage.required.filter((f) => f !== 'confirm-tenant').map((f) => `--${f} <id>`).join(' ')} --confirm-tenant <tenant name> [--environment non-prod|prod] [--report <path outside the repo>]`);
    if (missing.length) console.error(`missing: --${missing.join(', --')}`);
    process.exit(2);
  }
  const api = new Api(fetchImpl, base, token);
  const r = new Recorder();
  r.section('guard');
  const tenantId = tenantOfToken(token);
  const tenant = await api.get<{ name?: string; tenantTag?: string }>(`/tenants/${tenantId}`);
  assertTestTenant(ok(tenant) ? tenant.body : undefined, flagOf(argv, 'confirm-tenant'));
  r.record('the token tenant is the tenant named by --confirm-tenant', 'pass');

  const roles: RoleApis = {};
  for (const [key, env] of [['teacher', 'EDFORGE_TEACHER_JWT'], ['accountant', 'EDFORGE_ACCOUNTANT_JWT']] as const) {
    const t = process.env[env];
    if (!t) continue;
    assertRoleToken(t, tenantId, key);
    roles[key] = new Api(fetchImpl, base, t);
  }
  r.record('role tokens', 'pass', `teacher ${roles.teacher ? 'given' : 'absent'}, accountant ${roles.accountant ? 'given' : 'absent'}`);

  const schoolId = flagOf(argv, 'school')!;
  const yearId = flagOf(argv, 'year')!;
  r.section('setup');
  const school = await api.get<{ enabledGradeLevels?: string[] }>(`/schools/${schoolId}`);
  r.status('GET /schools/{school}', school, 200);
  const enabledGradeLevels = school.body?.enabledGradeLevels ?? [];
  const grade = schoolGrade(enabledGradeLevels, flagOf(argv, 'grade'));
  const yr = await api.get<{ startDate: string; endDate: string; status?: string }>(`/schools/${schoolId}/academic-years/${yearId}`);
  r.status('GET /schools/{school}/academic-years/{year}', yr, 200);
  if (!ok(yr) || !yr.body) throw new Error('The academic year could not be read');
  r.expect('the year is active', yr.body.status === undefined || yr.body.status === 'active', `status ${yr.body.status ?? 'unset'}`);

  return {
    api, roles, r, runId: newRunId(), since: new Date().toISOString(), schoolId, yearId,
    termId: flagOf(argv, 'term'), otherSchoolId: flagOf(argv, 'other-school'),
    enabledGradeLevels, grade, year: yr.body, entryDate: dateInYear(yr.body), argv, environment,
  };
}

export interface Admitted {
  studentId: string;
  enrollmentId: string;
}

/** Admits `count` fresh QA students (one transaction each: student, year enrollment, audit row). */
export async function admitStudents(ctx: Ctx, count: number, grade = ctx.grade, first = 0): Promise<Admitted[]> {
  const out: Admitted[] = [];
  let refused = 0;
  for (let i = 0; i < count; i++) {
    const res = await ctx.api.post<{ studentId: string; enrollmentId: string }>(
      `/academics/schools/${ctx.schoolId}/years/${ctx.yearId}/admissions`,
      admissionBody({ schoolId: ctx.schoolId, grade, entryDate: ctx.entryDate, runId: ctx.runId, index: first + i, requestId: randomUUID() }),
    );
    if (ok(res) && res.body) out.push({ studentId: res.body.studentId, enrollmentId: res.body.enrollmentId });
    else refused++;
  }
  ctx.r.expect(`admit ${count} fresh QA students (POST …/admissions)`, refused === 0, `admitted ${out.length}, refused ${refused}`);
  return out;
}

/** Audit rows of `action` written since the run began whose target id passes `match`; undefined when the read failed. */
export async function auditCount(ctx: Ctx, action: string, match: (target: { type: string; id: string }) => boolean): Promise<number | undefined> {
  let cursor: string | undefined;
  let n = 0;
  for (let page = 0; page < 20; page++) {
    const res = await ctx.api.get<{ items: Array<{ target: { type: string; id: string } }>; lastEvaluatedKey?: string; hasMore?: boolean; partial?: boolean }>(
      '/academics/audit', { schoolId: ctx.schoolId, action, from: ctx.since, limit: 100, cursor },
    );
    if (!ok(res) || !res.body) return undefined;
    n += (res.body.items ?? []).filter((i) => i.target && match(i.target)).length;
    if (!(res.body.hasMore || res.body.partial) || !res.body.lastEvaluatedKey) break;
    cursor = res.body.lastEvaluatedKey;
  }
  return n;
}

/** Waits briefly for the audit index (GSI reads are eventually consistent), then checks the count. */
export async function expectAudit(ctx: Ctx, action: string, match: (target: { type: string; id: string }) => boolean, expected: number): Promise<void> {
  const { value } = await pollUntil(() => auditCount(ctx, action, match), (v) => v !== undefined && v >= expected, 20_000, 2000);
  ctx.r.expect(`audit row ${action} (GET /academics/audit)`, value === expected, `rows ${value ?? 'unreadable'}; expected ${expected}`);
}

export const targetHas = (...ids: string[]) => (t: { id: string }) => ids.every((id) => t.id.includes(id));

/** A role token's call must be refused. */
export async function expectRoleRefused(ctx: Ctx, name: string, call: (api: Api) => Promise<ApiResult>): Promise<void> {
  const tried = (Object.entries(ctx.roles) as Array<[string, Api | undefined]>).filter((e): e is [string, Api] => !!e[1]);
  if (!tried.length) {
    ctx.r.skip(`${name}: refused for a non-admin role`, 'no EDFORGE_TEACHER_JWT or EDFORGE_ACCOUNTANT_JWT');
    return;
  }
  for (const [role, api] of tried) ctx.r.status(`${name}: ${role} refused`, await call(api), 403);
}

/** Another school's id in place of this school's must not reach this school's rows. */
export async function expectOtherSchoolRefused(ctx: Ctx, name: string, call: (otherSchoolId: string) => Promise<ApiResult>, statuses: number[] = [403, 404]): Promise<void> {
  if (!ctx.otherSchoolId) {
    ctx.r.skip(`${name}: another school's id refused`, 'no --other-school');
    return;
  }
  ctx.r.status(`${name}: another school's id refused`, await call(ctx.otherSchoolId), statuses);
}

/** Runs one area; an unexpected throw is a failure of that area, and the run goes on. */
export async function area(ctx: Ctx, name: string, run: () => Promise<void>): Promise<void> {
  ctx.r.section(name);
  try {
    await run();
  } catch (err) {
    // The message stays on stderr: it may name an id, and the report must not.
    console.error(`${name}: ${(err as Error)?.message ?? String(err)}`);
    ctx.r.record('the area ran to the end', 'fail', (err as Error)?.name ?? 'error');
  }
}

/**
 * `--calendar-month` (which must be in the school's calendar), else the
 * school-calendar month holding `date`, from the calendar system the school
 * calendar route reports. Undefined when neither is available.
 */
export async function schoolCalendarMonth(ctx: Ctx, date: string): Promise<string | undefined> {
  const given = flagOf(ctx.argv, 'calendar-month');
  if (given) return given;
  const res = await ctx.api.get<{ calendarSystem?: string }>('/academics/attendance/school-calendar', { schoolId: ctx.schoolId, academicYearId: ctx.yearId, from: date, to: date });
  return ok(res) && res.body?.calendarSystem ? calendarMonthOf(date, res.body.calendarSystem) : undefined;
}

/** `--teacher`, else the teacher of record of a classroom the school already has. */
export async function teacherId(ctx: Ctx): Promise<string | undefined> {
  const given = flagOf(ctx.argv, 'teacher');
  if (given) return given;
  const res = await ctx.api.get('/academics/sections', { schoolId: ctx.schoolId, academicYearId: ctx.yearId, limit: 20 });
  return itemsOf<{ primaryTeacherId?: string }>(res.body).find((s) => s.primaryTeacherId)?.primaryTeacherId;
}

/** A fresh course at the QA grade and `count` fresh classrooms of it. */
export async function freshClassrooms(ctx: Ctx, teacher: string, count: number, suffix = ''): Promise<{ courseId: string; sectionIds: string[] } | undefined> {
  const course = await ctx.api.post<{ courseId: string }>('/academics/courses', courseBody({ schoolId: ctx.schoolId, runId: ctx.runId, grade: ctx.grade, suffix }));
  ctx.r.status('POST /academics/courses (fresh QA course)', course, [200, 201]);
  if (!ok(course) || !course.body) return undefined;
  const sectionIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const s = await ctx.api.post<{ sectionId: string }>('/academics/sections', sectionBody({
      courseId: course.body.courseId, schoolId: ctx.schoolId, academicYearId: ctx.yearId, teacherId: teacher,
      sectionNumber: `Q${ctx.runId}${suffix}${String.fromCharCode(65 + i)}`.slice(0, 20),
    }));
    ctx.r.status(`POST /academics/sections (fresh QA classroom ${i + 1})`, s, [200, 201]);
    if (ok(s) && s.body) sectionIds.push(s.body.sectionId);
  }
  return sectionIds.length === count ? { courseId: course.body.courseId, sectionIds } : undefined;
}

/** The school's default grading policy, as the overview reads it. */
export async function defaultPolicy(ctx: Ctx): Promise<{ policyId: string; minimumPassingGrade: number; roundingRule?: 'up' | 'down' | 'nearest'; letterGrades: Array<{ letter: string; isTerminalFail?: boolean }> } | undefined> {
  const res = await ctx.api.get('/academics/grading-policies', { schoolId: ctx.schoolId });
  return itemsOf<any>(res.body).find((p) => p.isDefault && p.isActive !== false);
}

/**
 * The grade overview's row for `courseId` against a recomputation from the
 * classroom's grades read back. The overview is cached per function instance
 * for up to two minutes, so a stale answer is read again until it matches or
 * the wait ends.
 */
export async function expectOverviewMatches(ctx: Ctx, label: string, a: { sectionId: string; courseId: string; termId: string }, waitMs = 150_000): Promise<CoursePerformance | undefined> {
  const policy = await defaultPolicy(ctx);
  if (!policy) {
    ctx.r.record(`${label}: the school's default grading policy`, 'fail', 'none listed');
    return undefined;
  }
  const grades = await ctx.api.get<OverviewGrade[]>(`/academics/grades/section/${a.sectionId}`, { schoolId: ctx.schoolId, termId: a.termId });
  if (!ok(grades)) {
    ctx.r.record(`${label}: GET /academics/grades/section/{section}`, 'fail', statusText(grades));
    return undefined;
  }
  const local = recomputeCoursePerformance(itemsOf<OverviewGrade>(grades.body), a.courseId, policy);
  const { value, met } = await pollUntil(async () => {
    const res = await ctx.api.get<{ coursePerformance: Array<CoursePerformance & { courseId: string }> }>(
      '/academics/grades/overview', { schoolId: ctx.schoolId, academicYearId: ctx.yearId, termId: a.termId },
    );
    return ok(res) ? res.body?.coursePerformance?.find((c) => c.courseId === a.courseId) : undefined;
  }, (row) => samePerformance(local, row), waitMs, 10_000);
  ctx.r.expect(`${label}: GET /academics/grades/overview matches a local recomputation`, met,
    `students ${local.studentCount}, local avg ${local.avgGrade.toFixed(2)} pass ${local.passRate.toFixed(1)}; overview ${value ? `avg ${value.avgGrade.toFixed(2)} pass ${value.passRate.toFixed(1)}` : 'no row'}`);
  return local;
}

export function finish(ctx: Ctx, title: string, notes: string[]): never {
  const report = renderChecks(ctx.r.checks, {
    title, environment: ctx.environment ?? 'unnamed', date: new Date().toISOString().slice(0, 10), commit: process.env.GIT_COMMIT?.slice(0, 8), notes,
  });
  const path = flagOf(ctx.argv, 'report');
  if (path) writeFileSync(path, report);
  process.stdout.write(`\n${report}`);
  process.exit(ctx.r.failed() ? 1 : 0);
}
