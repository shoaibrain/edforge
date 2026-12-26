/**
 * R4B-11 (#1627 item 12) — the day's ordered timetable for a teacher, a staff
 * member, a student or one classroom, with the date's bell times, cover from
 * approved leave and whether attendance was taken:
 * `GET /academics/sections?schoolId=&view=timetable&date=&(teacher=me|staffId=|studentId=|sectionId=)`.
 * `scope=school` instead of a subject is every classroom's day for a school-wide
 * role, with each teacher's period count, paged by `limit` and `cursor`.
 *
 * Unknown values are `null`, never invented: times when the date's bell could
 * not be resolved, `attendanceTaken` when the markers could not be read, and
 * `cover` for every period when the leave read failed (`coverUnavailable`).
 */
import { z } from 'zod';
import { dateSchema, timeSchema } from '../common';

export const TIMETABLE_PAGE_DEFAULT = 200;
export const TIMETABLE_PAGE_MAX = 500;

export const sectionTimetableQuerySchema = z
  .object({
    schoolId: z.string().uuid(),
    view: z.literal('timetable'),
    /** Default: today in the tenant's timezone. */
    date: dateSchema.optional(),
    teacher: z.literal('me').optional(),
    staffId: z.string().uuid().optional(),
    studentId: z.string().uuid().optional(),
    sectionId: z.string().uuid().optional(),
    /** The whole day of the class this classroom belongs to (same grade, section letter and year), for its teachers and leaders. Behind `acadClassDay`. */
    classOf: z.string().uuid().optional(),
    academicYearId: z.string().uuid().optional(),
    scope: z.literal('school').optional(),
    /** `scope=school` only: periods per page (default 200). */
    limit: z.coerce.number().int().min(1).max(TIMETABLE_PAGE_MAX).optional(),
    cursor: z.string().min(1).optional(),
    /** #1893 — `scope=school` only: just the periods that need cover. */
    cover: z.literal('needed').optional(),
  })
  .refine(
    (q) => [q.teacher, q.staffId, q.studentId, q.sectionId, q.classOf, q.scope].filter((v) => v !== undefined).length === 1,
    { message: 'Give exactly one of teacher=me, staffId, studentId, sectionId, classOf or scope=school', path: ['teacher'] },
  )
  .refine((q) => q.scope === 'school' || (q.limit === undefined && q.cursor === undefined && q.cover === undefined), {
    message: 'limit, cursor and cover apply to scope=school only',
    path: ['limit'],
  });
export type SectionTimetableQueryDto = z.infer<typeof sectionTimetableQuerySchema>;

export const timetableBellSchema = z.object({
  bellScheduleId: z.string().nullable(),
  name: z.string().nullable(),
  dayType: z.string().nullable(),
  /** Which rule chose the bell: the date's own bell, the default effective bell, or the class periods' own times. */
  source: z.enum(['calendar_date', 'effective_default', 'class_periods']),
});
export type TimetableBellDto = z.infer<typeof timetableBellSchema>;

export const timetableStaffSchema = z.object({
  staffId: z.string(),
  name: z.string().optional(),
  role: z.enum(['primary', 'co', 'staff']),
});

export const timetableCoverSchema = z.object({
  substituteStaffId: z.string(),
  substituteName: z.string().optional(),
  leaveId: z.string().optional(),
  /** The member of the classroom's staff on leave. */
  absentStaffId: z.string().optional(),
});
export type TimetableCoverDto = z.infer<typeof timetableCoverSchema>;

/**
 * #1893 — a period with no teacher: every teacher of the classroom on the date
 * (teacher of record and co-teachers) is on approved leave and no leave names
 * a substitute.
 */
export const timetableCoverNeededSchema = z.object({
  /** The teacher of record on leave, else the first co-teacher. */
  absentStaffId: z.string(),
  absentName: z.string().optional(),
  leaveId: z.string().optional(),
});
export type TimetableCoverNeededDto = z.infer<typeof timetableCoverNeededSchema>;

export const timetablePeriodSchema = z.object({
  /** Position in the day, from 1: by start time, else by the bell's order. */
  order: z.number().int().min(1),
  classPeriodId: z.string(),
  periodName: z.string().nullable(),
  startTime: timeSchema.nullable(),
  endTime: timeSchema.nullable(),
  sectionId: z.string(),
  sectionName: z.string(),
  courseName: z.string().nullable(),
  room: z.string().nullable(),
  /** The classroom's staff on the date (dated staff history applied). */
  staff: z.array(timetableStaffSchema),
  /** A substitute from approved leave of a teacher of this classroom on the date. */
  cover: timetableCoverSchema.nullable(),
  /** #1893 — set when the period has no teacher; null otherwise, and null when the leave read failed. Absent from older services. */
  coverNeeded: timetableCoverNeededSchema.nullable().optional(),
  attendanceTaken: z.boolean().nullable(),
});
export type TimetablePeriodDto = z.infer<typeof timetablePeriodSchema>;

