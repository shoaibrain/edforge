/**
 * #1895 — class attendance streaks for the principal's good news.
 *
 * A classroom's streak is the run of consecutive school days, counting back
 * from today, on which its register marker shows every rostered student
 * recorded and was first taken on that same day in the school's time zone.
 * A backfilled day (marked later) breaks it. Today, if not marked yet, is
 * skipped rather than counted as a break. Real marks only: the markers are
 * written by the register itself.
 */
import { localIsoDate } from '@app/common-utils';
import type { AttendanceStreakDto } from '@aibrains/shared-types';

export const STREAK_LIMIT = 5;

export interface StreakMarker {
  sectionId: string;
  date: string;
  totalStudents?: number;
  studentsRecorded?: number;
  takenAt?: string;
  courseName?: string;
  sectionNumber?: string;
}

/** Marked in full and first taken on the day itself, in the school's time zone. */
export function markedOnTime(m: StreakMarker, timeZone: string | null): boolean {
  if (!m.takenAt || !(Number(m.totalStudents) > 0) || Number(m.studentsRecorded) < Number(m.totalStudents)) return false;
  const at = new Date(m.takenAt);
  return !Number.isNaN(at.getTime()) && localIsoDate(timeZone, at) === m.date;
}

/**
 * `schoolDays` are the school days of the window, any order, none after
 * `today`; `markers` are every register marker on those days.
 */
export function attendanceStreaks(
  schoolDays: readonly string[],
  markers: readonly StreakMarker[],
  today: string,
  timeZone: string | null,
  inScope: (sectionId: string) => boolean = () => true,
): AttendanceStreakDto[] {
  const days = [...new Set(schoolDays)].filter((d) => d <= today).sort().reverse();
  const good = new Map<string, Set<string>>();
  const latest = new Map<string, StreakMarker>();
  for (const m of markers) {
    if (!inScope(m.sectionId)) continue;
    if (markedOnTime(m, timeZone)) {
      const set = good.get(m.sectionId) ?? new Set<string>();
      set.add(m.date);
      good.set(m.sectionId, set);
    }
    const prev = latest.get(m.sectionId);
    if (!prev || prev.date < m.date) latest.set(m.sectionId, m);
  }
  const out: AttendanceStreakDto[] = [];
  for (const [sectionId, dates] of good) {
    let count = 0;
    let since = '';
    for (const [i, d] of days.entries()) {
      if (dates.has(d)) { count += 1; since = d; continue; }
      if (i === 0 && d === today) continue;
      break;
    }
    if (count < 2) continue;
    const m = latest.get(sectionId)!;
    out.push({
      sectionId, days: count, since,
      ...(m.sectionNumber && { sectionNumber: m.sectionNumber }),
      ...(m.courseName && { courseName: m.courseName }),
    });
  }
  return out
    .sort((a, b) => b.days - a.days || (a.courseName ?? '').localeCompare(b.courseName ?? '') || (a.sectionNumber ?? '').localeCompare(b.sectionNumber ?? '') || a.sectionId.localeCompare(b.sectionId))
    .slice(0, STREAK_LIMIT);
}
