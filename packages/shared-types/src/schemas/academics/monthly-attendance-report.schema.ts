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
  rowCount: z.number().int().min(0),
  rows: z.array(monthlyAttendanceReportRowSchema),
});
export type MonthlyAttendanceReportResponseDto = z.infer<typeof monthlyAttendanceReportResponseSchema>;
