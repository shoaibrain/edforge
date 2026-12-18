/// <reference types="node" />
/**
 * Scheduling and calendar regression suite (#1638 part A).
 *
 * Runs with real role tokens against the dev tenant and walks how a school sets
 * up and runs its year: calendar and holidays (A1), class periods and bell sets
 * (A2), a filled week of classes and the timetable reads (A3), attendance on
 * school and non-school days (A4) and request timings (A5). Every record it
 * creates is named `SCE-<runId> …`; clean-up (A6) deletes them, sweeps any
 * leftover with the prefix, and fails the run unless the school's counts and
 * default bell equal the snapshot taken at the start.
 *
 * Checks tied to an open #1638 item are reported as `skip (gap Bn)` while the
 * server still behaves the old way, and pass once it does. `SCHED_E2E_STRICT=1`
 * fails them instead. See KNOWN_GAPS in lib/scheduling-calendar-model.ts.
 *
 * Environment (README.md, "Scheduling and calendar suite"): API_BASE_URL,
 * SCHOOL_ID, TENANT_ADMIN_TOKEN, CONFIRM_TENANT, and for the role and timetable
 * checks PRINCIPAL_TOKEN, TEACHER_TOKEN and STAFF_IDS.
 *
 *   npx ts-node --compiler-options '{"module":"commonjs"}' scripts/smoke-tests/scheduling-calendar-e2e.ts
 */
import { writeFileSync } from 'fs';
import { resolveHolidaySeed } from '../../packages/shared-types/src/locale/holiday-seeds';
import {
  Api,
  assertRoleToken,
  assertTestTenant,
  itemsOf,
  newRunId,
  ok,
  Recorder,
  renderChecks,
  statusText,
  tenantOfToken,
  type ApiResult,
  type FetchLike,
} from './lib/qa-harness';
import {
  KNOWN_GAPS,
  addDays,
  bellBlocks,
  dayShift,
  classPeriodBodies,
  datesBetween,
  gradesWithoutOwnBell,
  mappingIssues,
  openGaps,
  p95,
  periodsPerTeacher,
  pilotMorningShift,
  runLabel,
  snapshotDiff,
  teacherFor,
  timetableIssues,
  todayIn,
  weekdayNumber,
  workingDayShift,
  type Cell,
  type DayBlock,
  type ClassPeriodRow,
  type GapId,
  type GradeBell,
  type SchoolHours,
  type ShiftBellPeriod,
  type Snapshot,
} from './lib/scheduling-calendar-model';

const env = process.env;
const fetchImpl = globalThis.fetch as unknown as FetchLike;
const r = new Recorder();
const gaps = openGaps();

const BASE = env.API_BASE_URL ?? '';
const SCHOOL = env.SCHOOL_ID ?? '';
const ADMIN = env.TENANT_ADMIN_TOKEN ?? '';
const TZ = env.SCHOOL_TZ || 'Asia/Kathmandu';
const ARCHETYPE = env.ARCHETYPE || 'PABSON';
const REGION = env.REGION || 'NPL';
const SEED_YEARS = (env.SEED_YEARS || '2083,2084').split(',').map(Number);

/** A check tied to an open #1638 item: pass when the new behaviour holds, else a gap while the item is open. */
function gapCheck(id: GapId, name: string, closed: boolean, detail: string): void {
  if (closed) r.record(name, 'pass', detail);
  else if (gaps.has(id)) r.record(name, 'skip', `gap ${id}: ${KNOWN_GAPS[id]}; ${detail}`);
  else r.record(name, 'fail', detail);
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** The refusal message, with any id masked so the report stays sanitized. */
const errorsOf = (res: ApiResult) => {
  const b = res.body as { message?: unknown } | undefined;
  const m = typeof b?.message === 'string' ? b.message : Array.isArray(b?.message) ? b!.message.join('; ') : '';
  return m.replace(UUID, '<id>').slice(0, 200);
};

/** Every row of a paged list (`lastEvaluatedKey`, `nextCursor`, `cursor`). */
async function allRows<T = any>(api: Api, path: string, query: Record<string, string | number | undefined> = {}): Promise<{ status: number; rows: T[] }> {
  const rows: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const res = await api.get(path, { ...query, ...(cursor && { cursor }) });
    if (!ok(res)) return { status: res.status, rows };
    rows.push(...itemsOf<T>(res.body));
    const b = res.body as Record<string, unknown> | undefined;
    const next = b?.nextCursor ?? b?.cursor ?? b?.lastEvaluatedKey;
    if (!next || b?.hasMore === false) break;
    cursor = typeof next === 'string' ? next : JSON.stringify(next);
  }
  return { status: 200, rows };
}

interface Ctx {
  api: Api;
  principal?: Api;
  teacher?: Api;
  label: string;
  yearId: string;
  year: { startDate: string; endDate: string };
  hours: SchoolHours;
  today: string;
  staff: string[];
  originalDefault: string | null;
  /** Every bell's end date at the start (null = open-ended). */
  originalEnds: Map<string, string | null>;
  created: {
    bells: string[];
    classPeriods: string[];
    courses: string[];
    sections: string[];
    blocks: string[];
  };
}

async function snapshot(c: Ctx): Promise<Snapshot> {
  const bells = await allRows<{ bellScheduleId: string; isDefault?: boolean; endDate?: string }>(c.api, `/schools/${SCHOOL}/bell-schedules`);
  const periods = await allRows(c.api, `/schools/${SCHOOL}/class-periods`);
  const sections = await allRows(c.api, '/academics/sections', { schoolId: SCHOOL, limit: 200 });
  const courses = await allRows(c.api, '/academics/courses', { schoolId: SCHOOL, limit: 200 });
  const blocks = await allRows(c.api, '/calendar-blocks', { schoolId: SCHOOL, academicYearId: c.yearId, limit: 200 });
  for (const [name, s] of [['bell sets', bells.status], ['class periods', periods.status], ['sections', sections.status], ['courses', courses.status], ['calendar blocks', blocks.status]] as const) {
    if (s !== 200) throw new Error(`snapshot: reading ${name} answered ${s}`);
  }
  return {
    bellSets: bells.rows.length,
    defaultBell: bells.rows.find((b) => b.isDefault)?.bellScheduleId ?? null,
    classPeriods: periods.rows.length,
    sections: sections.rows.length,
    // The course list also returns deleted courses (isActive false).
    courses: (courses.rows as Array<{ isActive?: boolean }>).filter((x) => x.isActive !== false).length,
    calendarBlocks: blocks.rows.length,
    bellEnds: [...bells.rows].sort((a, b) => a.bellScheduleId.localeCompare(b.bellScheduleId)).map((b) => b.endDate ?? 'open').join(','),
  };
}

async function shiftProfile(c: Ctx, date: string) {
  return c.api.get<{
    classification: string;
    isInstructionalDay: boolean;
    bell: { bellScheduleId: string | null; source: string; dayType: string | null; periods: ShiftBellPeriod[] } | null;
  }>(`/schools/${SCHOOL}/shift-profile`, { date });
}

