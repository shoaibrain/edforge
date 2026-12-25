/**
 * #1792 — a student's absence over the school days they were expected at
 * school (instructional days inside their enrollment span), not over the days
 * a register happened to be taken. A day nobody marked is "not known": it is
 * reported as coverage and never makes a student look fine.
 */
import {
  MIN_RECORDED_SCHOOL_DAYS,
  attendanceRateWeight,
  type AttendanceCountingPolicy,
} from '@aibrains/shared-types';
import { countedStatus, type SchoolDayLike } from './counted-day';

export interface AbsenceMeasure {
  expectedDays: number;
  recordedDays: number;
  /** Policy-weighted attended days on marked expected days. */
  attended: number;
  /** Marked expected days not attended (recorded − attended). */
  missed: number;
  /** Attended ÷ marked days, percent to two decimals; null with nothing marked. */
  markedRate: number | null;
  /** Marked ÷ expected days, percent to one decimal; null with nothing expected. */
  coveragePct: number | null;
}

/** Below this share of school days marked, a student who is not chronic is "not known". */
export const KNOWN_COVERAGE_PCT = 50;

export function measureAbsence(
  expectedDates: ReadonlyArray<string>,
  records: ReadonlyArray<SchoolDayLike & { date: string }>,
  policy: AttendanceCountingPolicy,
  weigh: (status: string, policy: AttendanceCountingPolicy) => number = attendanceRateWeight,
): AbsenceMeasure {
  const expected = new Set(expectedDates);
  const best = new Map<string, number>();
  for (const r of records) {
    const date = r.date.slice(0, 10);
    if (!expected.has(date)) continue;
    const w = weigh(countedStatus(r), policy);
    if (!best.has(date) || w > best.get(date)!) best.set(date, w);
  }
  const recordedDays = best.size;
  const attended = Math.round([...best.values()].reduce((s, w) => s + w, 0) * 10) / 10;
  return {
    expectedDays: expected.size,
    recordedDays,
    attended,
    missed: Math.round((recordedDays - attended) * 10) / 10,
    markedRate: recordedDays ? Math.round((attended / recordedDays) * 10000) / 100 : null,
    coveragePct: expected.size ? Math.round((recordedDays / expected.size) * 1000) / 10 : null,
  };
}

export type ExpectedAbsenceStanding = 'too_new' | 'chronic' | 'not_known' | 'ok';

/**
 * Chronic: marked absences reach the policy's share of the EXPECTED days
 * (3 absences in 20 school days is 15%, even if only 10 were marked).
 * Fewer expected days than the minimum: too new. Otherwise, under half the
 * days marked: not known.
 */
export function expectedAbsenceStanding(
  m: AbsenceMeasure,
  policy: Pick<AttendanceCountingPolicy, 'chronicThresholdPct'>,
  minimumDays = MIN_RECORDED_SCHOOL_DAYS,
): ExpectedAbsenceStanding {
  if (m.expectedDays === 0 || m.expectedDays < minimumDays) return 'too_new';
  if (m.missed * 100 >= policy.chronicThresholdPct * m.expectedDays) return 'chronic';
  if ((m.coveragePct ?? 0) < KNOWN_COVERAGE_PCT) return 'not_known';
  return 'ok';
}
