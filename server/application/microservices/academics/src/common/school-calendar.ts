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
  sectionMeetings,
  type SectionMeeting,
  type SectionMeetingHistory,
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

const CLOSING_EVENT_TYPES = new Set(['holiday', 'break', 'non_instructional_day', 'student_holiday', 'weather_day', 'teacher_only', 'in_service']);

/** The day's name: an event that closes the school first, then any event, then the sub-event, then the block. */
export function dayName(cd: CalendarDateResponse): string | undefined {
  const events = cd.calendarEvents ?? [];
  const closing = events.filter((e) => CLOSING_EVENT_TYPES.has(e.eventType));
  return [...closing, ...events].map((e) => e.description).concat(cd.subEventName, cd.blockName).find((n) => !!n?.trim())?.trim();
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
    const row = opts.rows.get(date);
    const name = row && dayName(row);
    const base = { date, weekday, calendarDate: calendarDateOf(date, opts.system), ...(name && { name }) };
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

/**
 * ACAD-7.B08 — the classroom's weekly meetings in effect on `date` (a past
 * timetable from its history before the current one began), or undefined when
 * it has no timetable at all. On a date the school calendar opens, a classroom
 * with a class period and no weekly timetable meets, whatever the school week
 * is now: the calendar holds the week that was in force on the date.
 */
export function meetingsOn(
  section: { meetings?: SectionMeeting[]; classPeriodId?: string; meetingsBeginDate?: string; meetingHistory?: SectionMeetingHistory[] },
  date: string,
  schoolWeek: readonly number[],
  isInstructionalDay?: boolean,
): SectionMeeting[] | undefined {
  if (isInstructionalDay) schoolWeek = [new Date(`${date}T00:00:00Z`).getUTCDay()];
  if (section.meetingsBeginDate && date < section.meetingsBeginDate) {
    const past = section.meetingHistory?.find((h) => (!h.beginDate || h.beginDate <= date) && date <= h.endDate);
    if (past) {
      const m = sectionMeetings(past, schoolWeek);
      return m.length ? m : undefined;
    }
  }
  const m = sectionMeetings(section, schoolWeek);
  return m.length ? m : undefined;
}

/** Whether the classroom meets on `date`: a school day and a meeting on its weekday; undefined with no timetable. */
export function meetsOn(
  section: Parameters<typeof meetingsOn>[0],
  date: string,
  schoolWeek: readonly number[],
  isInstructionalDay: boolean | undefined,
): boolean | undefined {
  if (isInstructionalDay === false) return false;
  const meetings = meetingsOn(section, date, schoolWeek, isInstructionalDay);
  if (!meetings) return undefined;
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return meetings.some((m) => m.dayOfWeek === weekday);
}

/**
 * POL-A5 (recommended default) — the classrooms due to register on a day:
 * the school's designated register classrooms, or every classroom when the
 * school has designated none; a classroom that does not meet that day is not due.
 */
export function registerDue(
  sections: ReadonlyArray<{ keepsDailyRegister?: boolean; meetsToday?: boolean }>,
): boolean[] {
  const designated = sections.some((s) => s.keepsDailyRegister === true);
  return sections.map((s) => (designated ? s.keepsDailyRegister === true : true) && s.meetsToday !== false);
}

/** The fee-structure fields the calendar's fee layer reads (finance table, main key FEE_STRUCTURE#{schoolId}#…). */
export interface FeeScheduleRow {
  feeStructureId: string;
  name: string;
  feeType: string;
  frequency: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  dueDateRule?: { type: string; dayOfMonth?: number } | null;
}

const FEE_PERIOD_MONTHS: Record<string, number> = { monthly: 1, quarterly: 3, annual: 12, one_time: 0 };

/**
 * The due dates a fee's schedule puts in [from, to]. Only a fixed day of the
 * month is a school-wide date; `on_enrollment` and `days_after_enrollment`
 * differ per student, so they add none. The first due date is the fee's day on
 * or after `effectiveFrom`, then one per period while the fee is in effect.
 */
export function feeDueDates(fee: FeeScheduleRow, from: string, to: string): string[] {
  const period = FEE_PERIOD_MONTHS[fee.frequency];
  if (fee.dueDateRule?.type !== 'fixed_day_of_month' || period === undefined) return [];
  const start = fee.effectiveFrom?.slice(0, 10);
  if (!start || !/^\d{4}-\d{2}-\d{2}$/.test(start)) return [];
  const end = [to, fee.effectiveTo?.slice(0, 10)].filter((d): d is string => !!d).sort()[0];
  const day = Math.min(Math.max(fee.dueDateRule.dayOfMonth ?? 1, 1), 28);
  let year = Number(start.slice(0, 4));
  let month = Number(start.slice(5, 7));
  if (Number(start.slice(8, 10)) > day) month += 1;
  const dates: string[] = [];
  for (let i = 0; i < 400; i++) {
    year += Math.floor((month - 1) / 12);
    month = ((month - 1) % 12) + 1;
    const date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (date > end) break;
    if (date >= from) dates.push(date);
    if (period === 0) break;
    month += period;
  }
  return dates;
}

/**
 * #1515 — the due dates of a termly fee in [from, to]: its fixed day in the
 * first month of each of the school's terms (the next month when the term
 * starts after that day), for the terms the fee is in effect for.
 */
export function termFeeDueDates(
  fee: FeeScheduleRow,
  terms: ReadonlyArray<{ startDate: string; endDate: string }>,
  from: string,
  to: string,
): string[] {
  if (fee.frequency !== 'term' || fee.dueDateRule?.type !== 'fixed_day_of_month') return [];
  const day = Math.min(Math.max(fee.dueDateRule.dayOfMonth ?? 1, 1), 28);
  const effectiveFrom = fee.effectiveFrom?.slice(0, 10) ?? '';
  const effectiveTo = fee.effectiveTo?.slice(0, 10);
  const dates: string[] = [];
  for (const term of terms) {
    const start = term.startDate.slice(0, 10);
    let year = Number(start.slice(0, 4));
    let month = Number(start.slice(5, 7));
    if (Number(start.slice(8, 10)) > day) month += 1;
    if (month > 12) { month = 1; year += 1; }
    const date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (date > term.endDate.slice(0, 10) || date < effectiveFrom || (effectiveTo && date > effectiveTo)) continue;
    if (date >= from && date <= to) dates.push(date);
  }
  return dates.sort();
}

export interface LeaveRow {
  staffId: string;
  staffName?: string;
  startDate: string;
  endDate: string;
}

/** Approved leave as one entry per day of [from, to] with anyone away: the count, and the names when `withNames`. */
export function leaveDays(rows: readonly LeaveRow[], from: string, to: string, withNames: boolean): Array<{ date: string; count: number; staff?: Array<{ staffId: string; staffName: string }> }> {
  const byDate = new Map<string, Map<string, string>>();
  for (const r of rows) {
    const first = r.startDate.slice(0, 10) > from ? r.startDate.slice(0, 10) : from;
    const last = r.endDate.slice(0, 10) < to ? r.endDate.slice(0, 10) : to;
    for (let d = first; d <= last; d = addDaysUTC(d, 1)) {
      const staff = byDate.get(d) ?? new Map<string, string>();
      staff.set(r.staffId, r.staffName ?? '');
      byDate.set(d, staff);
    }
  }
  return [...byDate.keys()].sort().map((date) => {
    const staff = byDate.get(date)!;
    return {
      date,
      count: staff.size,
      ...(withNames && { staff: [...staff].map(([staffId, staffName]) => ({ staffId, staffName })).sort((a, b) => a.staffName.localeCompare(b.staffName)) }),
    };
  });
}
