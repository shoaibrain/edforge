/**
 * School calendar (ACAD-7.B01, #1247.3, #1250.1; ADR-04): instructional days
 * and the school's own months for a range, resolved from the stored academic
 * year, the school's CalendarDate rows and its school week. BS months for an
 * archetype whose calendar system is Bikram Sambat, Gregorian otherwise.
 */
import { z } from 'zod';
import { gradingPeriodResponseSchema } from '../identity/academic-year.schema';
import { calendarBlockDescriptorSchema, calendarDateResponseSchema, calendarEventDescriptorSchema } from '../identity/calendar-date.schema';
import { schoolLeaveListResponseSchema } from '../identity/leave.schema';

export const SCHOOL_CALENDAR_SYSTEMS = ['bikram_sambat', 'gregorian'] as const;
export const schoolCalendarSystemSchema = z.enum(SCHOOL_CALENDAR_SYSTEMS);
export type SchoolCalendarSystem = z.infer<typeof schoolCalendarSystemSchema>;

/** A month in the school's calendar: `2083-07` is Kartik 2083 for a BS school. */
export const calendarMonthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'calendarMonth must be YYYY-MM');

export const NON_INSTRUCTIONAL_REASONS = ['holiday', 'vacation', 'weekend', 'break', 'non_instructional', 'outside_year'] as const;
export const nonInstructionalReasonSchema = z.enum(NON_INSTRUCTIONAL_REASONS);

export const schoolCalendarDaySchema = z.object({
  date: z.string(),
  /** 0 = Sunday … 6 = Saturday. */
  weekday: z.number().int().min(0).max(6),
  /** The same day in the school's calendar (YYYY-MM-DD); equals `date` for a Gregorian school. */
  calendarDate: z.string(),
  isInstructionalDay: z.boolean(),
  reason: nonInstructionalReasonSchema.optional(),
  /** `calendar`: the school's CalendarDate row decided it; `week`: no row, the school week did. */
  source: z.enum(['calendar', 'week']),
  /** The holiday, closure or event named on the day's CalendarDate row. */
  name: z.string().optional(),
});
export type SchoolCalendarDay = z.infer<typeof schoolCalendarDaySchema>;

export const schoolCalendarMonthSchema = z.object({
  calendarMonth: calendarMonthSchema,
  /** First and last Gregorian dates of the month (inclusive). */
  startDate: z.string(),
  endDate: z.string(),
  /** Instructional days of the month within the requested range (and the academic year). */
  instructionalDays: z.number().int().min(0),
});
export type SchoolCalendarMonth = z.infer<typeof schoolCalendarMonthSchema>;

export const SCHOOL_CALENDAR_INCLUDES = ['blocks', 'terms', 'exams', 'fees', 'leave', 'calendarDates', 'approvedLeave', 'gradingPeriods', 'studentDay'] as const;
export const schoolCalendarIncludeSchema = z.enum(SCHOOL_CALENDAR_INCLUDES);
export type SchoolCalendarInclude = z.infer<typeof schoolCalendarIncludeSchema>;

/** A multi-day calendar block (Dashain, a vacation, an exam window) overlapping the range. */
export const schoolCalendarBlockSchema = z.object({
  blockId: z.string(),
  blockName: z.string(),
  blockDescriptor: calendarBlockDescriptorSchema,
  startDate: z.string(),
  endDate: z.string(),
  childEventType: calendarEventDescriptorSchema.optional(),
  childDateCount: z.number().int().min(0).optional(),
});
export type SchoolCalendarBlock = z.infer<typeof schoolCalendarBlockSchema>;

/** A term (grading period) of the academic year overlapping the range, with its exam window when set. */
export const schoolCalendarTermSchema = z.object({
  termId: z.string(),
  name: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  examStartDate: z.string().optional(),
  examEndDate: z.string().optional(),
});
export type SchoolCalendarTerm = z.infer<typeof schoolCalendarTermSchema>;

/** An exam of the school whose window overlaps the range (`exams:view`). */
export const schoolCalendarExamSchema = z.object({
  examId: z.string(),
  examName: z.string(),
  examType: z.string(),
  status: z.string(),
  termId: z.string(),
  startDate: z.string(),
  endDate: z.string(),
});
export type SchoolCalendarExam = z.infer<typeof schoolCalendarExamSchema>;

/** A due date projected from a fee structure's schedule (frequency + fixed day of month), not from invoices (`billing:view`). */
export const schoolCalendarFeeDueSchema = z.object({
  date: z.string(),
  feeStructureId: z.string(),
  name: z.string(),
  feeType: z.string(),
  frequency: z.string(),
});
export type SchoolCalendarFeeDue = z.infer<typeof schoolCalendarFeeDueSchema>;

