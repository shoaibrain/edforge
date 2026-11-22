/**
 * Monthly attendance report (ACAD-7.B06, #1250): the month is the school's
 * calendar month (`calendarMonth`, BS for a Bikram Sambat school) and the
 * route names no reporting body. Rows keep the IEMIS export's counts.
 */
import { z } from 'zod';
import { calendarMonthSchema, schoolCalendarSystemSchema } from './school-calendar.schema';

export const monthlyAttendanceReportRowSchema = z.object({
  studentId: z.string(),
  studentName: z.string().optional(),
  /** The school's own grade code. */
  gradeLevel: z.string().optional(),
  presentDays: z.number().int().min(0),
  absentDays: z.number().int().min(0),
  excusedDays: z.number().int().min(0),
  /** Recorded school days (present + absent + excused). */
  totalSchoolDays: z.number().int().min(0),
  /**
   * ACAD-7.B02 (#1250.2): instructional days of the month, through
   * `throughDate`, while the student belonged to the school (from the entry
   * date, to the exit date). The denominator, not the recorded days.
   */
  schoolDays: z.number().int().min(0),
  /** ACAD-7.B03 (#1250.3): the student's reporting (EMIS) ID; '' when the school has not recorded it. */
  reportingId: z.string(),
  /**
   * The reporting body's grade beside the school's own `gradeLevel` (the
   * canonical projection, applied here at the reporting boundary). Present
   * only when the school's archetype reports to a body; '' when the school's
   * grade does not map.
   */
  reportingGradeLevel: z.string().optional(),
});
export type MonthlyAttendanceReportRowDto = z.infer<typeof monthlyAttendanceReportRowSchema>;

export const monthlyAttendanceReportResponseSchema = z.object({
  schoolId: z.string(),
  academicYearId: z.string(),
  calendarSystem: schoolCalendarSystemSchema,
  calendarMonth: calendarMonthSchema,
  /** The month's Gregorian bounds, inclusive. */
  startDate: z.string(),
  endDate: z.string(),
  generatedAt: z.string(),
  /** The last day counted: the month's end, or today for the current month. */
  throughDate: z.string(),
  /** Instructional days of the month through `throughDate`. */
  schoolDays: z.number().int().min(0),
  /** Instructional days on which some classroom due to register has no record. */
  missingClassroomDays: z.array(z.object({ date: z.string(), sectionIds: z.array(z.string()) })),
  /** Students whose association in the month is marked as a test record, left out of the rows (ACAD-5.B07). */
  excludedTestRecords: z.number().int().min(0),
  /** Rows whose `reportingId` is blank. */
  reportingIdMissingCount: z.number().int().min(0),
  /** Rows whose school grade has no reporting-body grade (only with `reportingGradeLevel`). */
  reportingGradeUnmappedCount: z.number().int().min(0),
  rowCount: z.number().int().min(0),
  rows: z.array(monthlyAttendanceReportRowSchema),
  /** ACAD-7.B04 (#1250.4): with `format=auto`, the return in the template of the school's archetype. */
  file: z.object({
    templateId: z.string(),
    fileName: z.string(),
    contentType: z.literal('text/csv'),
    content: z.string(),
  }).optional(),
});

/** ACAD-7.B05 (#1250.5): one download of a month's return. */
export const monthlyReportDownloadSchema = z.object({
  downloadId: z.string(),
  calendarMonth: calendarMonthSchema,
  templateId: z.string(),
  downloadedAt: z.string(),
  downloadedBy: z.string(),
  downloadedByName: z.string().optional(),
});
export type MonthlyReportDownloadDto = z.infer<typeof monthlyReportDownloadSchema>;

export const monthlyReportDownloadsResponseSchema = z.object({
  schoolId: z.string(),
  academicYearId: z.string(),
  /** Every download of the year, newest first. */
  items: z.array(monthlyReportDownloadSchema),
  /** The latest download of each month, for the month picker ("Downloaded 3 Ashwin"). */
  latestByMonth: z.record(calendarMonthSchema, monthlyReportDownloadSchema),
});
export type MonthlyReportDownloadsResponseDto = z.infer<typeof monthlyReportDownloadsResponseSchema>;

/** `json` (the default) or `auto`: the platform picks the template; the caller never names a reporting body. */
export const MONTHLY_REPORT_FORMATS = ['json', 'auto'] as const;
export const monthlyReportFormatSchema = z.enum(MONTHLY_REPORT_FORMATS);
export type MonthlyAttendanceReportResponseDto = z.infer<typeof monthlyAttendanceReportResponseSchema>;
