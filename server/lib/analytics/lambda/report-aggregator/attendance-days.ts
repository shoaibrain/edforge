/**
 * #1791 — Flash II `total_attendance_days` on the same definition as the IEMIS
 * monthly return (academics monthly-report.service): the student's expected
 * school days are the instructional days of the year, through the school's
 * today, inside their enrollment spans; attended days are policy-weighted
 * (half day 0.5) and rounded half up per school month, as each monthly return
 * is, then summed. Records on a non-school day or outside the spans do not
 * count. Absent = marked days not attended; a day nobody marked is
 * `unmarkedDays`, never absent, so present + absent + unmarked = school days.
 */
import {
  ARCHETYPE_SCHOOL_DAYS,
  PLATFORM_ATTENDANCE_COUNTING_POLICY,
  expectedDatesFor,
  applySchoolAttendanceCounting,
  getArchetypeAttendanceDefaults,
  getArchetypeDefaults,
  gregorianToBs,
  iemisWholeDays,
  resolveAttendanceMembership,
  studentAttendanceMetrics,
  type AttendanceCountingPolicy,
  type MembershipEnrollment,
} from '@aibrains/shared-types';
import type { ReportRowAttendance } from './types';

export type CalendarSystem = 'gregorian' | 'bikram_sambat';

const FALLBACK_SCHOOL_WEEK = [1, 2, 3, 4, 5];

export interface AttendanceRules {
  calendarSystem: CalendarSystem;
  policy: AttendanceCountingPolicy;
  /** Weekdays 0 (Sunday) – 6 the school meets when no calendar row says otherwise. */
  schoolWeek: readonly number[];
}

/** `schoolCounting` (#1791): the school's own counting choices, as the monthly return applies them. */
export function rulesFor(archetype: string | undefined, configuredSchoolDays: unknown, schoolCounting?: unknown): AttendanceRules {
  const configured = Array.isArray(configuredSchoolDays)
    ? [...new Set(configuredSchoolDays.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6))].sort()
    : [];
  const key = archetype?.toUpperCase() as keyof typeof ARCHETYPE_SCHOOL_DAYS | undefined;
  let calendarSystem: CalendarSystem = 'gregorian';
  try {
    if (archetype && getArchetypeDefaults(archetype).calendarSystem === 'bikram_sambat') calendarSystem = 'bikram_sambat';
  } catch {
    // Unknown archetype: Gregorian months.
  }
  return {
    calendarSystem,
    policy: applySchoolAttendanceCounting(archetype ? getArchetypeAttendanceDefaults(archetype).countingPolicy : PLATFORM_ATTENDANCE_COUNTING_POLICY, schoolCounting),
    schoolWeek: configured.length ? configured : [...((key && ARCHETYPE_SCHOOL_DAYS[key]) || FALLBACK_SCHOOL_WEEK)],
  };
}

/** The calendar day `now` falls on in `timeZone`; the UTC day without a known zone. */
export function schoolToday(timeZone: string | undefined, now: Date = new Date()): string {
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    } catch {
      // Not an IANA zone this runtime knows.
    }
  }
  return now.toISOString().slice(0, 10); // allow-utc-today: no school time zone known
}

const addDay = (date: string): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

/**
 * Instructional dates in [startDate, endDate]: a calendar row decides its
 * day; with no row the school week does (the calendar is sparse by design).
 */
export function instructionalDates(
  startDate: string,
  endDate: string,
  schoolWeek: readonly number[],
  rows: ReadonlyMap<string, boolean>,
): string[] {
  const week = new Set(schoolWeek);
  const out: string[] = [];
  for (let date = startDate; date <= endDate; date = addDay(date)) {
    const row = rows.get(date);
    const isSchoolDay = row ?? week.has(new Date(`${date}T00:00:00Z`).getUTCDay());
    if (isSchoolDay) out.push(date);
  }
  return out;
}

export function schoolMonthOf(date: string, system: CalendarSystem): string {
  if (system === 'gregorian') return date.slice(0, 7);
  const bs = gregorianToBs(date);
  return `${bs.year}-${String(bs.month).padStart(2, '0')}`;
}

export interface AttendanceRecord {
  date: string;
  status: string;
}

/**
 * One student's Flash II attendance. `enrollments` are all of the student's
 * associations for the year (for their spans); `yearDates` the school's
 * instructional dates through the counting day.
 */
export function flashIIAttendance(
  enrollments: ReadonlyArray<MembershipEnrollment>,
  yearDates: ReadonlyArray<string>,
  records: ReadonlyArray<AttendanceRecord>,
  rules: AttendanceRules,
): ReportRowAttendance {
  const studentId = enrollments[0]?.studentId ?? '';
  const member = resolveAttendanceMembership(enrollments).students.get(studentId);
  const expected = member ? expectedDatesFor(yearDates, member.spans) : [];

  const byMonth = new Map<string, string[]>();
  for (const d of expected) {
    const m = schoolMonthOf(d, rules.calendarSystem);
    byMonth.set(m, [...(byMonth.get(m) ?? []), d]);
  }
  let presentDays = 0;
  let recordedDays = 0;
  let offCalendarRecords = 0;
  const expectedSet = new Set(expected);
  for (const dates of byMonth.values()) {
    const inMonth = new Set(dates);
    const metrics = studentAttendanceMetrics(dates, records.filter((r) => inMonth.has(r.date.slice(0, 10))), rules.policy);
    presentDays += iemisWholeDays(metrics.attendedDays);
    recordedDays += metrics.recordedDays;
  }
  for (const r of records) if (!expectedSet.has(r.date.slice(0, 10))) offCalendarRecords++;

  return {
    presentDays,
    absentDays: recordedDays - presentDays,
    totalInstructionalDays: expected.length,
    recordedDays,
    unmarkedDays: expected.length - recordedDays,
    offCalendarRecords,
  };
}
