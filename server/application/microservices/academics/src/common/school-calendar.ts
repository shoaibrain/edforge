/**
 * ACAD-7.B01 (ADR-04) — pure school-calendar maths: the school's months
 * (BS through the shared-types converter, never a second one), and each day's
 * instructional status from the school's CalendarDate row, else its week.
 */
import {
  bsToGregorian,
  getBsMonthDays,
  gregorianToBs,
  isBsYearSupported,
  type SchoolCalendarDay,
  type SchoolCalendarMonth,
  type SchoolCalendarSystem,
} from '@aibrains/shared-types';
import type { CalendarDateResponse } from './services/identity-client.service';

export type NonInstructionalReason = 'holiday' | 'vacation' | 'weekend' | 'break' | 'non_instructional';

/**
 * The most specific reason a calendar-date row is non-instructional.
 * Precedence (aligned with identity's ShiftResolverService): isWeekend →
 * 'weekend'; a 'break' event → 'vacation'; isHoliday → 'holiday'; otherwise
 * 'non_instructional' (e.g. teacher-only days).
 */
export function deriveNonInstructionalReason(cd: CalendarDateResponse): NonInstructionalReason {
  if (cd.isWeekend) return 'weekend';
  const events = cd.calendarEvents ?? [];
  if (events.some((e) => e.eventType === 'break')) return 'vacation';
  if (cd.isHoliday) return 'holiday';
  return 'non_instructional';
}

export function addDaysUTC(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** The month of `date` in the school's calendar, as `YYYY-MM`. */
export function calendarMonthOf(date: string, system: SchoolCalendarSystem): string {
  if (system === 'gregorian') return date.slice(0, 7);
  const bs = gregorianToBs(date);
  return `${bs.year}-${pad2(bs.month)}`;
}

/** The day `date` in the school's calendar, as `YYYY-MM-DD`. */
export function calendarDateOf(date: string, system: SchoolCalendarSystem): string {
  if (system === 'gregorian') return date;
  const bs = gregorianToBs(date);
  return `${bs.year}-${pad2(bs.month)}-${pad2(bs.day)}`;
}

/**
 * The Gregorian bounds of a school-calendar month, end inclusive. Throws a
 * RangeError for a month outside the supported BS range or a malformed one.
 */
export function calendarMonthWindow(calendarMonth: string, system: SchoolCalendarSystem): { startDate: string; endDate: string } {
  const m = /^(\d{4})-(\d{2})$/.exec(calendarMonth);
  const year = m ? Number(m[1]) : NaN;
  const month = m ? Number(m[2]) : NaN;
  if (!m || month < 1 || month > 12) throw new RangeError(`calendarMonth must be YYYY-MM, got ${calendarMonth}`);
  if (system === 'gregorian') {
    const startDate = `${m[1]}-${m[2]}-01`;
    const next = month === 12 ? `${year + 1}-01-01` : `${m[1]}-${pad2(month + 1)}-01`;
    return { startDate, endDate: addDaysUTC(next, -1) };
  }
  if (!isBsYearSupported(year)) throw new RangeError(`BS year ${year} is outside the supported range`);
  return { startDate: bsToGregorian(year, month, 1), endDate: bsToGregorian(year, month, getBsMonthDays(year, month)) };
}

/**
 * Each date of [startDate, endDate]: outside the academic year it is not
 * instructional; a CalendarDate row decides; with no row, the school week does.
 */
export function classifyDays(
  startDate: string,
  endDate: string,
  opts: {
    system: SchoolCalendarSystem;
    schoolWeek: readonly number[];
    year: { startDate: string; endDate: string };
    rows: ReadonlyMap<string, CalendarDateResponse>;
  },
): SchoolCalendarDay[] {
  const days: SchoolCalendarDay[] = [];
  const week = new Set(opts.schoolWeek);
  for (let date = startDate; date <= endDate; date = addDaysUTC(date, 1)) {
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const base = { date, weekday, calendarDate: calendarDateOf(date, opts.system) };
    const row = opts.rows.get(date);
    if (date < opts.year.startDate || date > opts.year.endDate) {
      days.push({ ...base, isInstructionalDay: false, reason: 'outside_year', source: row ? 'calendar' : 'week' });
    } else if (row) {
      days.push({ ...base, isInstructionalDay: row.isInstructionalDay, ...(!row.isInstructionalDay && { reason: deriveNonInstructionalReason(row) }), source: 'calendar' });
    } else {
      days.push({ ...base, isInstructionalDay: week.has(weekday), ...(!week.has(weekday) && { reason: 'weekend' as const }), source: 'week' });
    }
  }
  return days;
}

/** The school months the days fall in, each with its full bounds and its instructional days. */
export function monthsOf(days: readonly SchoolCalendarDay[], system: SchoolCalendarSystem): SchoolCalendarMonth[] {
  const months = new Map<string, SchoolCalendarMonth>();
  for (const d of days) {
    const key = calendarMonthOf(d.date, system);
    let month = months.get(key);
    if (!month) {
      month = { calendarMonth: key, ...calendarMonthWindow(key, system), instructionalDays: 0 };
      months.set(key, month);
    }
    if (d.isInstructionalDay) month.instructionalDays++;
  }
  return [...months.values()];
}