/** Approved staff leave on one day: the count for every staff role, the names for the school's leaders only. */
export const schoolCalendarLeaveDaySchema = z.object({
  date: z.string(),
  count: z.number().int().min(0),
  staff: z.array(z.object({ staffId: z.string(), staffName: z.string() })).optional(),
});
export type SchoolCalendarLeaveDay = z.infer<typeof schoolCalendarLeaveDaySchema>;

/**
 * `include=studentDay`: one child's day for their own family. `attendance` is
 * null until there is something to say: present and late show once marked, an
 * absence only when the day's attendance is final.
 */
export const schoolCalendarStudentDaySchema = z.object({
  studentId: z.string(),
  attendance: z.object({
    status: z.enum(['present', 'late', 'absent', 'excused']),
    checkInTime: z.string().optional(),
  }).nullable(),
  /** Null when the child does not ride that day or the school has no bus tracking. */
  bus: z.object({
    routeName: z.string(),
    busLabel: z.string().optional(),
    /**
     * The child's stops and their planned clock times; each pair is absent when
     * the child is not riding that way that day.
     */
    pickupStopName: z.string().optional(),
    dropStopName: z.string().optional(),
    plannedPickupTime: z.string().optional(),
    plannedDropTime: z.string().optional(),
    /** Today only: when the child got on and off, to school and back. */
    toSchool: z.object({ boardedAt: z.string().optional(), droppedAt: z.string().optional(), lateMinutes: z.number().int().optional() }).nullable(),
    fromSchool: z.object({ boardedAt: z.string().optional(), droppedAt: z.string().optional() }).nullable(),
  }).nullable(),
});
export type SchoolCalendarStudentDay = z.infer<typeof schoolCalendarStudentDaySchema>;

export const schoolCalendarResponseSchema = z.object({
  schoolId: z.string(),
  academicYearId: z.string(),
  calendarSystem: schoolCalendarSystemSchema,
  /** The school's week, 0 = Sunday … 6 = Saturday. */
  schoolWeek: z.array(z.number().int().min(0).max(6)),
  startDate: z.string(),
  endDate: z.string(),
  calendarMonth: calendarMonthSchema.optional(),
  instructionalDays: z.number().int().min(0),
  months: z.array(schoolCalendarMonthSchema),
  days: z.array(schoolCalendarDaySchema),
  /** With `include=blocks`: the blocks overlapping startDate..endDate. */
  blocks: z.array(schoolCalendarBlockSchema).optional(),
  /**
   * The layers below follow one rule: absent when not asked for or when the
   * caller may not see it, `null` when it could not be read, a list otherwise.
   */
  terms: z.array(schoolCalendarTermSchema).nullable().optional(),
  exams: z.array(schoolCalendarExamSchema).nullable().optional(),
  fees: z.array(schoolCalendarFeeDueSchema).nullable().optional(),
  leave: z.array(schoolCalendarLeaveDaySchema).nullable().optional(),
  /** With `include=calendarDates`: what `GET /schools/:id/calendar-dates` returns for partsFrom..partsTo. */
  calendarDates: z.array(calendarDateResponseSchema).nullable().optional(),
  /** With `include=approvedLeave`: what `GET /schools/:id/leave?status=approved` returns for partsFrom..partsTo. */
  approvedLeave: schoolLeaveListResponseSchema.shape.items.nullable().optional(),
  /** With `include=gradingPeriods`: the grading periods of the reply's academic year. */
  gradingPeriods: z.array(gradingPeriodResponseSchema).nullable().optional(),
  /** With `include=studentDay`, for a student or guardian; absent for staff, null when it could not be read. */
  studentDay: z.array(schoolCalendarStudentDaySchema).nullable().optional(),
  studentDayDate: z.string().optional(),
});
export type SchoolCalendarResponseDto = z.infer<typeof schoolCalendarResponseSchema>;

/** Top-level day status on the attendance overview (#1247.3). */
export const dayStatusSchema = z.object({
  isInstructionalDay: z.boolean(),
  reason: nonInstructionalReasonSchema.optional(),
});
export type DayStatusDto = z.infer<typeof dayStatusSchema>;

/** One next event of `GET /academics/attendance/school-calendar?view=upcoming`: a calendar block (holiday, vacation, event) or an exam. */
export const schoolCalendarUpcomingItemSchema = z.object({
  kind: z.enum(['holiday', 'event', 'exam']),
  title: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  /** Bikram Sambat start date (YYYY-MM-DD) when the school's calendar system is Bikram Sambat. */
  startDateBs: z.string().optional(),
  blockId: z.string().optional(),
  examId: z.string().optional(),
});
export type SchoolCalendarUpcomingItem = z.infer<typeof schoolCalendarUpcomingItemSchema>;

export const schoolCalendarUpcomingResponseSchema = z.object({
  schoolId: z.string(),
  calendarSystem: schoolCalendarSystemSchema,
  items: z.array(schoolCalendarUpcomingItemSchema),
});
export type SchoolCalendarUpcomingResponseDto = z.infer<typeof schoolCalendarUpcomingResponseSchema>;
