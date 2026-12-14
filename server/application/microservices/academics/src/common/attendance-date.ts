import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { localIsoDate } from '@app/common-utils';
import { deriveNonInstructionalReason } from './school-calendar';
import type { CalendarDateResponse } from './services/identity-client.service';

/** What the date check reads: null when the school has none, undefined when the read failed. */
export interface AttendanceDateReads {
  timeZone(): Promise<string | null>;
  calendarDate(): Promise<CalendarDateResponse | null | undefined>;
  schoolWeek(): Promise<number[] | null | undefined>;
  yearSpans(): Promise<Array<{ startDate: string; endDate: string }> | null | undefined>;
}

const refuse = (date: string, reason: string, message: string, description?: string) =>
  new BadRequestException({
    message,
    errorCode: 'DATE_NOT_INSTRUCTIONAL',
    code: 'DATE_NOT_INSTRUCTIONAL',
    details: { date, reason, ...(description && { description }) },
  });

/*
 * One rule for every attendance write: no future date (the tenant's own
 * day), no date outside every academic year of the school, and no
 * non-instructional day. A day the calendar has no row for falls back to the
 * school week, so a weekend is refused even before the year's days are
 * generated. A read that fails (identity down) leaves its check open, unless
 * `failClosed` (#1667, tenants on `acadDayState`): then the write is refused
 * with 503 ATTENDANCE_CALENDAR_UNAVAILABLE and nothing is saved.
 *
 * Answers the school week, for the classroom-meeting check.
 */
export async function assertAttendanceDate(
  date: string,
  reads: AttendanceDateReads,
  now: Date = new Date(),
  opts: { failClosed?: boolean } = {},
): Promise<number[] | null> {
  const [timeZone, row, week, spans] = await Promise.all([
    reads.timeZone().catch(() => null),
    reads.calendarDate(),
    reads.schoolWeek().catch(() => undefined),
    reads.yearSpans().catch(() => undefined),
  ]);
  if (opts.failClosed && (row === undefined || week === undefined || spans === undefined)) {
    throw new ServiceUnavailableException({
      code: 'ATTENDANCE_CALENDAR_UNAVAILABLE',
      message: "The school's calendar could not be read, so attendance was not saved. Try again.",
      details: { date, unavailable: [row === undefined && 'calendar', week === undefined && 'schoolWeek', spans === undefined && 'academicYears'].filter(Boolean) },
    });
  }
  const today = localIsoDate(timeZone, now);
  if (date > today) {
    throw new BadRequestException({
      message: `Attendance cannot be recorded for a future date (${date}).`,
      errorCode: 'ATTENDANCE_DATE_IN_FUTURE',
      code: 'ATTENDANCE_DATE_IN_FUTURE',
      details: { date, today },
    });
  }
  if (spans && spans.length && !spans.some((y) => date >= y.startDate.slice(0, 10) && date <= y.endDate.slice(0, 10))) {
    throw new BadRequestException({
      message: `Attendance cannot be recorded on ${date}: it is outside every academic year of the school.`,
      errorCode: 'ATTENDANCE_DATE_OUTSIDE_YEAR',
      code: 'ATTENDANCE_DATE_OUTSIDE_YEAR',
      details: { date },
    });
  }
  if (row) {
    if (row.isInstructionalDay) return week ?? null;
    const reason = deriveNonInstructionalReason(row);
    const description = row.calendarEvents?.[0]?.description;
    throw refuse(date, reason, `Attendance cannot be recorded on a non-instructional day (${date}: ${description || reason}).`, description);
  }
  if (row === null && week && week.length) {
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (!week.includes(weekday)) throw refuse(date, 'weekend', `Attendance cannot be recorded on a non-instructional day (${date}: weekend).`);
  }
  return week ?? null;
}

const TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, { value: unknown; at: number }>();

async function cached<T>(key: string, read: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value as T;
  const value = await read();
  cache.set(key, { value, at: Date.now() });
  return value;
}

export function clearAttendanceDateCache(): void {
  cache.clear();
}

interface IdentityReads {
  getTenantTimezone(context: any): Promise<string | null>;
  getCalendarDate(schoolId: string, date: string, context: any): Promise<CalendarDateResponse | null>;
  getSchoolConfiguration(schoolId: string, context: any): Promise<{ schoolDays?: number[] } | null>;
  getAcademicYears(schoolId: string, context: any): Promise<Array<{ startDate: string; endDate: string }>>;
}

/** The identity reads behind `assertAttendanceDate`, cached for five minutes per tenant and school. */
export function identityAttendanceDateReads(
  identity: IdentityReads,
  schoolId: string,
  date: string,
  context: { tenantId: string; userId: string; jwtToken: string },
  onReadFailure: (what: string, err: unknown) => void,
): AttendanceDateReads {
  const ctx = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken };
  const key = `${context.tenantId}:${schoolId}`;
  return {
    timeZone: () => cached(`tz:${context.tenantId}`, () => identity.getTenantTimezone(ctx)),
    calendarDate: () => cached(`day:${key}:${date}`, () => identity.getCalendarDate(schoolId, date, ctx)).catch((err) => {
      onReadFailure('calendar date', err);
      return undefined;
    }),
    schoolWeek: () => cached(`week:${key}`, async () => {
      const days = (await identity.getSchoolConfiguration(schoolId, ctx))?.schoolDays ?? [];
      const valid = days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
      return valid.length ? valid : null;
    }).catch((err) => {
      onReadFailure('school week', err);
      return undefined;
    }),
    yearSpans: () => cached(`years:${key}`, () => identity.getAcademicYears(schoolId, ctx)).catch((err) => {
      onReadFailure('academic years', err);
      return undefined;
    }),
  };
}
