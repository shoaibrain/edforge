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
  /** #1628 R4B-1: only the classrooms the caller teaches on `date`. */
  teacher: z.literal('me').optional(),
  /** #1628 R4B-2: comma list of optional blocks; `classwork` adds each classroom's classwork health, `expected` whether it owes attendance. */
  include: z.string().optional(),
});
export type SectionsSummaryQueryDto = z.infer<typeof sectionsSummaryQuerySchema>;

/**
 * `not_started`: nobody recorded; `in_progress`: some of the roster;
 * `complete`: every student on the roster; `empty`: no students.
 */
export const sectionDayAttendanceStateSchema = z.enum(['not_started', 'in_progress', 'complete', 'empty']);

/** #1628 R4B-1: the caller's place on a classroom on a date. */
export const teachingRoleSchema = z.enum(['primary', 'co', 'staff']);
export type TeachingRole = z.infer<typeof teachingRoleSchema>;

/**
 * #1628 R4B-2: one classroom's classwork. Every figure is null when it could
 * not be computed (a failed read, or no term for `hasAnyThisTerm`), never 0.
 */
export const sectionClassworkSummarySchema = z.object({
  /** Items by status (draft, scheduled, published). */
  byStatus: z.record(z.number().int().min(0)).nullable(),
  /** Items by type (assignment, quiz, material, question). */
  byType: z.record(z.number().int().min(0)).nullable(),
  /** Scheduled or published items due from `date` through the next 6 days. */
  dueNext7Days: z.number().int().min(0).nullable(),
  topicsCount: z.number().int().min(0).nullable(),
  /** The latest publish time; null when nothing is published. */
  lastPublishedAt: z.string().nullable(),
  /** Whether any item falls in the classroom's term (due date, else publish or create date); null when no term resolves. */
  hasAnyThisTerm: z.boolean().nullable(),
});
export type SectionClassworkSummaryDto = z.infer<typeof sectionClassworkSummarySchema>;

export const sectionSummaryItemSchema = z.object({
  sectionId: z.string(),
  sectionName: z.string().optional(),
  sectionNumber: z.string().optional(),
  /** #1758 */
  gradeLevel: z.string().optional(),
  courseId: z.string().optional(),
  courseName: z.string().optional(),
  courseCode: z.string().optional(),
  primaryTeacherId: z.string().optional(),
  primaryTeacherName: z.string().optional(),
  /** The classroom's own setting, as on the classroom record; not whether it owes attendance on `date`. Absent when never set. */
  keepsDailyRegister: z.boolean().optional(),
  /** With `include=expected`: owes attendance on `date`, by the attendance overview's rule. Absent when it cannot be worked out. */
  expected: z.boolean().optional(),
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
    /** Distinct assessments on the roster's grade rows (dropped marks left out). */
    assessmentCount: z.number().int().min(0).optional(),
    /** studentCount × assessmentCount. */
    totalCells: z.number().int().min(0).optional(),
    /** Cells scored, excused or marked missing; a student or mark with no entry is blank. */
    enteredCells: z.number().int().min(0).optional(),
    blankCount: z.number().int().min(0).optional(),
    /** Students with two or more scored assessments, every one of them 0. */
    zeroOnEverythingCount: z.number().int().min(0).optional(),
    /** Every mark entered and not every student finalized. */
    ready: z.boolean().optional(),
  }).nullable(),
  /** With `teacher=me`: the caller's place on the classroom. */
  teachingRole: teachingRoleSchema.optional(),
  /** With `include=classwork`; null when the school's classwork could not be read. */
  classwork: sectionClassworkSummarySchema.nullable().optional(),
});
export type SectionSummaryItemDto = z.infer<typeof sectionSummaryItemSchema>;

export const sectionsSummaryResponseSchema = z.object({
  schoolId: z.string(),
  date: isoDay,
  termId: z.string().nullable(),
  /** Whether `date` is a school day on the school calendar; null when the calendar could not be read. */
  isSchoolDay: z.boolean().nullable().optional(),
  items: z.array(sectionSummaryItemSchema),
});
export type SectionsSummaryResponseDto = z.infer<typeof sectionsSummaryResponseSchema>;
