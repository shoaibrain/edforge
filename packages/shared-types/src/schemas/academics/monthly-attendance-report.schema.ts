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
  /** #1675: half days among `presentDays`. */
  halfDays: z.number().int().min(0).optional(),
  /** #1675: policy-weighted attended days to one decimal (half day 0.5). */
  attendedDays: z.number().min(0).optional(),
  /** #1675: whole attended days, half up, as IEMIS takes them. */
  iemisAttendanceDays: z.number().int().min(0).optional(),
  /** #1655: attendedDays ÷ schoolDays, percent to one decimal; null with no school days. */
  expectedRate: z.number().min(0).max(100).nullable().optional(),
  /** #1655: attendedDays ÷ totalSchoolDays; null with no recorded day. */
  markedRate: z.number().min(0).max(100).nullable().optional(),
  /** #1655: totalSchoolDays ÷ schoolDays; null with no school days. */
  coveragePct: z.number().min(0).max(100).nullable().optional(),
});
export type MonthlyAttendanceReportRowDto = z.infer<typeof monthlyAttendanceReportRowSchema>;

export const attendanceMetricsTotalsSchema = z.object({
  schoolDays: z.number().int().min(0),
  totalSchoolDays: z.number().int().min(0),
  attendedDays: z.number().min(0),
  iemisAttendanceDays: z.number().int().min(0),
  expectedRate: z.number().min(0).max(100).nullable(),
  markedRate: z.number().min(0).max(100).nullable(),
  coveragePct: z.number().min(0).max(100).nullable(),
});
export type AttendanceMetricsTotalsDto = z.infer<typeof attendanceMetricsTotalsSchema>;

export const MONTHLY_ATTENDANCE_ANOMALY_KINDS = ['orphan', 'out_of_span', 'off_calendar', 'pending', 'undated_exit'] as const;

/**
 * #1670: `orphan` — a record for a student with no valid membership in the
 * year; `out_of_span` — a record before entry or after exit; `off_calendar` —
 * a record on a day that is not a school day; `pending` — records of a
 * student whose only association is pending or provisional; `undated_exit` —
 * records of a student whose only association ended with no exit date. None
 * of these count; history is never deleted. `pendingStudents` and
 * `undatedExitStudents` count students, the others count records.
 */
export const monthlyAttendanceAnomaliesSchema = z.object({
  orphanRecords: z.number().int().min(0),
  outOfSpanRecords: z.number().int().min(0),
  offCalendarRecords: z.number().int().min(0),
  pendingStudents: z.number().int().min(0),
  undatedExitStudents: z.number().int().min(0),
  items: z.array(z.object({
    studentId: z.string(),
    kind: z.enum(MONTHLY_ATTENDANCE_ANOMALY_KINDS),
    dates: z.array(z.string()),
  })),
});
export type MonthlyAttendanceAnomaliesDto = z.infer<typeof monthlyAttendanceAnomaliesSchema>;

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
  /** #1675: the rows summed (rates from the sums, never a mean of row rates). */
  totals: attendanceMetricsTotalsSchema.optional(),
  /** #1670: records and students that cannot enter the official counts. */
  anomalies: monthlyAttendanceAnomaliesSchema.optional(),
  /** #1655: false while any anomaly is unresolved; an incomplete return must not be filed as final. */
  complete: z.boolean().optional(),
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
