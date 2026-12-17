/// <reference types="node" />
/**
 * The pure half of `scheduling-calendar-e2e.ts` (#1638 part A): the school day
 * the suite models, the bodies it sends, and the checks it makes on what comes
 * back. Nothing here does I/O, so `scheduling-calendar-e2e.spec.ts` covers it.
 *
 * The modelled day mirrors a two-shift PABSON school: a morning shift
 * 06:00–10:30 and a day shift 11:00–17:00 whose 7 class periods of 40 minutes
 * start at 12:15, with a 20-minute "Tiffin" after period 4 and a non-class
 * "Tiffin care" block at the end. Each shift is a bell set with its own hours
 * (#1638 B3); the timetable checks run on a day inside the school's own
 * hours and period length, so the shift checks never hide a regression
 * elsewhere.
 */

import { isGradeInList } from '../../../packages/shared-types/src/schemas/academics/course-rules.schema';

// ---------------------------------------------------------------------------
// Known gaps
// ---------------------------------------------------------------------------

/**
 * #1638 items the deployed backend does not do yet. A check tied to one of
 * them is reported as `gap` while the server still behaves the old way, and
 * as `pass` once it does; the PR that lands an item removes it here, which
 * makes its checks strict. `SCHED_E2E_STRICT=1` treats every gap as a failure.
 */
export const KNOWN_GAPS = {
} as const;
export type GapId = keyof typeof KNOWN_GAPS;

