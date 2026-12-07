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
 * it has no timetable at all.
 */
export function meetingsOn(
  section: { meetings?: SectionMeeting[]; classPeriodId?: string; meetingsBeginDate?: string; meetingHistory?: SectionMeetingHistory[] },
  date: string,
  schoolWeek: readonly number[],
): SectionMeeting[] | undefined {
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
  const meetings = meetingsOn(section, date, schoolWeek);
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