/** The first date from `from` whose classification is `want` (and, for regular, whose bell is not pinned on the date). */
async function findDate(c: Ctx, from: string, want: string, days = 21, extra?: (p: any, date: string) => boolean): Promise<string | undefined> {
  for (const d of datesBetween(from, addDays(from, days))) {
    if (d > c.year.endDate.slice(0, 10)) return undefined;
    const p = await shiftProfile(c, d);
    if (ok(p) && p.body?.classification === want && (!extra || extra(p.body, d))) return d;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// A1. Year and calendar
// ---------------------------------------------------------------------------

async function calendarBlock(c: Ctx, name: string, start: string, end: string, childEventType: string, descriptor = 'school_vacation', source?: unknown) {
  const res = await c.api.post<{ blockId: string }>('/calendar-blocks', {
    schoolId: SCHOOL,
    academicYearId: c.yearId,
    blockName: name,
    blockDescriptor: descriptor,
    startDate: start,
    endDate: end,
    childEventType,
    ...(source ? { source } : {}),
  });
  if (ok(res) && res.body?.blockId) c.created.blocks.push(res.body.blockId);
  return res;
}

async function deleteBlock(c: Ctx, blockId: string) {
  const res = await c.api.delete(`/calendar-blocks/${blockId}`, { schoolId: SCHOOL });
  if (ok(res)) c.created.blocks = c.created.blocks.filter((b) => b !== blockId);
  return res;
}

async function instructionalIn(c: Ctx, from: string, to: string): Promise<number> {
  const rows = await allRows<{ date: string; isInstructionalDay: boolean }>(c.api, `/schools/${SCHOOL}/calendar-dates`, { from, to, academicYearId: c.yearId, limit: 100 });
  return rows.rows.filter((d) => d.isInstructionalDay && d.date >= from && d.date <= to).length;
}

async function a1(c: Ctx): Promise<{ regularDay?: string; examDays: string[] }> {
  r.section('A1 calendar');

  // Holiday seeds.
  for (const year of SEED_YEARS) {
    const local = resolveHolidaySeed(ARCHETYPE, REGION, year);
    const res = await c.api.get<{ appliedFallback: string; seed: { totals: { blocks: number; singleDay: number } } | null }>('/holiday-seeds', { archetype: ARCHETYPE, region: REGION, year });
    r.expect(`GET /holiday-seeds archetype+region ${year} is exact`, ok(res) && res.body?.appliedFallback === 'exact', `${statusText(res)} ${res.body?.appliedFallback ?? ''}`);
    const t = res.body?.seed?.totals;
    r.expect(`GET /holiday-seeds ${year} totals match the shipped seed`, !!t && !!local.seed && t.blocks === local.seed.totals.blocks && t.singleDay === local.seed.totals.singleDay, t ? `blocks ${t.blocks}, single days ${t.singleDay}` : 'no seed');
    const bare = await c.api.get<{ appliedFallback: string }>('/holiday-seeds', { archetype: ARCHETYPE, year });
    r.expect(`GET /holiday-seeds archetype only ${year} resolves the archetype seed`, bare.body?.appliedFallback === 'exact', `${statusText(bare)} ${bare.body?.appliedFallback ?? ''}`);
  }

  // The seed-apply step below writes the seed's holidays, so the day A2 uses must not be one.
  const seedDates = new Set(SEED_YEARS.flatMap((y) => (resolveHolidaySeed(ARCHETYPE, REGION, y).seed?.singleDay ?? []).map((h) => h.date)));
  const regularDay = await findDate(c, addDays(c.today, 1), 'regular', 30, (p, d) => p.bell?.source !== 'calendar_date' && !seedDates.has(d));
  if (!regularDay) {
    r.skip('A1 day classification and counts', 'no regular school day in the next 30 days of the year');
    return { examDays: [] };
  }
  r.expect('shift-profile: a regular day', true, 'regular');

  // A break over the next three school days after the regular day: hand-computed counts.
  const breakFrom = addDays(regularDay, 1);
  const breakTo = addDays(regularDay, 3);
  const month = { from: `${breakFrom.slice(0, 8)}01`, to: `${breakFrom.slice(0, 8)}31` };
  const statsBefore = await c.api.get<{ instructionalDays: number }>(`/schools/${SCHOOL}/calendar-dates/stats`, { academicYearId: c.yearId });
  const inRange = await instructionalIn(c, breakFrom, breakTo);
  const monthBefore = await instructionalIn(c, month.from, month.to);
  const breakFromBefore = (await shiftProfile(c, breakFrom)).body?.classification;
  const breakDays = datesBetween(breakFrom, breakTo);
  const classifyBreak = async () => (await Promise.all(breakDays.map(async (d) => (await shiftProfile(c, d)).body?.classification ?? '?'))).join(',');
  const breakBefore = await classifyBreak();
  const brk = await calendarBlock(c, `${c.label} Break`, breakFrom, breakTo, 'break');
  r.status('POST /calendar-blocks a 3-day break', brk, [200, 201]);
  if (ok(brk) && brk.body?.blockId) {
    const statsAfter = await c.api.get<{ instructionalDays: number }>(`/schools/${SCHOOL}/calendar-dates/stats`, { academicYearId: c.yearId });
    const drop = (statsBefore.body?.instructionalDays ?? 0) - (statsAfter.body?.instructionalDays ?? 0);
    r.expect('the year loses exactly the break\'s school days', drop === inRange, `lost ${drop}, expected ${inRange}`);
    const monthAfter = await instructionalIn(c, month.from, month.to);
    r.expect('the month loses exactly the break\'s school days', monthBefore - monthAfter === inRange, `lost ${monthBefore - monthAfter}, expected ${inRange}`);
    const inBreak = await shiftProfile(c, breakFrom);
    r.expect('shift-profile: a day inside a break is vacation', inBreak.body?.classification === 'vacation', inBreak.body?.classification ?? statusText(inBreak));

    // generate-calendar is never run with dates: even merge mode deletes and regenerates every
    // system-written row of the year from the request alone, which would wipe the dev year's
    // holidays and default bell. The suite only pins the contract that a window is required.
    const gen = await c.api.post(`/schools/${SCHOOL}/academic-years/${c.yearId}/generate-calendar`, { mode: 'merge' });
    r.expect('POST generate-calendar without a date window is refused (400)', gen.status === 400, statusText(gen));

    const del = await deleteBlock(c, brk.body.blockId);
    r.status('DELETE /calendar-blocks/{block} the break', del, [200, 204]);
    // A deleted block writes its days back as generated rows, so the stats' row counts may grow; each day's classification must not change.
    const breakAfter = await classifyBreak();
    r.expect('deleting the break gives every day back its classification', breakAfter === breakBefore, `${breakBefore} → ${breakAfter}`);
    const backDay = await shiftProfile(c, breakFrom);
    r.expect('the deleted break\'s first day is back to what it was', ok(backDay) && backDay.body?.classification === breakFromBefore, `${breakFromBefore} → ${backDay.body?.classification ?? statusText(backDay)}`);
  }

  // A non-school weekday.
  const offDay = datesBetween(c.today, addDays(c.today, 6)).find((d) => !c.hours.schoolDays.includes(weekdayNumber(d)));
  if (offDay) {
    const p = await shiftProfile(c, offDay);
    r.expect('shift-profile: the weekly day off is weekend', p.body?.classification === 'weekend' && p.body?.bell === null, p.body?.classification ?? statusText(p));
  }

  // Seed holidays through the frontend's path, twice.
  const seed = resolveHolidaySeed(ARCHETYPE, REGION, SEED_YEARS[0]).seed;
  const candidates = (seed?.singleDay ?? []).filter((h) => h.date > c.today && h.date >= c.year.startDate.slice(0, 10) && h.date <= c.year.endDate.slice(0, 10));
  const picked: typeof candidates = [];
  for (const h of candidates) {
    if (picked.length === 2) break;
    const p = await shiftProfile(c, h.date);
    if (p.body?.classification === 'regular') picked.push(h);
  }
  if (picked.length === 0) {
    r.skip('seed apply', 'no seed holiday ahead in the year falls on a regular school day');
  } else {
    const before = (await allRows(c.api, '/calendar-blocks', { schoolId: SCHOOL, academicYearId: c.yearId, limit: 200 })).rows.length;
    const descriptor = (cat: string) => (cat === 'religious' ? 'religious_festival' : cat === 'national' ? 'national_observance' : 'other');
    const first = await Promise.all(picked.map((h) => calendarBlock(c, `${c.label} ${h.name}`.slice(0, 120), h.date, h.date, 'holiday', descriptor(h.category), seed!.source)));
    r.expect('seed apply: each holiday is written', first.every(ok), first.map(statusText).join(', '));
    const holiday = await shiftProfile(c, picked[0].date);
    r.expect('shift-profile: a public holiday is holiday', holiday.body?.classification === 'holiday' && holiday.body?.bell === null, holiday.body?.classification ?? '');
    const second = await Promise.all(picked.map((h) => calendarBlock(c, `${c.label} ${h.name}`.slice(0, 120), h.date, h.date, 'holiday', descriptor(h.category), seed!.source)));
    const after = (await allRows(c.api, '/calendar-blocks', { schoolId: SCHOOL, academicYearId: c.yearId, limit: 200 })).rows.length;
    r.expect('seed apply twice: no duplicates', after === before + picked.length, `blocks ${before} → ${after}; second apply ${second.map(statusText).join(', ')}`);
  }

  // An exam-week day, and a holiday inside it.
  const examRows = await allRows<{ date: string }>(c.api, `/schools/${SCHOOL}/calendar-dates`, { eventType: 'exam_window', from: addDays(c.today, 1), to: c.year.endDate.slice(0, 10), academicYearId: c.yearId, limit: 100 });
  const examDays = [...new Set(examRows.rows.map((d) => d.date).filter((d) => d > c.today))].sort();
  const examDay = examDays[0];
  if (!examDay) {
    r.skip('shift-profile: exam-week day', 'no exam day ahead in the year (exam weeks come from the terms\' exam dates)');
  } else {
    const p = await shiftProfile(c, examDay);
    r.expect('shift-profile: an exam-week day is exam_day', p.body?.classification === 'exam_day', p.body?.classification ?? '');
    // A day an operator edited by hand refuses a block (409); use the first exam day that takes one.
    let inExam: Awaited<ReturnType<typeof calendarBlock>> | undefined;
    let holidayDay: string | undefined;
    for (const d of examDays.slice(0, 5)) {
      inExam = await calendarBlock(c, `${c.label} Exam holiday`, d, d, 'holiday', 'other');
      if (inExam.status !== 409 || inExam.code !== 'BLOCK_CONFLICTS_OPERATOR_DATES') { holidayDay = d; break; }
    }
    if (inExam && ok(inExam) && holidayDay) {
      const h = await shiftProfile(c, holidayDay);
      r.expect('shift-profile: a holiday inside an exam week is holiday', h.body?.classification === 'holiday', h.body?.classification ?? '');
      const blockId = (inExam.body as { blockId?: string } | undefined)?.blockId;
      if (blockId) {
        await deleteBlock(c, blockId);
        const back = await shiftProfile(c, holidayDay);
        r.expect('deleting the exam-week holiday gives the day back as exam_day', back.body?.classification === 'exam_day', back.body?.classification ?? statusText(back));
      }
    } else if (!holidayDay) {
      r.skip('shift-profile: a holiday inside an exam week is holiday', 'every exam day checked was edited by hand (409 BLOCK_CONFLICTS_OPERATOR_DATES)');
    } else {
      r.record('POST /calendar-blocks a holiday inside an exam week', 'fail', `${statusText(inExam!)} ${errorsOf(inExam!)}`);
    }
  }
  return { regularDay, examDays };
}

// ---------------------------------------------------------------------------
// A2. Class periods and bell sets
// ---------------------------------------------------------------------------

/**
 * #1749: a school-wide bell that would end bells with grades (the shifts) is
 * refused until confirmed. The run confirms, records that it was asked once,
 * and its clean-up puts the end dates back.
 */
let supersedeAsked = false;
async function postBell<T>(c: Ctx, path: string, body: Record<string, unknown>) {
  let res = await c.api.post<T>(path, body);
  if (res.status === 409 && res.code === 'BELL_SUPERSEDES') {
    if (!supersedeAsked) r.record('a school-wide bell that would end the shifts asks first', 'pass', '409 BELL_SUPERSEDES');
    supersedeAsked = true;
    res = await c.api.post<T>(path, { ...body, confirmSupersede: true });
  }
  return res;
}

async function createBell(c: Ctx, body: Record<string, unknown>) {
  const res = await postBell<{ bellScheduleId: string; classPeriods: Array<{ classPeriodName: string; periodType: string }> }>(c, `/schools/${SCHOOL}/bell-schedules`, body);
  if (ok(res) && res.body?.bellScheduleId) c.created.bells.push(res.body.bellScheduleId);
  return res;
}

async function setDefault(c: Ctx, bellScheduleId: string) {
  return c.api.post(`/schools/${SCHOOL}/bell-schedules/${bellScheduleId}/set-default`);
}

async function restoreDefault(c: Ctx) {
  if (c.originalDefault) return setDefault(c, c.originalDefault);
  const current = (await allRows<{ bellScheduleId: string; isDefault?: boolean }>(c.api, `/schools/${SCHOOL}/bell-schedules`)).rows.find((b) => b.isDefault);
  return current ? c.api.patch(`/schools/${SCHOOL}/bell-schedules/${current.bellScheduleId}`, { isDefault: false }) : undefined;
}

async function mappingCase(c: Ctx, name: string, bellScheduleId: string, date: string, classPeriods: ClassPeriodRow[]) {
  const set = await setDefault(c, bellScheduleId);
  if (!ok(set)) return r.record(`mapping: ${name}`, 'fail', `set-default ${statusText(set)}`);
  const p = await shiftProfile(c, date);
  if (p.body?.bell?.bellScheduleId !== bellScheduleId) return r.record(`mapping: ${name}`, 'fail', `the date resolved another bell (${p.body?.bell?.source ?? statusText(p)})`);
  const issues = mappingIssues(p.body.bell.periods, classPeriods);
  r.expect(`mapping: ${name} — every class block resolves to its class period`, issues.length === 0, issues.length ? issues.slice(0, 4).join('; ') : `${p.body.bell.periods.length} blocks`);
}

interface A2Out {
  classPeriodIds: Map<string, string>;
  day: ReturnType<typeof workingDayShift>;
  controlBell?: string;
  frontendBell?: string;
}

/** #1638 B6: a bell on a date range, and clearing it. */
function dateBell(c: Ctx, from: string, to: string, bellScheduleId: string | null) {
  return c.api.post<{ updated: number; skipped: number }>(`/schools/${SCHOOL}/calendar-dates/bulk-update`, { from, to, updates: { bellScheduleId } });
}

async function a2(c: Ctx, regularDay: string | undefined, examDays: string[] = []): Promise<A2Out> {
  r.section('A2 bells');
  const day = workingDayShift(c.label, c.hours);
  const classPeriodIds = new Map<string, string>();

  // Class periods in their own set, sortOrder from 11 so no school period shares a number.
  for (const body of classPeriodBodies(day, `${c.label} Day`, 11)) {
    const res = await c.api.post<{ periodId: string }>(`/schools/${SCHOOL}/class-periods`, body);
    if (ok(res) && res.body?.periodId) {
      classPeriodIds.set(body.classPeriodName, res.body.periodId);
      c.created.classPeriods.push(res.body.periodId);
    }
  }
  const classCount = day.filter((b) => b.kind === 'class').length;
  r.expect('POST /class-periods the day\'s class periods', classPeriodIds.size === classCount, `${classPeriodIds.size}/${classCount}`);
  const firstClass = day.find((b) => b.kind === 'class')!;
  const overlap = await c.api.post(`/schools/${SCHOOL}/class-periods`, { classPeriodName: `${c.label} Overlap`, startTime: firstClass.start, endTime: firstClass.end, sortOrder: 30, periodSet: `${c.label} Day` });
  if (ok(overlap) && (overlap.body as { periodId?: string })?.periodId) c.created.classPeriods.push((overlap.body as { periodId: string }).periodId);
  r.expect('class periods: an overlap within one periodSet is refused', overlap.status === 409 && /overlaps with/.test(errorsOf(overlap)), `${statusText(overlap)} ${errorsOf(overlap)}`);

  // Bell sets: presets, blank-then-edited, the D1 reproduction, and the control with explicit ids.
  const presetA = await postBell<{ bellScheduleId: string }>(c, `/schools/${SCHOOL}/bell-schedules/preset`, { type: 'academic', effectiveDate: c.today, bellScheduleName: `${c.label} Preset` });
  if (ok(presetA) && presetA.body?.bellScheduleId) c.created.bells.push(presetA.body.bellScheduleId);
  r.status('POST /bell-schedules/preset academic', presetA, [200, 201]);
  const tomorrow = addDays(c.today, 1);
  const presetE = await postBell<{ bellScheduleId: string }>(c, `/schools/${SCHOOL}/bell-schedules/preset`, { type: 'exam_day', effectiveDate: tomorrow, bellScheduleName: `${c.label} Exam` });
  if (ok(presetE) && presetE.body?.bellScheduleId) c.created.bells.push(presetE.body.bellScheduleId);
  r.status('POST /bell-schedules/preset exam_day', presetE, [200, 201]);

  const frontendBlocks = bellBlocks(day, 'frontend');
  const blank = await createBell(c, { bellScheduleName: `${c.label} Blank`, dayType: 'regular', classPeriods: frontendBlocks.slice(0, 1), effectiveDate: c.today });
  r.status('POST /bell-schedules blank with one period', blank, [200, 201]);
  let frontendBell: string | undefined;
  if (ok(blank) && blank.body) {
    frontendBell = blank.body.bellScheduleId;
    const edited = await c.api.patch<{ classPeriods: Array<{ classPeriodName: string; periodType: string }> }>(`/schools/${SCHOOL}/bell-schedules/${frontendBell}`, { classPeriods: frontendBlocks });
    r.status('PATCH /bell-schedules/{bell} add the day\'s blocks', edited, 200);
    const tiffin = edited.body?.classPeriods?.find((p) => p.periodType === 'recess');
    r.expect('a break keeps its saved name', tiffin?.classPeriodName === 'Tiffin', tiffin?.classPeriodName ?? 'no break');
    const renamed = frontendBlocks.map((b) => (b.periodType === 'recess' ? { ...b, classPeriodName: 'Tiffin break' } : b));
    const rename = await c.api.patch<{ classPeriods: Array<{ classPeriodName: string; periodType: string }> }>(`/schools/${SCHOOL}/bell-schedules/${frontendBell}`, { classPeriods: renamed });
    r.expect('editing a break\'s name is kept', rename.body?.classPeriods?.some((p) => p.classPeriodName === 'Tiffin break') === true, statusText(rename));
  }
  const offset = await createBell(c, { bellScheduleName: `${c.label} Offset`, dayType: 'regular', classPeriods: bellBlocks(day, { offset: 11 }), effectiveDate: c.today });
  r.status('POST /bell-schedules numbered so blocks land on other periods\' sortOrder', offset, [200, 201]);
  const control = await createBell(c, { bellScheduleName: `${c.label} Control`, dayType: 'regular', classPeriods: bellBlocks(day, 'frontend', classPeriodIds), effectiveDate: c.today });
  r.status('POST /bell-schedules with explicit classPeriodId on each class block', control, [200, 201]);

  // Refusals.
  const clash = frontendBlocks.slice(0, 2).map((b, i) => (i === 1 ? { ...b, startTime: frontendBlocks[0].startTime } : b));
  const overlapBell = await createBell(c, { bellScheduleName: `${c.label} Overlap`, dayType: 'regular', classPeriods: clash, effectiveDate: c.today });
  r.expect('bell sets: overlapping blocks are refused', overlapBell.status === 409 && (overlapBell.code === 'BELL_PERIODS_OVERLAP' || /overlapping times/.test(errorsOf(overlapBell))), `${statusText(overlapBell)} ${errorsOf(overlapBell)}`);

  const forty = dayShift({ label: `${c.label} Forty`, start: c.hours.startTime, periods: 3, length: 40, breakAfter: 2, breakLength: 20, breakName: 'Tiffin' });
  const fortyBell = await createBell(c, { bellScheduleName: `${c.label} Forty`, dayType: 'regular', classPeriods: bellBlocks(forty, 'frontend'), effectiveDate: c.today });
  r.expect('bell sets: 40-minute class periods are accepted inside the school hours', ok(fortyBell), `${statusText(fortyBell)} ${errorsOf(fortyBell)}`.trim());
  // B3: only a bell with grades is a shift checked against its own hours. A bell without grades
  // (every preset) keeps the school's hours even when it stores its own start and end.
  const morningDay = pilotMorningShift(c.label);
  if (morningDay[0].start < c.hours.startTime) {
    const ungraded = await createBell(c, { bellScheduleName: `${c.label} Ungraded morning`, dayType: 'regular', classPeriods: bellBlocks(morningDay, 'frontend'), ...hoursOf(morningDay), effectiveDate: c.today });
    r.expect('bell sets: a bell without grades is checked against the school hours, not its own', ungraded.status === 400 && /school hours/.test(errorsOf(ungraded)), `${statusText(ungraded)} ${errorsOf(ungraded)}`.trim());
  } else {
    r.skip('bell sets: a bell without grades keeps the school hours', 'the school day starts before the morning shift');
  }

  // effectiveDate rule.
  const inEffect = await allRows<{ bellScheduleId: string }>(c.api, `/schools/${SCHOOL}/bell-schedules`, { effectiveOn: c.today });
  r.expect('a set with effectiveDate today is in effect today', !!control.body && inEffect.rows.some((b) => b.bellScheduleId === control.body!.bellScheduleId), `${inEffect.rows.length} in effect`);
  if (presetE.body?.bellScheduleId) {
    const tomorrowIn = await allRows<{ bellScheduleId: string }>(c.api, `/schools/${SCHOOL}/bell-schedules`, { effectiveOn: tomorrow });
    r.expect('a set with effectiveDate tomorrow is not in effect today, and is tomorrow',
      !inEffect.rows.some((b) => b.bellScheduleId === presetE.body!.bellScheduleId) && tomorrowIn.rows.some((b) => b.bellScheduleId === presetE.body!.bellScheduleId), 'today no, tomorrow yes');
  }

  // Default: set, single holder, delete refused.
  if (control.body?.bellScheduleId) {
    const set = await setDefault(c, control.body.bellScheduleId);
    r.status('POST /bell-schedules/{bell}/set-default', set, [200, 201]);
    const all = await allRows<{ bellScheduleId: string; isDefault?: boolean }>(c.api, `/schools/${SCHOOL}/bell-schedules`);
    const defaults = all.rows.filter((b) => b.isDefault);
    r.expect('exactly one default per school, the one just set', defaults.length === 1 && defaults[0].bellScheduleId === control.body.bellScheduleId, `${defaults.length} default(s)`);
  }
  if (regularDay && frontendBell) {
    const pin = await dateBell(c, regularDay, regularDay, frontendBell);
    r.expect('bulk-update from/to: a bell on a future date', ok(pin) && pin.body?.updated === 1, `${statusText(pin)} updated ${pin.body?.updated ?? '-'}`);
    const pinned = await shiftProfile(c, regularDay);
    r.expect('shift-profile: the date\'s own bell wins', pinned.body?.bell?.bellScheduleId === frontendBell && pinned.body.bell.source === 'calendar_date', pinned.body?.bell?.source ?? statusText(pinned));
    const inUse = await c.api.delete(`/schools/${SCHOOL}/bell-schedules/${frontendBell}`);
    r.expect('deleting a bell used by a future calendar date is refused', inUse.status === 409 && inUse.code === 'BELL_SCHEDULE_IN_USE', statusText(inUse));
    if (ok(inUse)) frontendBell = undefined;
    const clear = await dateBell(c, regularDay, regularDay, null);
    const cleared = await shiftProfile(c, regularDay);
    r.expect('bulk-update bellScheduleId null clears the date\'s bell', ok(clear) && cleared.body?.bell?.source !== 'calendar_date', `${statusText(clear)} ${cleared.body?.bell?.source ?? ''}`);
  }
  const examDay = examDays[1] ?? examDays[0];
  if (examDay && presetE.body?.bellScheduleId) {
    const set = await dateBell(c, examDay, examDay, presetE.body.bellScheduleId);
    const p = await shiftProfile(c, examDay);
    r.expect('an exam-week day gets the exam bell set on its date', ok(set) && p.body?.classification === 'exam_day' && p.body.bell?.dayType === 'testing', `${statusText(set)} ${p.body?.classification ?? ''} ${p.body?.bell?.dayType ?? 'no bell'}`);
    await dateBell(c, examDay, examDay, null);
  } else r.skip('an exam-week day gets the exam bell set on its date', 'no exam day ahead, or the exam preset was not created');

  const teacherWrite = c.teacher ? await c.teacher.post(`/schools/${SCHOOL}/bell-schedules`, { bellScheduleName: `${c.label} Teacher`, classPeriods: frontendBlocks.slice(0, 1), effectiveDate: c.today }) : undefined;
  if (teacherWrite) {
    if (ok(teacherWrite) && (teacherWrite.body as { bellScheduleId?: string })?.bellScheduleId) c.created.bells.push((teacherWrite.body as { bellScheduleId: string }).bellScheduleId);
    r.status('a teacher cannot write a bell set', teacherWrite, 403);
    const tcp = await c.teacher!.post(`/schools/${SCHOOL}/class-periods`, { classPeriodName: `${c.label} Teacher`, startTime: '23:00', endTime: '23:30', periodSet: `${c.label} Teacher` });
    if (ok(tcp) && (tcp.body as { periodId?: string })?.periodId) c.created.classPeriods.push((tcp.body as { periodId: string }).periodId);
    r.status('a teacher cannot write a class period', tcp, 403);
  } else {
    r.skip('teacher write refusals', 'TEACHER_TOKEN not given');
  }

  // D1 mapping, for every set built through any path.
  if (!regularDay) {
    r.skip('mapping', 'no regular school day to resolve');
  } else {
    const schoolPeriods = (await allRows<ClassPeriodRow>(c.api, `/schools/${SCHOOL}/class-periods`)).rows;
    const cases: Array<[string, string | undefined]> = [
      ['preset', presetA.body?.bellScheduleId],
      ['blank then edited', frontendBell],
      ['numbers on other periods\' sortOrder', offset.body?.bellScheduleId],
    ];
    for (const [name, id] of cases) {
      if (id) await mappingCase(c, name, id, regularDay, schoolPeriods);
      else r.skip(`mapping: ${name}`, 'the bell was not created, or an earlier check deleted it');
    }
    if (control.body?.bellScheduleId) {
      await setDefault(c, control.body.bellScheduleId);
      const p = await shiftProfile(c, regularDay);
      const issues = p.body?.bell ? mappingIssues(p.body.bell.periods, schoolPeriods) : ['no bell'];
      r.expect('mapping: explicit classPeriodId on every block resolves exactly', issues.length === 0, issues.slice(0, 4).join('; ') || 'ok');
    }
  }
  return { classPeriodIds, day, controlBell: control.body?.bellScheduleId, frontendBell };
}

// ---------------------------------------------------------------------------
// A3. Timetable
// ---------------------------------------------------------------------------

const CLASSES = 3;

const hoursOf = (blocks: DayBlock[]) => ({ startTime: blocks[0].start, endTime: blocks[blocks.length - 1].end });

/**
 * The grade the run's courses are for, and another enabled grade for the
 * grade-bell checks. Both come from the grades no running shift of the school
 * already times (a school that runs shifts, like the pilot, times most grades).
 */
async function runGrades(c: Ctx): Promise<{ run: string; other?: string; runIsFree: boolean }> {
  const enabled = (await c.api.get<{ enabledGradeLevels?: string[] }>(`/schools/${SCHOOL}`)).body?.enabledGradeLevels ?? [];
  const bells = (await allRows<GradeBell>(c.api, `/schools/${SCHOOL}/bell-schedules`)).rows;
  const free = gradesWithoutOwnBell(enabled, bells, c.today);
  const run = env.GRADE || free[0] || enabled[0] || '1';
  return { run, other: free.find((g) => g.trim().toLowerCase() !== run.trim().toLowerCase()), runIsFree: !!env.GRADE || free.length > 0 };
}

/**
 * B3/B5: a graded bell times only its grades. It uses a grade the run's
 * courses are not for, and is switched off before A3, so the timetable checks
 * keep the school-wide bell.
 */
async function a2Grades(c: Ctx, regularDay: string | undefined): Promise<void> {
  r.section('A2 grade bells');
  const { run, other } = await runGrades(c);
  if (!other) return r.skip('grade bells', 'fewer than two enabled grades are free of a running shift');
  const morningDay = pilotMorningShift(`${c.label} G`);
  const body = { bellScheduleName: `${c.label} Grade morning`, dayType: 'regular', classPeriods: bellBlocks(morningDay, 'frontend'), ...hoursOf(morningDay), gradeLevels: [other], effectiveDate: c.today };
  const graded = await createBell(c, body);
  r.expect('a bell with its own hours and grades is accepted', ok(graded) && (graded.body as { gradeLevels?: string[] } | undefined)?.gradeLevels?.length === 1, `${statusText(graded)} ${errorsOf(graded)}`.trim());
  const id = graded.body?.bellScheduleId;
  if (!id) return;
  const unknown = await createBell(c, { ...body, bellScheduleName: `${c.label} Grade unknown`, gradeLevels: [`${c.label}-no-such-grade`] });
  r.expect('a grade the school does not run is refused', unknown.status === 400 && unknown.code === 'BELL_UNKNOWN_GRADE', statusText(unknown));
  const twice = await createBell(c, { ...body, bellScheduleName: `${c.label} Grade twice` });
  r.expect('a second active bell for the same grade and day type is refused', twice.status === 409 && twice.code === 'BELL_GRADE_CONFLICT', statusText(twice));
  const outside = await createBell(c, { ...body, bellScheduleName: `${c.label} Grade outside`, startTime: '06:30' });
  r.expect('a block outside a graded shift\'s own hours is refused', outside.status === 400 && /its own hours/.test(errorsOf(outside)), `${statusText(outside)} ${errorsOf(outside)}`.trim());
  const asDefault = await setDefault(c, id);
  r.expect('a bell with grades cannot be the school default', asDefault.status === 400 && asDefault.code === 'BELL_DEFAULT_HAS_GRADES', statusText(asDefault));
  if (regularDay) {
    type Profile = { bell: { bellScheduleId: string | null } | null; gradeBells?: Array<{ gradeLevels: string[]; bell: { bellScheduleId: string | null } }> };
    const mine = await c.api.get<Profile>(`/schools/${SCHOOL}/shift-profile`, { date: regularDay, gradeLevel: other });
    r.expect('shift-profile for the grade gives its bell', mine.body?.bell?.bellScheduleId === id, statusText(mine));
    const theirs = await c.api.get<Profile>(`/schools/${SCHOOL}/shift-profile`, { date: regularDay, gradeLevel: run });
    r.expect('shift-profile for another grade does not', ok(theirs) && theirs.body?.bell?.bellScheduleId !== id, statusText(theirs));
    const all = await c.api.get<Profile>(`/schools/${SCHOOL}/shift-profile`, { date: regularDay });
    r.expect('shift-profile without a grade lists the grade bell', all.body?.gradeBells?.some((g) => g.bell.bellScheduleId === id) === true && all.body?.bell?.bellScheduleId !== id, statusText(all));
  } else r.skip('grade bell resolution', 'no regular school day');
  const off = await c.api.patch(`/schools/${SCHOOL}/bell-schedules/${id}`, { isActive: false });
  r.status('switching the grade bell off', off, 200);
}

async function a3(c: Ctx, regularDay: string | undefined, b: A2Out): Promise<void> {
  r.section('A3 timetable');
  if (c.staff.length < 4) return r.skip('A3', 'STAFF_IDS must name 4 teachers at SCHOOL_ID (the first is the TEACHER_TOKEN user)');
  if (!b.controlBell || b.classPeriodIds.size === 0) return r.skip('A3', 'the control bell or the class periods were not created');
  const classBlocks = b.day.filter((x) => x.kind === 'class');
  const periodIds = classBlocks.map((x) => b.classPeriodIds.get(x.name)!);
  const loads = periodsPerTeacher(CLASSES, classBlocks.length, 4);
  r.expect('the modelled week gives each teacher 4–7 periods a day', loads.every((n) => n >= 4 && n <= 7) || classBlocks.length < 7, loads.join(', '));

  const { run: grade, runIsFree } = await runGrades(c);
  if (!runIsFree) return r.skip('A3', 'every enabled grade follows a running shift, so the run\'s own periods cannot time a class; set GRADE or use a school without shifts');
  const courses: string[] = [];
  let courseError = '';
  for (let p = 0; p < classBlocks.length; p++) {
    const res = await c.api.post<{ courseId: string }>('/academics/courses', {
      courseCode: `SCE${c.label.slice(4)}P${p + 1}`,
      courseName: `${c.label} Subject ${p + 1}`,
      subjectArea: 'mathematics',
      schoolId: SCHOOL,
      gradeLevels: [grade],
      credits: 1,
      courseType: 'required',
      typicalDuration: 'year',
      periodsPerWeek: c.hours.schoolDays.length,
      academicYearId: c.yearId,
    });
    if (ok(res) && res.body?.courseId) {
      courses.push(res.body.courseId);
      c.created.courses.push(res.body.courseId);
    } else if (!courseError) courseError = `${statusText(res)} ${errorsOf(res)}`.trim();
  }
  if (!r.expect('POST /academics/courses one per period', courses.length === classBlocks.length, `${courses.length}/${classBlocks.length}${courseError ? `; first refusal: ${courseError}` : ''}`)) return;

  const sectionOf = new Map<string, string>();
  const cells: Array<Cell & { teacher: number }> = [];
  const failures: string[] = [];
  // The test teachers already teach the school's own classes, and those may
  // overlap the modelled periods. Each cell takes the first teacher, from its
  // modelled one on, that the dry-run check finds free at that time.
  const freeTeacher = async (p: number, modelled: number): Promise<number> => {
    for (let i = 0; i < 4; i++) {
      const t = (modelled + i) % 4;
      const probe = await c.api.post<{ errors?: Array<{ code: string }> }>('/academics/sections/check', { mode: 'create', section: {
        schoolId: SCHOOL, academicYearId: c.yearId, courseId: courses[p], sectionNumber: `${c.label}-X`, maxEnrollment: 40,
        primaryTeacherId: c.staff[t], meetings: c.hours.schoolDays.map((dayOfWeek) => ({ dayOfWeek, classPeriodId: periodIds[p] })),
      } });
      if (ok(probe) && !probe.body?.errors?.some((e) => e.code === 'SECTION_TEACHER_CLASH')) return t;
    }
    return modelled;
  };
  for (let k = 0; k < CLASSES; k++) {
    for (let p = 0; p < classBlocks.length; p++) {
      const teacher = await freeTeacher(p, teacherFor(k, p, 4));
      const res = await c.api.post<{ sectionId: string }>('/academics/sections', {
        courseId: courses[p],
        schoolId: SCHOOL,
        academicYearId: c.yearId,
        sectionNumber: `${c.label}-${k + 1}`.slice(0, 20),
        sectionName: `${c.label} Class ${k + 1} P${p + 1}`,
        primaryTeacherId: c.staff[teacher],
        maxEnrollment: 40,
        meetings: c.hours.schoolDays.map((dayOfWeek) => ({ dayOfWeek, classPeriodId: periodIds[p] })),
        ...(k === 0 && env.LOCATION_ID ? { locationId: env.LOCATION_ID } : {}),
      });
      if (ok(res) && res.body?.sectionId) {
        sectionOf.set(`${k}:${p}`, res.body.sectionId);
        c.created.sections.push(res.body.sectionId);
        cells.push({ sectionId: res.body.sectionId, classPeriodId: periodIds[p], start: classBlocks[p].start, end: classBlocks[p].end, teacher });
      } else failures.push(`${statusText(res)} ${errorsOf(res)}`.trim());
    }
  }
  const want = CLASSES * classBlocks.length;
  if (!r.expect('POST /academics/sections the week (3 classes × the day\'s periods)', cells.length === want, `${cells.length}/${want}${failures.length ? `; ${failures[0]}` : ''}`)) return;
  const runSections = new Set(cells.map((x) => x.sectionId));

  // Clashes (dry run: nothing written).
  const day0 = c.hours.schoolDays[0];
  const check = (section: Record<string, unknown>) => c.api.post<{ errors: Array<{ code: string }>; warnings: Array<{ code: string }> }>('/academics/sections/check', { mode: 'create', section: { schoolId: SCHOOL, academicYearId: c.yearId, courseId: courses[0], sectionNumber: `${c.label}-X`, maxEnrollment: 40, ...section } });
  const tClash = await check({ primaryTeacherId: c.staff[cells[0].teacher], meetings: [{ dayOfWeek: day0, classPeriodId: periodIds[0] }] });
  r.expect('clash: a teacher in two classes in one period', tClash.body?.errors?.some((e) => e.code === 'SECTION_TEACHER_CLASH') === true, statusText(tClash));
  const offDay = [0, 1, 2, 3, 4, 5, 6].find((d) => !c.hours.schoolDays.includes(d));
  if (offDay !== undefined) {
    const nsd = await check({ primaryTeacherId: c.staff[3], meetings: [{ dayOfWeek: offDay, classPeriodId: periodIds[0] }] });
    r.expect('clash: a meeting on a non-school day', nsd.body?.errors?.some((e) => e.code === 'SECTION_MEETING_NOT_SCHOOL_DAY') === true, statusText(nsd));
  }
  const over = await check({ primaryTeacherId: c.staff[3], meetings: c.hours.schoolDays.flatMap((dayOfWeek) => [{ dayOfWeek, classPeriodId: periodIds[0] }, { dayOfWeek, classPeriodId: periodIds[1] }]) });
  r.expect('periodsPerWeek exceeded is flagged', over.body?.warnings?.some((w) => w.code === 'SECTION_MEETINGS_DIFFER_FROM_COURSE') === true, statusText(over));
  if (env.LOCATION_ID) {
    const room = await check({ primaryTeacherId: c.staff[3], locationId: env.LOCATION_ID, meetings: [{ dayOfWeek: day0, classPeriodId: periodIds[0] }] });
    r.expect('clash: a room double-booked', room.body?.errors?.some((e) => e.code === 'SECTION_ROOM_CLASH') === true, statusText(room));
  } else r.skip('clash: a room double-booked', 'LOCATION_ID not given');
  if (env.STUDENT_ID) {
    const a = await c.api.post(`/academics/sections/${sectionOf.get('0:0')}/students`, { studentId: env.STUDENT_ID }, { schoolId: SCHOOL });
    const s = await c.api.post(`/academics/sections/${sectionOf.get('1:0')}/students`, { studentId: env.STUDENT_ID }, { schoolId: SCHOOL });
    r.expect('clash: a student in two sections at once', ok(a) && s.status === 409 && s.code === 'SECTION_STUDENT_CLASH', `${statusText(a)}, ${statusText(s)}`);
    if (ok(a)) await c.api.delete(`/academics/sections/${sectionOf.get('0:0')}/students/${env.STUDENT_ID}`, { schoolId: SCHOOL }, { reason: 'created_by_mistake' });
    if (ok(s)) await c.api.delete(`/academics/sections/${sectionOf.get('1:0')}/students/${env.STUDENT_ID}`, { schoolId: SCHOOL }, { reason: 'created_by_mistake' });
  } else r.skip('clash: a student in two sections at once', 'STUDENT_ID not given');

  const inUse = await c.api.delete(`/schools/${SCHOOL}/class-periods/${periodIds[0]}`);
  r.expect('deleting a class period a section meets in is refused', inUse.status === 409 && inUse.code === 'CLASS_PERIOD_IN_USE', statusText(inUse));
  if (ok(inUse)) c.created.classPeriods = c.created.classPeriods.filter((x) => x !== periodIds[0]);

  // A full week, per teacher, on the control bell.
  if (!regularDay) return r.skip('timetable week', 'no regular school day');
  await setDefault(c, b.controlBell);
  for (const date of datesBetween(regularDay, addDays(regularDay, 6))) {
    const profile = await shiftProfile(c, date);
    const cls = profile.body?.classification ?? 'unknown';
    for (let t = 0; t < 4; t++) {
      const tt = await c.api.get<{ isSchoolDay: boolean | null; periods: Array<{ classPeriodId: string; sectionId: string; startTime: string | null; endTime: string | null }> }>('/academics/sections', { schoolId: SCHOOL, view: 'timetable', date, staffId: c.staff[t] });
      if (!ok(tt) || !tt.body) {
        r.record(`timetable ${cls} day, teacher ${t + 1}`, 'fail', statusText(tt));
        continue;
      }
      const mine = tt.body.periods.filter((p) => runSections.has(p.sectionId));
      if (cls === 'regular') {
        const issues = timetableIssues(tt.body.periods, cells.filter((x) => x.teacher === t), runSections);
        r.expect(`timetable regular day, teacher ${t + 1}: each class once, at its time`, issues.length === 0, issues.slice(0, 3).join('; ') || `${mine.length} periods`);
      } else if (cls === 'exam_day') {
        r.record(`timetable exam day, teacher ${t + 1}`, 'pass', `${mine.length} periods (recorded; exam bell is B6)`);
      } else {
        r.expect(`timetable ${cls} day, teacher ${t + 1}: no classes`, mine.length === 0, `${mine.length} periods, isSchoolDay ${tt.body.isSchoolDay}`);
      }
    }
  }

  // The same day on the bell the periods page builds (no classPeriodId): D1 end to end.
  if (b.frontendBell) {
    await setDefault(c, b.frontendBell);
    const tt = await c.api.get<{ periods: Array<{ classPeriodId: string; sectionId: string; startTime: string | null; endTime: string | null }> }>('/academics/sections', { schoolId: SCHOOL, view: 'timetable', date: regularDay, staffId: c.staff[0] });
    const issues = tt.body ? timetableIssues(tt.body.periods, cells.filter((x) => x.teacher === 0), runSections) : [statusText(tt)];
    r.expect('timetable on the periods page\'s bell: each class once, at its time', issues.length === 0, issues.slice(0, 3).join('; ') || 'ok');
    await setDefault(c, b.controlBell);
  }

  // Reads by section, teacher=me, and role scope.
  const bySection = await c.api.get<{ periods: unknown[] }>('/academics/sections', { schoolId: SCHOOL, view: 'timetable', date: regularDay, sectionId: cells[0].sectionId });
  r.expect('timetable by sectionId: one period', ok(bySection) && bySection.body?.periods.length === 1, `${statusText(bySection)} ${bySection.body?.periods.length ?? ''}`);
  if (c.teacher) {
    const me = await c.teacher.get<{ periods: Array<{ sectionId: string }> }>('/academics/sections', { schoolId: SCHOOL, view: 'timetable', date: regularDay, teacher: 'me' });
    const expected = cells.filter((x) => x.teacher === 0).length;
    r.expect('timetable teacher=me: the teacher\'s own classes', ok(me) && me.body!.periods.filter((p) => runSections.has(p.sectionId)).length === expected, `${statusText(me)} ${me.body?.periods.length ?? ''}/${expected}`);
    const other = await c.teacher.get('/academics/sections', { schoolId: SCHOOL, view: 'timetable', date: regularDay, staffId: c.staff[1] });
    r.expect('a teacher cannot read another teacher\'s timetable', other.status === 403 || other.status === 404, statusText(other));
  } else r.skip('teacher timetable reads', 'TEACHER_TOKEN not given');
  if (c.principal) {
    const any = await c.principal.get('/academics/sections', { schoolId: SCHOOL, view: 'timetable', date: regularDay, staffId: c.staff[1] });
    r.status('a principal reads any teacher\'s timetable at the school', any, 200);
  } else r.skip('principal timetable read', 'PRINCIPAL_TOKEN not given');
  if (env.PARENT_TOKEN && env.STUDENT_ID) {
    const parent = new Api(fetchImpl, BASE, env.PARENT_TOKEN);
    const pr = await parent.get('/academics/sections', { schoolId: SCHOOL, view: 'timetable', date: regularDay, studentId: env.STUDENT_ID });
    r.status('a parent reads their child\'s timetable', pr, 200);
  }
  // The whole school's day, paged: every run cell once at its time, and each run teacher's load.
  type SchoolPage = { periods: Array<{ classPeriodId: string; sectionId: string; startTime: string | null; endTime: string | null }>; teacherLoad?: Array<{ staffId: string; periods: number }>; nextCursor?: string };
  const all: SchoolPage['periods'] = [];
  let load: SchoolPage['teacherLoad'];
  let cursor: string | undefined;
  let pages = 0;
  let failed: ApiResult | undefined;
  do {
    const page = await c.api.get<SchoolPage>('/academics/sections', { schoolId: SCHOOL, view: 'timetable', date: regularDay, scope: 'school', limit: '50', ...(cursor && { cursor }) });
    if (!ok(page) || !page.body) { failed = page; break; }
    all.push(...page.body.periods);
    load = page.body.teacherLoad;
    cursor = page.body.nextCursor;
  } while (cursor && ++pages < 40);
  if (failed) r.record('whole-school timetable read', 'fail', statusText(failed));
  else {
    const issues = timetableIssues(all, cells, runSections);
    r.expect('whole-school timetable: every run class once, at its time', issues.length === 0, issues.slice(0, 3).join('; ') || `${all.length} periods over ${pages + 1} page(s)`);
    const short = c.staff.slice(0, 4).map((id, t) => ({ t, want: cells.filter((x) => x.teacher === t).length, got: load?.find((l) => l.staffId === id)?.periods ?? 0 })).filter((x) => x.got < x.want);
    r.expect('whole-school timetable: each run teacher\'s load counts their run periods', short.length === 0, short.map((x) => `teacher ${x.t + 1} ${x.got}/${x.want}`).join('; ') || 'ok');
  }
  if (c.teacher) {
    const denied = await c.teacher.get('/academics/sections', { schoolId: SCHOOL, view: 'timetable', date: regularDay, scope: 'school' });
    r.expect('a teacher cannot read the whole school\'s timetable', denied.status === 403, statusText(denied));
  }

  // A4 attendance tie-in: the baseline today (B8 is per period).
  r.section('A4 attendance');
  const offDate = datesBetween(regularDay, addDays(regularDay, 6)).find((d) => !c.hours.schoolDays.includes(weekdayNumber(d)));
  for (const [kind, date] of [['school day', regularDay], ['non-school day', offDate]] as const) {
    if (!date) continue;
    const res = await c.api.get('/academics/section-attendance', { schoolId: SCHOOL, sectionId: cells[0].sectionId, date });
    r.record(`GET /academics/section-attendance on a ${kind}`, ok(res) || res.status === 400 || res.status === 422 ? 'pass' : 'fail', `${statusText(res)} (baseline)`);
  }

  // A5 timings.
  r.section('A5 performance');
  const timed = async (name: string, call: () => Promise<ApiResult>) => {
    const ms: number[] = [];
    for (let i = 0; i < 20; i++) ms.push((await call()).ms);
    const v = p95(ms);
    r.expect(`${name} p95 ≤ 1500 ms over 20 calls`, v <= 1500, `p95 ${v} ms`);
  };
  await timed('GET shift-profile', () => shiftProfile(c, regularDay));
  await timed('GET timetable by staffId', () => c.api.get('/academics/sections', { schoolId: SCHOOL, view: 'timetable', date: regularDay, staffId: c.staff[0] }));
  await timed('GET whole-school timetable', () => c.api.get('/academics/sections', { schoolId: SCHOOL, view: 'timetable', date: regularDay, scope: 'school', limit: '50' }));
  await timed('GET bell-schedules', () => c.api.get(`/schools/${SCHOOL}/bell-schedules`));
}

// ---------------------------------------------------------------------------
// A6. Clean-up
// ---------------------------------------------------------------------------

async function cleanup(c: Ctx, before: Snapshot): Promise<void> {
  r.section('A6 clean-up');
  // Re-opening a later school-wide bell ends the earlier bells again (#1733), so
  // school-wide bells go first, then the graded ones; a second pass catches the rest.
  const reopened: string[] = [];
  for (let pass = 0; pass < 2; pass++) {
    const now = await allRows<{ bellScheduleId: string; endDate?: string; gradeLevels?: string[] }>(c.api, `/schools/${SCHOOL}/bell-schedules`);
    const order = [...now.rows].sort((a, b) => (a.gradeLevels?.length ? 1 : 0) - (b.gradeLevels?.length ? 1 : 0));
    for (const row of order) {
      const end = c.originalEnds.get(row.bellScheduleId);
      if (end === undefined || (row.endDate ?? null) === end) continue;
      const res = await c.api.patch(`/schools/${SCHOOL}/bell-schedules/${row.bellScheduleId}`, { endDate: end });
      reopened.push(statusText(res));
    }
  }
  if (reopened.length) r.record('put back the end dates of the bells the run ended', 'pass', reopened.join('; '));
  const restored = await restoreDefault(c);
  if (restored) r.status('restore the school\'s default bell', restored, [200, 201]);
  const del = async (path: string, query?: Record<string, string>) => (await c.api.delete(path, query)).status;
  const failed: string[] = [];
  for (const id of c.created.sections) if (![200, 204].includes(await del(`/academics/sections/${id}`, { schoolId: SCHOOL }))) failed.push('section');
  for (const id of c.created.courses) if (![200, 204].includes(await del(`/academics/courses/${id}`, { schoolId: SCHOOL }))) failed.push('course');
  for (const id of c.created.bells) if (![200, 204, 404].includes(await del(`/schools/${SCHOOL}/bell-schedules/${id}`))) failed.push('bell set');
  for (const id of c.created.classPeriods) if (![200, 204, 404].includes(await del(`/schools/${SCHOOL}/class-periods/${id}`))) failed.push('class period');
  for (const id of [...c.created.blocks]) if (![200, 204, 404].includes((await deleteBlock(c, id)).status)) failed.push('calendar block');
  r.expect('delete every record the run created', failed.length === 0, failed.length ? `failed: ${failed.join(', ')}` : 'all deleted');

  // Sweep: anything still carrying the prefix (a crash between create and record).
  const prefix = c.label;
  const left: string[] = [];
  for (const b of (await allRows<{ bellScheduleId: string; bellScheduleName: string }>(c.api, `/schools/${SCHOOL}/bell-schedules`)).rows) if (b.bellScheduleName.startsWith(prefix)) { await del(`/schools/${SCHOOL}/bell-schedules/${b.bellScheduleId}`); left.push('bell set'); }
  for (const p of (await allRows<{ periodId: string; classPeriodName: string }>(c.api, `/schools/${SCHOOL}/class-periods`)).rows) if (p.classPeriodName.startsWith(prefix)) { await del(`/schools/${SCHOOL}/class-periods/${p.periodId}`); left.push('class period'); }
  for (const k of (await allRows<{ blockId: string; blockName: string }>(c.api, '/calendar-blocks', { schoolId: SCHOOL, academicYearId: c.yearId, limit: 200 })).rows) if (k.blockName?.startsWith(prefix)) { await deleteBlock(c, k.blockId); left.push('calendar block'); }
  if (left.length) r.record('sweep: leftovers with the run prefix', 'pass', `deleted ${left.length}: ${[...new Set(left)].join(', ')}`);

  const after = await snapshot(c);
  const diff = snapshotDiff(before, after);
  r.expect('the school equals its starting snapshot', diff.length === 0, diff.join('; ') || `${after.bellSets} bell sets, ${after.classPeriods} class periods, ${after.sections} sections, ${after.calendarBlocks} calendar blocks`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const missing = ['API_BASE_URL', 'SCHOOL_ID', 'TENANT_ADMIN_TOKEN', 'CONFIRM_TENANT'].filter((k) => !env[k]);
  if (missing.length) {
    console.error(`missing: ${missing.join(', ')} (see scripts/smoke-tests/README.md, "Scheduling and calendar suite")`);
    process.exit(2);
  }
  const api = new Api(fetchImpl, BASE, ADMIN);
  r.section('guard');
  const tenantId = tenantOfToken(ADMIN);
  const tenant = await api.get<{ name?: string; tenantTag?: string }>(`/tenants/${tenantId}`);
  assertTestTenant(ok(tenant) ? tenant.body : undefined, env.CONFIRM_TENANT);
  r.record('the token tenant is the tenant named by CONFIRM_TENANT', 'pass');
  const roles: { principal?: Api; teacher?: Api } = {};
  for (const [key, name] of [['principal', 'PRINCIPAL_TOKEN'], ['teacher', 'TEACHER_TOKEN']] as const) {
    const t = env[name];
    if (!t) continue;
    assertRoleToken(t, tenantId, key);
    roles[key] = new Api(fetchImpl, BASE, t);
  }
  const roleNote = `principal ${roles.principal ? 'given' : 'absent'}, teacher ${roles.teacher ? 'given' : 'absent'}`;
  if (env.REQUIRE_ROLES === '1' && (!roles.principal || !roles.teacher)) throw new Error(`REQUIRE_ROLES=1 but ${roleNote}`);
  r.record('role tokens', 'pass', roleNote);

  r.section('setup');
  const year = await api.get<{ yearId: string; startDate: string; endDate: string }>(`/schools/${SCHOOL}/academic-years/current`);
  if (!ok(year) || !year.body?.yearId) throw new Error(`the current academic year could not be read (${statusText(year)})`);
  const config = await api.get<SchoolHours>(`/schools/${SCHOOL}/configuration`);
  if (!ok(config) || !config.body) throw new Error(`the school configuration could not be read (${statusText(config)})`);
  const hours: SchoolHours = {
    startTime: config.body.startTime || '08:00',
    endTime: config.body.endTime || '15:30',
    periodDuration: config.body.periodDuration || 45,
    schoolDays: config.body.schoolDays?.length ? config.body.schoolDays : [1, 2, 3, 4, 5],
  };
  r.record('school hours', 'pass', `${hours.startTime}–${hours.endTime}, ${hours.periodDuration} min periods, ${hours.schoolDays.length} school days`);

  const c: Ctx = {
    api,
    ...roles,
    label: runLabel(newRunId()),
    yearId: year.body.yearId,
    year: { startDate: year.body.startDate, endDate: year.body.endDate },
    hours,
    today: todayIn(TZ),
    staff: (env.STAFF_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    originalDefault: null,
    originalEnds: new Map(),
    created: { bells: [], classPeriods: [], courses: [], sections: [], blocks: [] },
  };
  const before = await snapshot(c);
  c.originalDefault = before.defaultBell;
  for (const b of (await allRows<{ bellScheduleId: string; endDate?: string }>(api, `/schools/${SCHOOL}/bell-schedules`)).rows) c.originalEnds.set(b.bellScheduleId, b.endDate ?? null);
  r.record('snapshot', 'pass', `${before.bellSets} bell sets, ${before.classPeriods} class periods, ${before.sections} sections, ${before.calendarBlocks} calendar blocks, bell end dates recorded`);

  try {
    const { regularDay, examDays } = await a1(c);
    const b = await a2(c, regularDay, examDays);
    await a2Grades(c, regularDay);
    await a3(c, regularDay, b);
  } catch (err) {
    r.record('run', 'fail', `stopped: ${(err as Error).message}`);
  } finally {
    await cleanup(c, before);
  }

  const report = renderChecks(r.checks, {
    title: 'Scheduling and calendar suite',
    environment: 'unnamed',
    date: c.today,
    commit: env.GIT_SHA,
    notes: [
      `Run label ${c.label}. Gaps open: ${[...gaps].join(', ') || 'none (strict)'}.`,
      'Academic years cannot be deleted, so the suite works in the school\'s current year instead of opening one.',
    ],
  });
  console.log(`\n${report}`);
  if (env.REPORT_PATH) writeFileSync(env.REPORT_PATH, report);
  process.exit(r.failed() ? 1 : 0);
}

main().catch((err) => {
  console.error(`fatal: ${(err as Error).message}`);
  process.exit(1);
});
