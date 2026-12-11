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
    academicYearId: z.string().uuid().optional(),
    scope: z.literal('school').optional(),
    /** `scope=school` only: periods per page (default 200). */
    limit: z.coerce.number().int().min(1).max(TIMETABLE_PAGE_MAX).optional(),
    cursor: z.string().min(1).optional(),
  })
  .refine(
    (q) => [q.teacher, q.staffId, q.studentId, q.sectionId, q.scope].filter((v) => v !== undefined).length === 1,
    { message: 'Give exactly one of teacher=me, staffId, studentId, sectionId or scope=school', path: ['teacher'] },
  )
  .refine((q) => q.scope === 'school' || (q.limit === undefined && q.cursor === undefined), {
    message: 'limit and cursor apply to scope=school only',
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
