import { BadRequestException } from '@nestjs/common';

export interface YearSpan {
  yearId: string;
  startDate: string;
  endDate: string;
}

export type YearLookup = (yearId: string) => Promise<YearSpan | null>;

/*
 * #1668 — a roll-call row belongs to its section's academic year, never to
 * the optional client value or to today's year, so a backdated correction
 * keeps its original year after the school rolls over. A client year that
 * disagrees with the section, or a date outside that year, is refused before
 * any write. An identity outage skips only the span check (the same
 * fail-open as the instructional-day read, pending #1654).
 */
export async function resolveAttendanceYear(
  section: { academicYearId?: string } | null | undefined,
  clientYearId: string | undefined,
  date: string,
  lookup: YearLookup,
): Promise<string | undefined> {
  const sectionYear = section?.academicYearId || undefined;
  if (clientYearId && sectionYear && clientYearId !== sectionYear) {
    throw new BadRequestException({
      code: 'ATTENDANCE_YEAR_MISMATCH',
      message: "The academic year sent does not match the classroom's academic year.",
      meta: { academicYearId: sectionYear },
    });
  }
  const yearId = sectionYear ?? clientYearId;
  if (!yearId) return undefined;

  let year: YearSpan | null;
  try {
    year = await lookup(yearId);
  } catch {
    return yearId;
  }
  if (!year) {
    throw new BadRequestException({
      code: 'ATTENDANCE_YEAR_NOT_FOUND',
      message: "The classroom's academic year was not found for this school.",
      meta: { academicYearId: yearId },
    });
  }
  if (date < year.startDate || date > year.endDate) {
    throw new BadRequestException({
      code: 'ATTENDANCE_DATE_OUTSIDE_YEAR',
      message: `Attendance for ${date} falls outside the classroom's academic year (${year.startDate} to ${year.endDate}).`,
      meta: { academicYearId: yearId, startDate: year.startDate, endDate: year.endDate },
    });
  }
  return yearId;
}
