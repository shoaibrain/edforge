/**
 * NET-1 (#752) — `GET /academics/sections/summary`: every open classroom of a
 * school with its student count, the day's attendance and the term's
 * gradebook in one request, instead of three reads per classroom.
 */
import { z } from 'zod';

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

export const sectionsSummaryQuerySchema = z.object({
  schoolId: z.string().min(1),
  /** The gradebook term; without it `gradebook` is null. */
  termId: z.string().min(1).optional(),
  /** The attendance day; the tenant's today when absent. */
  date: isoDay.optional(),
  /** Only the classrooms of this year. */
  academicYearId: z.string().min(1).optional(),
});
export type SectionsSummaryQueryDto = z.infer<typeof sectionsSummaryQuerySchema>;

/**
 * `not_started`: nobody recorded; `in_progress`: some of the roster;
 * `complete`: every student on the roster; `empty`: no students.
 */
export const sectionDayAttendanceStateSchema = z.enum(['not_started', 'in_progress', 'complete', 'empty']);

export const sectionSummaryItemSchema = z.object({
  sectionId: z.string(),
  /** Students on the roster (active section enrollments). */
  studentCount: z.number().int().min(0),
  attendance: z.object({
    /** Roster students with a record for the day. */
    recordedCount: z.number().int().min(0),
    /** Those records by status (present, absent, late, …). */
    byStatus: z.record(z.number().int().min(0)),
    state: sectionDayAttendanceStateSchema,
  }),
  gradebook: z.object({
    /** Roster students with a grade row in the term. */
    gradedStudentCount: z.number().int().min(0),
    finalizedCount: z.number().int().min(0),
    passingCount: z.number().int().min(0),
    /** Mean numeric grade (0–100) over graded students; null when none. */
    averagePercentage: z.number().nullable(),
  }).nullable(),
});
export type SectionSummaryItemDto = z.infer<typeof sectionSummaryItemSchema>;

export const sectionsSummaryResponseSchema = z.object({
  schoolId: z.string(),
  date: isoDay,
  termId: z.string().nullable(),
  items: z.array(sectionSummaryItemSchema),
});
export type SectionsSummaryResponseDto = z.infer<typeof sectionsSummaryResponseSchema>;
