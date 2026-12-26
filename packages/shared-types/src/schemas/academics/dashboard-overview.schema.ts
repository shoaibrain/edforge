/**
 * #2404 — `GET /academics/dashboard/overview?include=families`: households
 * with a child enrolled on the day. Absent without the include or when a
 * read fails.
 */
import { z } from 'zod';
import { dailyAttendanceSummarySchema } from './attendance.schema';

export const dashboardOverviewFamilyCountSchema = z.object({
  familyCount: z.number().int().nonnegative().optional(),
});
export type DashboardOverviewFamilyCount = z.infer<typeof dashboardOverviewFamilyCountSchema>;

/** The first-day setup steps, in the order a new school does them. */
export const SETUP_STEPS = ['schoolProfile', 'gradeLevels', 'academicYear', 'sections', 'staff', 'students', 'fees', 'attendance'] as const;
export type SetupStepKey = (typeof SETUP_STEPS)[number];

export const dashboardEnrollmentSummarySchema = z.object({
  totalEnrolled: z.number().int().nonnegative(),
  byGradeLevel: z.record(z.number()),
  byStatus: z.record(z.number()),
  recentEnrollments: z.number().int().nonnegative(),
  recentWithdrawals: z.number().int().nonnegative(),
});
export type DashboardEnrollmentSummary = z.infer<typeof dashboardEnrollmentSummarySchema>;

export const dashboardAttendanceSummarySchema = z.object({
  date: z.string(),
  totalStudents: z.number(),
  totalRecorded: z.number(),
  present: z.number(),
  absent: z.number(),
  late: z.number(),
  excused: z.number(),
  halfDay: z.number(),
  remote: z.number(),
  /** Attended ÷ students marked; null when nobody is marked. */
  attendanceRate: z.number().nullable(),
  /** Students marked ÷ enrolled; absent when enrolment could not be read. */
  coveragePct: z.number().optional(),
  unknownStatusRecords: z.number().optional(),
});
export type DashboardAttendanceSummary = z.infer<typeof dashboardAttendanceSummarySchema>;

export const dashboardSetupStepSchema = z.object({
  key: z.enum(SETUP_STEPS),
  /** null when the check could not be made (a read failed or stopped early). */
  done: z.boolean().nullable(),
});
export type DashboardSetupStep = z.infer<typeof dashboardSetupStepSchema>;

export const dashboardSetupSchema = z.object({
  steps: z.array(dashboardSetupStepSchema),
  doneCount: z.number().int().nonnegative(),
  /** Every step is done; false while any step is not done or unknown. */
  complete: z.boolean(),
});
export type DashboardSetup = z.infer<typeof dashboardSetupSchema>;

export const dashboardMarksLeftRowSchema = z.object({
  examId: z.string(),
  examName: z.string(),
  examStatus: z.string(),
  examCourseId: z.string(),
  sectionId: z.string(),
  sectionName: z.string().optional(),
  courseId: z.string(),
  courseName: z.string().optional(),
  gradeLevel: z.string().optional(),
  primaryTeacherId: z.string().optional(),
  primaryTeacherName: z.string().optional(),
  expected: z.number().int().nonnegative(),
  entered: z.number().int().nonnegative(),
  marksLeft: z.number().int().nonnegative(),
});
export type DashboardMarksLeftRow = z.infer<typeof dashboardMarksLeftRowSchema>;

export const dashboardMarksLeftSchema = z.object({
  /** The open exams counted: scheduled, in progress or closed, of the overview's year. */
  examIds: z.array(z.string()),
  total: z.number().int().nonnegative(),
  /** One row per classroom and open exam that has a paper for the classroom's course; most marks left first. */
  sections: z.array(dashboardMarksLeftRowSchema),
});
export type DashboardMarksLeft = z.infer<typeof dashboardMarksLeftSchema>;

/** `GET /academics/dashboard/overview`. The optional parts come only with the matching `include=` value. */
export const dashboardOverviewSchema = dashboardOverviewFamilyCountSchema.extend({
  schoolId: z.string(),
  academicYearId: z.string(),
  date: z.string(),
  enrollment: dashboardEnrollmentSummarySchema,
  activeSectionsCount: z.number().int().nonnegative(),
  attendance: dashboardAttendanceSummarySchema.nullable(),
  /** include=trend: the daily attendance trend for the 30 days to `date`. */
  attendanceTrend: z.array(dailyAttendanceSummarySchema).optional(),
  /** include=alerts: at-risk total for the 90 days to `date`; left out when that read is partial or fails. */
  alertCount: z.number().int().nonnegative().optional(),
  /** include=setup: school-wide callers only. */
  setup: dashboardSetupSchema.optional(),
  /** include=marksLeft: needs the school's switch and exams:view; left out when a read fails. */
  marksLeft: dashboardMarksLeftSchema.optional(),
  /** Whether this response was served from cache. */
  _cached: z.boolean(),
});
export type DashboardOverviewDto = z.infer<typeof dashboardOverviewSchema>;