export const teacherLoadSchema = z.object({
  staffId: z.string(),
  name: z.string().optional(),
  /** Periods taught as primary or co-teacher, less those covered by a substitute. */
  periods: z.number().int().min(0),
  /** Periods covered as a substitute. */
  covering: z.number().int().min(0),
});
export type TeacherLoadDto = z.infer<typeof teacherLoadSchema>;

export const sectionTimetableResponseSchema = z.object({
  date: dateSchema,
  schoolId: z.string(),
  /** null when the date's classification could not be read. */
  isSchoolDay: z.boolean().nullable(),
  bell: timetableBellSchema.nullable(),
  periods: z.array(timetablePeriodSchema),
  /** The leave read failed: `cover` is null on every period whether or not anyone is covered. */
  coverUnavailable: z.literal(true).optional(),
  /** `scope=school`: each teacher's periods that day over every page, most first. */
  teacherLoad: z.array(teacherLoadSchema).optional(),
  /**
   * `scope=school`: the next page, absent on the last. The cursor is an offset
   * into the day's ordered periods: if a classroom or meeting changes between
   * pages, a page can skip or repeat a period. Re-read from the first page
   * when that matters.
   */
  nextCursor: z.string().optional(),
});
export type SectionTimetableResponseDto = z.infer<typeof sectionTimetableResponseSchema>;

/** Most days one page of the ranged timetable covers, and the widest range (a term). */
export const TIMETABLE_RANGE_PAGE_DAYS_MAX = 14;
export const TIMETABLE_RANGE_MAX_DAYS = 92;

/**
 * `GET /academics/sections?view=timetable&from=&to=&scope=me|classes|school`
 * (#1651). `me` and `classes` follow the caller: staff get the classes they
 * teach or cover; a parent or student gets the classes of their linked
 * children (portal-safe: no cover, no attendance marker). `school` needs a
 * school-wide role. Paged by days: `limit` days per page (default 7).
 */
export const sectionTimetableRangeQuerySchema = z.object({
  schoolId: z.string().uuid(),
  view: z.literal('timetable'),
  from: dateSchema,
  to: dateSchema,
  scope: z.enum(['me', 'classes', 'school']).optional(),
  /** #2696 — one staff member's days, in place of `scope` (`acadLeaveSheetReads`). */
  staffId: z.string().uuid().optional(),
  academicYearId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(TIMETABLE_RANGE_PAGE_DAYS_MAX).optional(),
  cursor: z.string().min(1).optional(),
}).refine((q) => (q.scope === undefined) !== (q.staffId === undefined), { message: 'Give exactly one of scope or staffId', path: ['scope'] })
  .refine((q) => q.from <= q.to, { message: 'from must be on or before to', path: ['from'] })
  .refine((q) => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 < TIMETABLE_RANGE_MAX_DAYS, {
    message: `The range spans at most ${TIMETABLE_RANGE_MAX_DAYS} days`, path: ['to'],
  });
export type SectionTimetableRangeQueryDto = z.infer<typeof sectionTimetableRangeQuerySchema>;

export const timetableOccurrenceSchema = timetablePeriodSchema.extend({
  date: dateSchema,
  /** Portal reads: the linked child the class belongs to. */
  studentId: z.string().uuid().optional(),
});
export type TimetableOccurrenceDto = z.infer<typeof timetableOccurrenceSchema>;

export const sectionTimetableRangeResponseSchema = z.object({
  schoolId: z.string(),
  from: dateSchema,
  to: dateSchema,
  scope: z.enum(['me', 'classes', 'school', 'staff']),
  /** One row per meeting, ordered by date then start time. */
  items: z.array(timetableOccurrenceSchema),
  /** Dates in this page that are not school days (closures, weekends). */
  nonSchoolDates: z.array(dateSchema),
  /** The next page's first date; absent on the last page. Re-read from page 1 after a write. */
  nextCursor: z.string().optional(),
});
export type SectionTimetableRangeResponseDto = z.infer<typeof sectionTimetableRangeResponseSchema>;
