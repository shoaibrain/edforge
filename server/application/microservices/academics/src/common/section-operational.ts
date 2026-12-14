/**
 * #1664 (ATT-S2.01) — the base rule for which sections attendance surfaces
 * count: the classroom has a course (legacy homeroom rows do not) and is
 * active (a legacy string `'true'` counts as true). The DynamoDB filters on
 * these reads keep only the entity type and the academic year; `isActive` is
 * checked here so a string flag is not dropped by an `isActive = true` filter.
 *
 * - Operational surfaces (sections summary, overview, backlog) also need the
 *   classroom open: a closed one takes no new marks.
 * - A report over past days (monthly missing registers) keeps a closed
 *   classroom up to and including its last day (`endDate`).
 */
import type { AttendancePolicy } from '@aibrains/shared-types';
import type { CourseSection } from './entities/course.entity';
import { meetsOn } from './school-calendar';
import { attendanceDue } from '../attendance/attendance-due';

type SectionState = Pick<CourseSection, 'courseId' | 'status' | 'endDate'> & { isActive?: boolean | string };

export function isLive(flag: unknown): boolean {
  return flag === true || flag === 'true';
}

function base(section: SectionState): boolean {
  return !!section.courseId && isLive(section.isActive);
}

export function sectionOperational(section: SectionState): boolean {
  return base(section) && section.status !== 'closed';
}

export function sectionOpenOn(section: SectionState, date: string): boolean {
  if (!base(section)) return false;
  return section.status !== 'closed' || (!!section.endDate && date <= section.endDate);
}

/**
 * #1664 / #1667 — whether a classroom may take a new roll-call mark on
 * `date`: it exists and is not deleted (a legacy string `'false'` counts),
 * it is not closed, and its timetable in effect on that date (the meeting
 * history for a past date) meets on that weekday. A classroom with no
 * timetable meets every school day. The instructional-day and year checks are
 * the date's (`assertAttendanceDate`, `resolveAttendanceYear`).
 */
export type AttendanceWriteBlock = 'SECTION_NOT_FOUND' | 'SECTION_DELETED' | 'SECTION_CLOSED' | 'ATTENDANCE_SECTION_NOT_MEETING';

export function attendanceWriteBlock(
  section: (Parameters<typeof meetsOn>[0] & { status?: string; isActive?: boolean | string }) | null | undefined,
  date: string,
  schoolWeek: readonly number[] | null,
): AttendanceWriteBlock | undefined {
  if (!section) return 'SECTION_NOT_FOUND';
  if (section.isActive === false || section.isActive === 'false') return 'SECTION_DELETED';
  if (section.status === 'closed') return 'SECTION_CLOSED';
  if (schoolWeek && meetsOn(section, date, schoolWeek, true) === false) return 'ATTENDANCE_SECTION_NOT_MEETING';
  return undefined;
}

/**
 * #1664 — the one due-on-date selector for the backlog and any surface that
 * lists the classrooms owing a roll call on a past school day: operational
 * (course, active, open), existing by then, in the caller's teacher scope on
 * that date, and due by the register/attendance-mode rule for the classrooms
 * that meet that day.
 */
export function sectionsDueOn<S extends SectionState & Parameters<typeof meetsOn>[0] & { createdAt?: string; keepsDailyRegister?: boolean }>(
  sections: readonly S[],
  date: string,
  opts: {
    schoolWeek: readonly number[];
    registerFlagOn: boolean;
    mode: AttendancePolicy | undefined;
    teaches?: (section: S, date: string) => boolean;
  },
): S[] {
  const candidates = sections.filter((s) => sectionOperational(s) && (!s.createdAt || s.createdAt.slice(0, 10) <= date) && (!opts.teaches || opts.teaches(s, date)));
  const flags = candidates.map((s) => ({ keepsDailyRegister: s.keepsDailyRegister, meetsToday: meetsOn(s, date, opts.schoolWeek, true) }));
  const due = attendanceDue(flags, { isInstructionalDay: true }, opts.registerFlagOn, opts.mode) ?? flags.map((f) => f.meetsToday !== false);
  return candidates.filter((_, i) => due[i]);
}
