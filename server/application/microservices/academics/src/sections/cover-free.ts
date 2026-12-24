/**
 * #2392 — who is free to cover a class period on a date. Pure: the caller
 * reads the day's whole-school timetable, approved leave, staff attendance and
 * the school's teachers.
 *
 * Free = a teacher of the school who is
 * - signed in that day (staff attendance `present`, `late` or `half_day`), when
 *   the school keeps staff attendance and the day is marked;
 * - not teaching or covering in a period that overlaps this one (the same class
 *   period, or overlapping times when both are known);
 * - not on approved leave that day (any approved leave: the leave row does not
 *   say which half of the day a half-day leave takes).
 */
import type { CoverFreeStaffDto, CoverSignInSource, TimetablePeriodDto } from '@aibrains/shared-types';
import type { LeaveCoverRow } from '../common/services/identity-client.service';

/** Staff attendance statuses that say the person is at work (the same set #2429 refuses for someone on leave). */
export const AT_WORK = new Set(['present', 'late', 'half_day']);

export interface CoverSignIn {
  source: CoverSignInSource;
  /** Each staff member's status that day; read only when `source` is `read`. */
  status: ReadonlyMap<string, string>;
}

type PeriodTimes = Pick<TimetablePeriodDto, 'classPeriodId' | 'startTime' | 'endTime'>;

/** Same class period, or both timed and overlapping. */
export function periodsOverlap(a: PeriodTimes, b: PeriodTimes): boolean {
  if (a.classPeriodId === b.classPeriodId) return true;
  if (!a.startTime || !a.endTime || !b.startTime || !b.endTime) return false;
  return a.startTime < b.endTime && b.startTime < a.endTime;
}

/** Who is occupied in a period: its staff, less the absent teacher a substitute covers, plus the substitute. */
export function occupiedIn(p: Pick<TimetablePeriodDto, 'staff' | 'cover'>): string[] {
  const ids = p.staff.map((m) => m.staffId).filter((id) => id !== p.cover?.absentStaffId);
  if (p.cover) ids.push(p.cover.substituteStaffId);
  return [...new Set(ids)];
}

export function signInOf(
  read: { enabled: boolean; entries: ReadonlyArray<{ staffId: string; status: string }> | null } | undefined,
): CoverSignIn {
  if (!read) return { source: 'unavailable', status: new Map() };
  if (!read.enabled) return { source: 'not_kept', status: new Map() };
  if (!read.entries) return { source: 'not_marked', status: new Map() };
  return { source: 'read', status: new Map(read.entries.map((e) => [e.staffId, e.status])) };
}

export function freeForCover(input: {
  date: string;
  target: PeriodTimes;
  periods: readonly TimetablePeriodDto[];
  leave: readonly LeaveCoverRow[];
  signIn: CoverSignIn;
  /** The school's active teachers, by id, with their names. */
  teachers: ReadonlyMap<string, string | null>;
}): CoverFreeStaffDto[] {
  const { date, target, periods, leave, signIn, teachers } = input;
  const busy = new Set<string>();
  const load = new Map<string, number>();
  for (const p of periods) {
    const ids = occupiedIn(p);
    for (const id of ids) load.set(id, (load.get(id) ?? 0) + 1);
    if (periodsOverlap(p, target)) for (const id of ids) busy.add(id);
  }
  const away = new Set(leave.filter((l) => l.startDate <= date && date <= l.endDate).map((l) => l.staffId));
  const out: CoverFreeStaffDto[] = [];
  for (const [staffId, name] of teachers) {
    if (busy.has(staffId) || away.has(staffId)) continue;
    let attendance: CoverFreeStaffDto['attendance'] = null;
    if (signIn.source === 'read') {
      const status = signIn.status.get(staffId);
      if (!status || !AT_WORK.has(status)) continue;
      attendance = status as CoverFreeStaffDto['attendance'];
    }
    out.push({ staffId, name, attendance, periodsToday: load.get(staffId) ?? 0 });
  }
  // The lightest day first, then by name.
  return out.sort((a, b) => a.periodsToday - b.periodsToday || (a.name ?? '').localeCompare(b.name ?? '') || a.staffId.localeCompare(b.staffId));
}
