/**
 * ACAD-1.B12 (ADR-03) — one definition of the school-policy arithmetic used by
 * the server's grade and attendance summaries and by the tenant UI. Pure; the
 * shared fixtures in `academic-policy.fixtures.ts` pin both sides.
 */
import {
  attendanceRateWeight,
  PLATFORM_ATTENDANCE_COUNTING_POLICY,
  type AttendanceCountingPolicy,
} from '../schemas/common-policies';
import type { RoundingRule } from '../schemas/academics/grading-policy.schema';

export type { RoundingRule };

export interface PolicyLetterBand {
  letter: string;
  minPercentage: number;
  maxPercentage: number;
  gpaPoints?: number;
  isPassing?: boolean;
  isTerminalFail?: boolean;
}

export interface GradeScalePolicy {
  letterGrades: readonly PolicyLetterBand[];
  minimumPassingGrade?: number | null;
  roundingRule?: RoundingRule;
}

/** A percent rounded to two decimals by the policy's rule, guarding float noise (79.995 → 80). */
export function roundPercent(value: number, rule: RoundingRule = 'nearest'): number {
  const fixed = Math.round(value * 100 * 1e6) / 1e6;
  const rounded = rule === 'up' ? Math.ceil(fixed) : rule === 'down' ? Math.floor(fixed) : Math.round(fixed);
  return rounded / 100;
}

export function passMark(policy: Pick<GradeScalePolicy, 'minimumPassingGrade'> | null | undefined): number | null {
  return typeof policy?.minimumPassingGrade === 'number' ? policy.minimumPassingGrade : null;
}

/**
 * An `NG` row that holds the bottom of a scale, with a range and no points: the
 * 2083 Nepal directive's "not graded" below 35. It is an ordinary failing row,
 * not a terminal-fail one, so every reader and editor of a scale sees it. Under
 * such a scale a failed theory or practical part is NG too.
 */
export function notGradedFloor<T extends PolicyLetterBand>(letterGrades: readonly T[] | null | undefined): T | undefined {
  return (letterGrades ?? []).find(band => band.letter === 'NG' && band.isTerminalFail !== true
    && band.isPassing !== true && band.gpaPoints === 0 && band.minPercentage === 0 && band.maxPercentage > 0);
}

/** Bands on the 0–100 scale, best first. Terminal-fail letters are never matched by percent. */
export function numericBands<T extends PolicyLetterBand>(letterGrades: readonly T[] | null | undefined): T[] {
  return (letterGrades ?? []).filter(band => band.isTerminalFail !== true).sort((a, b) => b.minPercentage - a.minPercentage);
}

/**
 * The band a mark earns: round once by the policy's rule, then take the best
 * band whose floor it reaches. The floor alone also covers decimals between
 * legacy integer bands (89 | 90) and extra credit above 100.
 */
export function letterBandFor<T extends PolicyLetterBand>(
  percent: number,
  policy: { letterGrades: readonly T[]; roundingRule?: RoundingRule },
): T | null {
  if (!Number.isFinite(percent) || percent < 0) return null;
  const score = roundPercent(percent, policy.roundingRule ?? 'nearest');
  return numericBands(policy.letterGrades).find(band => score >= band.minPercentage) ?? null;
}

/** A band passes by its own flag, else by reaching the pass mark, else it passes. */
export function bandPasses(band: PolicyLetterBand, mark: number | null): boolean {
  if (typeof band.isPassing === 'boolean') return band.isPassing;
  return mark === null ? true : band.minPercentage >= mark;
}

export type MarkState = 'scored' | 'missing' | 'excused' | 'blank';

/**
 * Blank (no mark yet) contributes nothing; missing counts as zero; excused is
 * left out. Excused wins over missing.
 */
export function markState(entry: { earnedPoints?: number | null; isMissing?: boolean; isExcused?: boolean }): MarkState {
  if (entry.isExcused) return 'excused';
  if (entry.isMissing) return 'missing';
  return typeof entry.earnedPoints === 'number' && Number.isFinite(entry.earnedPoints) ? 'scored' : 'blank';
}

// School-local pre-primary codes and the canonical descriptors they report as
// (PG, NUR → ECD; LKG, UKG → PPC), plus PK and K/KG (POL-A3 recommended default).
const PRE_PRIMARY = new Set(['ECD', 'PPC', 'PG', 'NUR', 'LKG', 'UKG', 'PK', 'K', 'KG']);

export function isPrePrimary(gradeLevel: string | null | undefined): boolean {
  return !!gradeLevel && PRE_PRIMARY.has(gradeLevel.trim().toUpperCase());
}

/** A course is pre-primary when every grade it teaches is; its marks are shown but never judged. */
export function isPrePrimaryCourse(gradeLevels: readonly string[] | null | undefined): boolean {
  return !!gradeLevels && gradeLevels.length > 0 && gradeLevels.every(isPrePrimary);
}

export interface AttendanceDay {
  /** Unique students with a record. */
  marked: number;
  /** Students counted at school, partial days weighted. */
  attended: number;
  absent: number;
  /** attended ÷ marked, 0–100 to one decimal; null when nobody is marked. */
  rate: number | null;
}

export function attendanceRate(attended: number, marked: number): number | null {
  return marked > 0 ? Math.min(100, Math.round((attended / marked) * 1000) / 10) : null;
}

/**
 * One day's attendance. A student with records in several classrooms counts
 * once, at their best weight under the school's counting policy.
 */
export function attendanceDay(
  records: ReadonlyArray<{ studentId: string; status: string }>,
  policy: AttendanceCountingPolicy = PLATFORM_ATTENDANCE_COUNTING_POLICY,
): AttendanceDay {
  const best = new Map<string, number>();
  for (const record of records) {
    const weight = attendanceRateWeight(record.status, policy);
    best.set(record.studentId, Math.max(best.get(record.studentId) ?? 0, weight));
  }
  let attended = 0;
  let absent = 0;
  for (const weight of best.values()) {
    attended += weight;
    if (weight === 0) absent++;
  }
  return { marked: best.size, attended, absent, rate: attendanceRate(attended, best.size) };
}

/**
 * A day's weight toward chronic absence: as for the rate, except excused,
 * which `chronicCountsExcused` (default true) counts as an absence.
 */
export function chronicDayWeight(
  status: string,
  policy: AttendanceCountingPolicy = PLATFORM_ATTENDANCE_COUNTING_POLICY,
): number {
  if (status === 'excused') return policy.chronicCountsExcused ? 0 : 1;
  return attendanceRateWeight(status, policy);
}

export type AbsenceStanding = 'chronic' | 'ok' | 'too_new';

export const MIN_RECORDED_SCHOOL_DAYS = 10;

/**
 * Chronically absent: absent on at least the policy's chronic share of the
 * recorded school days. Fewer recorded days than the minimum is not judged.
 */
export function absenceStanding(
  attendedDays: number,
  recordedDays: number,
  policy: Pick<AttendanceCountingPolicy, 'chronicThresholdPct'> = PLATFORM_ATTENDANCE_COUNTING_POLICY,
  minimumDays = MIN_RECORDED_SCHOOL_DAYS,
): AbsenceStanding {
  if (recordedDays < minimumDays || recordedDays === 0) return 'too_new';
  return (recordedDays - attendedDays) * 100 >= policy.chronicThresholdPct * recordedDays ? 'chronic' : 'ok';
}