export function openGaps(env: NodeJS.ProcessEnv = process.env): Set<GapId> {
  if (env.SCHED_E2E_STRICT === '1') return new Set();
  return new Set(Object.keys(KNOWN_GAPS) as GapId[]);
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

export const minutesOf = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};
export const hhmmOf = (minutes: number): string =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** YYYY-MM-DD in `timeZone` for `now`. */
export function todayIn(timeZone: string, now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 0 = Sunday … 6 = Saturday, the section meetings' day numbers. */
export const weekdayNumber = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay();

export function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------------------------------------------------------------------------
// The day
// ---------------------------------------------------------------------------

export interface DayBlock {
  name: string;
  kind: 'class' | 'break' | 'other';
  start: string;
  end: string;
}

/**
 * The day shift the suite builds: `periods` class periods of `length` minutes
 * from `start`, a `breakName` break of `breakLength` after `breakAfter`, then
 * an optional non-class block of `tailLength` at the end.
 */
export function dayShift(o: {
  label: string;
  start: string;
  periods: number;
  length: number;
  breakAfter: number;
  breakLength: number;
  breakName: string;
  tailName?: string;
  tailLength?: number;
}): DayBlock[] {
  const out: DayBlock[] = [];
  let t = minutesOf(o.start);
  for (let i = 1; i <= o.periods; i++) {
    out.push({ name: `${o.label} Period ${i}`, kind: 'class', start: hhmmOf(t), end: hhmmOf(t + o.length) });
    t += o.length;
    if (i === o.breakAfter) {
      out.push({ name: o.breakName, kind: 'break', start: hhmmOf(t), end: hhmmOf(t + o.breakLength) });
      t += o.breakLength;
    }
  }
  if (o.tailName && o.tailLength) out.push({ name: o.tailName, kind: 'other', start: hhmmOf(t), end: hhmmOf(t + o.tailLength) });
  return out;
}

/** The pilot's day shift, as the school prints it; a shift only with grades and its own hours (B3). */
export const pilotDayShift = (label: string) =>
  dayShift({ label, start: '12:15', periods: 7, length: 40, breakAfter: 4, breakLength: 20, breakName: 'Tiffin', tailName: 'Tiffin care', tailLength: 15 });

/** The pilot's morning shift, from 06:00; a shift only with grades and its own hours (B3). */
export const pilotMorningShift = (label: string) =>
  dayShift({ label: `${label} Morning`, start: '06:00', periods: 5, length: 45, breakAfter: 3, breakLength: 15, breakName: 'Tiffin' });

export interface SchoolHours {
  startTime: string;
  endTime: string;
  periodDuration: number;
  /** 0 = Sunday … 6 = Saturday. */
  schoolDays: number[];
}

/**
 * The same shape as the pilot's day shift on the school's own hours and
 * period length, which the server accepts today: as many class periods (up
 * to 7) as fit between the school's start and end.
 */
export function workingDayShift(label: string, hours: SchoolHours): DayBlock[] {
  const room = minutesOf(hours.endTime) - minutesOf(hours.startTime) - 20;
  const periods = Math.max(1, Math.min(7, Math.floor(room / hours.periodDuration)));
  return dayShift({ label, start: hours.startTime, periods, length: hours.periodDuration, breakAfter: Math.min(4, periods - 1) || -1, breakLength: 20, breakName: 'Tiffin' });
}

const PERIOD_TYPE = { class: 'instructional', break: 'recess', other: 'assembly' } as const;

/**
 * A bell schedule's `classPeriods` for `blocks`. `numbering` picks how
 * `periodNumber` is set, as each writer does today:
 * - `frontend`: from 0, breaks counted (the periods page);
 * - `preset`: from 1, breaks counted (`bell-schedule-presets.ts`);
 * - `offset`: from `offset`, breaks counted, so a class block's number lands
 *   on another class period's `sortOrder` (the D1 reproduction).
 * `classPeriodIds`, when given, names each class block's class period by name.
 */
export function bellBlocks(
  blocks: DayBlock[],
  numbering: 'frontend' | 'preset' | { offset: number },
  classPeriodIds?: Map<string, string>,
) {
  const first = numbering === 'frontend' ? 0 : numbering === 'preset' ? 1 : numbering.offset;
  return blocks.map((b, i) => ({
    classPeriodName: b.name,
    periodNumber: first + i,
    periodType: PERIOD_TYPE[b.kind],
    startTime: b.start,
    endTime: b.end,
    durationMinutes: minutesOf(b.end) - minutesOf(b.start),
    isAcademic: b.kind === 'class',
    ...(b.kind === 'class' && classPeriodIds?.get(b.name) ? { classPeriodId: classPeriodIds.get(b.name) } : {}),
  }));
}

/** The standalone class periods for the class blocks, with `sortOrder` from `firstSortOrder`. */
export function classPeriodBodies(blocks: DayBlock[], periodSet: string, firstSortOrder: number) {
  return blocks
    .filter((b) => b.kind === 'class')
    .map((b, i) => ({
      classPeriodName: b.name,
      startTime: b.start,
      endTime: b.end,
      sortOrder: firstSortOrder + i,
      periodType: 'instructional' as const,
      periodSet,
      isAcademic: true,
    }));
}

// ---------------------------------------------------------------------------
// D1: block → class period mapping
// ---------------------------------------------------------------------------

export interface ShiftBellPeriod {
  classPeriodId: string | null;
  name: string;
  startTime: string;
  endTime: string;
  periodType: string;
  isAcademic: boolean;
}
export interface ClassPeriodRow {
  periodId: string;
  classPeriodName: string;
}

const norm = (v: string) => v.trim().toLowerCase();

/**
 * What is wrong with a resolved bell's mapping. A class block must resolve to
 * the class period of the same name when the school has exactly one, never to
 * a differently named one, and two blocks never share one; a break never takes
 * a class period. Answers one line per problem, naming blocks by position.
 */
export function mappingIssues(periods: ShiftBellPeriod[], classPeriods: ClassPeriodRow[]): string[] {
  const issues: string[] = [];
  const byId = new Map(classPeriods.map((c) => [c.periodId, c]));
  const seen = new Map<string, number>();
  periods.forEach((p, i) => {
    const at = `block ${i + 1}`;
    if (!p.isAcademic) {
      if (p.classPeriodId) issues.push(`${at} is a break and took a class period`);
      return;
    }
    const sameName = classPeriods.filter((c) => norm(c.classPeriodName) === norm(p.name));
    if (p.classPeriodId) {
      const prior = seen.get(p.classPeriodId);
      if (prior !== undefined) issues.push(`${at} shares a class period with block ${prior + 1}`);
      seen.set(p.classPeriodId, i);
      const target = byId.get(p.classPeriodId);
      if (!target) issues.push(`${at} names a class period the school does not have`);
      else if (sameName.length === 1 && target.periodId !== sameName[0].periodId) issues.push(`${at} maps to another period's class period`);
    } else if (sameName.length === 1) {
      issues.push(`${at} has no class period though one has its name`);
    }
  });
  return issues;
}

// ---------------------------------------------------------------------------
// Timetable
// ---------------------------------------------------------------------------

export interface Cell {
  sectionId: string;
  classPeriodId: string;
  /** Bell start and end of that class period on a regular day. */
  start: string;
  end: string;
}
export interface TimetablePeriod {
  classPeriodId: string;
  sectionId: string;
  startTime: string | null;
  endTime: string | null;
}

/**
 * A regular day's timetable against the cells expected on it: every cell
 * appears once, at its bell time, and nothing else of the run appears.
 */
export function timetableIssues(got: TimetablePeriod[], expected: Cell[], runSections: Set<string>): string[] {
  const issues: string[] = [];
  const mine = got.filter((p) => runSections.has(p.sectionId));
  for (const cell of expected) {
    const hits = mine.filter((p) => p.sectionId === cell.sectionId && p.classPeriodId === cell.classPeriodId);
    if (hits.length === 0) issues.push(`missing ${cell.start}`);
    else if (hits.length > 1) issues.push(`twice ${cell.start}`);
    else if (hits[0].startTime !== cell.start || hits[0].endTime !== cell.end) issues.push(`at ${hits[0].startTime ?? 'null'} not ${cell.start}`);
  }
  const extra = mine.filter((p) => !expected.some((c) => c.sectionId === p.sectionId && c.classPeriodId === p.classPeriodId));
  if (extra.length) issues.push(`${extra.length} unexpected`);
  return issues;
}

/**
 * The week the suite fills: `classes` classes, each meeting one section per
 * class period every school day, and teacher `(class + period) % teachers` in
 * each cell, so no teacher is in two classes in one period and every teacher
 * carries 4–7 periods a day for 3 classes × 7 periods × 4 teachers.
 */
export function teacherFor(classIndex: number, periodIndex: number, teachers: number): number {
  return (classIndex + periodIndex) % teachers;
}

export function periodsPerTeacher(classes: number, periods: number, teachers: number): number[] {
  const out = new Array(teachers).fill(0);
  for (let c = 0; c < classes; c++) for (let p = 0; p < periods; p++) out[teacherFor(c, p, teachers)]++;
  return out;
}

// ---------------------------------------------------------------------------
// Performance
// ---------------------------------------------------------------------------

export function p95(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

/** What the run must leave as it found: counts and the default, never ids in the report. */
export interface Snapshot {
  bellSets: number;
  defaultBell: string | null;
  classPeriods: number;
  sections: number;
  courses: number;
  calendarBlocks: number;
  /**
   * Each bell's end date, by id. A school-wide bell the run creates ends the
   * bells already running the day before (#1733), so clean-up puts these back.
   */
  bellEnds: string;
}

export function snapshotDiff(before: Snapshot, after: Snapshot): string[] {
  return (Object.keys(before) as (keyof Snapshot)[])
    .filter((k) => before[k] !== after[k])
    .map((k) => (k === 'defaultBell' ? 'the default bell changed' : `${k} ${before[k]} → ${after[k]}`));
}

/** A run-prefixed name: `SCE-<runId> …`. */
export const runLabel = (runId: string) => `SCE-${runId}`;

// ---------------------------------------------------------------------------
// Grades the run may use
// ---------------------------------------------------------------------------

export interface GradeBell {
  isActive?: boolean;
  dayType?: string;
  effectiveDate?: string;
  endDate?: string;
  gradeLevels?: string[];
}

/**
 * The enabled grades no live regular graded bell times on `today`. A classroom
 * of a grade with its own bell may only meet in that bell's periods
 * (SECTION_PERIOD_OUTSIDE_BELL), and a second graded bell for it is refused
 * (BELL_GRADE_CONFLICT), so the run's courses and its grade bell use these.
 */
export function gradesWithoutOwnBell(enabled: readonly string[], bells: readonly GradeBell[], today: string): string[] {
  const graded = bells.filter((b) => b.isActive !== false && (b.dayType ?? 'regular') === 'regular'
    && (!b.effectiveDate || b.effectiveDate <= today) && (!b.endDate || b.endDate >= today) && b.gradeLevels?.length);
  return enabled.filter((g) => !graded.some((b) => isGradeInList(g, b.gradeLevels ?? [])));
}
