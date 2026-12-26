/**
 * Attendance Schemas - Academics Service
 * 
 * Zod schemas for attendance management DTOs.
 */

import { z } from 'zod';
import { attendanceMetricsTotalsSchema, monthlyAttendanceAnomaliesSchema } from './monthly-attendance-report.schema';
import { dayStatusSchema } from './school-calendar.schema';
import { attendancePolicySchema } from '../common-policies';
import { 
  isoDateSchema,
  dateSchema,
  timeSchema,
  createPaginatedResponseSchema,
} from '../common';

// ============================================
// Enums
// ============================================

export const attendanceStatusSchema = z.enum([
  'present',
  'absent',
  'tardy',
  'excused',
  'late',
  'early_departure',
  'half_day',
  'remote',
]);
export type AttendanceStatus = z.infer<typeof attendanceStatusSchema>;

export const attendanceTypeSchema = z.enum([
  'daily',
  'period',
  'event',
]);
export type AttendanceType = z.infer<typeof attendanceTypeSchema>;

export const excuseTypeSchema = z.enum([
  'medical',
  'family_emergency',
  'religious',
  'school_activity',
  'weather',
  'transportation',
  'other',
]);
export type ExcuseType = z.infer<typeof excuseTypeSchema>;

// ============================================
// Create Attendance Schema
// ============================================

export const createAttendanceSchema = z.object({
  // Required Fields
  studentId: z.string().uuid(),
  date: dateSchema,
  status: attendanceStatusSchema,
  
  // Time Tracking
  checkInTime: timeSchema.optional(),
  checkOutTime: timeSchema.optional(),
  minutesLate: z.number().int().min(0).max(480).optional(),
  minutesEarly: z.number().int().min(0).max(480).optional(),
  
  // Period/Class Info
  classroomId: z.string().uuid().optional(),
  periodId: z.string().uuid().optional(),
  periodNumber: z.number().int().positive().max(20).optional(),
  
  // Type
  attendanceType: attendanceTypeSchema.default('daily'),
  
  // Excuses
  excuseType: excuseTypeSchema.optional(),
  excuseReason: z.string().max(500).optional(),
  excuseDocumentUrl: z.string().url().optional(),
  
  // Communication
  notes: z.string().max(500).optional(),
  parentNotified: z.boolean().default(false),
  parentNotifiedAt: isoDateSchema.optional(),
  
  // Location
  locationVerified: z.boolean().default(false),
  
  // School Info
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid().optional(),
});

export type CreateAttendanceDto = z.infer<typeof createAttendanceSchema>;

// ============================================
// Update Attendance Schema
// ============================================

export const updateAttendanceSchema = createAttendanceSchema.partial().omit({
  studentId: true,
  date: true,
  schoolId: true,
}).extend({
  expectedVersion: z.number().int().positive().optional(),
});

export type UpdateAttendanceDto = z.infer<typeof updateAttendanceSchema>;

/**
 * #1660: PATCH /academics/attendance/:date/:studentId — the school-level
 * decision on a day recorded directly (before section roll call) that section
 * roll call now disagrees with (`legacyConflict: 'DIRECT_WITH_SECTIONS'`).
 * `keep_direct` keeps the recorded day; `use_sections` replaces it with the
 * section projection and keeps the direct value on the row.
 */
export const resolveSchoolDaySchema = z.object({
  schoolId: z.string().uuid(),
  resolution: z.enum(['keep_direct', 'use_sections']),
  /** The school-day row's version as loaded. */
  expectedVersion: z.number().int().min(0),
  reason: z.string().trim().min(1).max(500).optional(),
}).strict();
export type ResolveSchoolDayDto = z.infer<typeof resolveSchoolDaySchema>;

// ============================================
// Attendance Response Schema
// ============================================

export const attendanceResponseSchema = z.object({
  attendanceId: z.string().uuid(),
  studentId: z.string().uuid(),
  studentName: z.string().optional(),
  studentNumber: z.string().optional(),
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid().optional(),
  
  // Core
  date: dateSchema,
  dayOfWeek: z.number().int().min(0).max(6).optional(), // 0=Sunday, 6=Saturday
  status: attendanceStatusSchema,
  attendanceType: attendanceTypeSchema,
  
  // Time
  checkInTime: z.string().optional(),
  checkOutTime: z.string().optional(),
  minutesLate: z.number().int().optional(),
  minutesEarly: z.number().int().optional(),
  
  // Period/Class
  classroomId: z.string().uuid().optional(),
  classroomName: z.string().optional(),
  periodId: z.string().uuid().optional(),
  periodNumber: z.number().int().optional(),

  // Section/Course context (denormalized at write time)
  sectionId: z.string().uuid().optional(),
  courseName: z.string().optional(),
  
  // Excuses
  excuseType: excuseTypeSchema.optional(),
  excuseReason: z.string().optional(),
  excuseDocumentUrl: z.string().optional(),
  /** #2554: present, and true, only on an excused late. */
  excused: z.boolean().optional(),
  
  // Communication
  notes: z.string().optional(),
  parentNotified: z.boolean(),
  parentNotifiedAt: z.string().optional(),
  
  // Location
  locationVerified: z.boolean(),

  /** #1657/#1660: provenance, owner and the school-level decision on a direct day. */
  derivedFrom: z.enum(['section_attendance', 'direct']).optional(),
  ownerSectionId: z.string().optional(),
  legacyConflict: z.literal('DIRECT_WITH_SECTIONS').optional(),
  sectionDayStatus: z.string().optional(),
  resolution: z.enum(['keep_direct', 'use_sections']).optional(),
  version: z.number().int().optional(),
  
  // Metadata
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  createdBy: z.string().optional(),
  updatedBy: z.string().optional(),
  /** Who last set a mark other than present; staff reads of one student's attendance only. */
  markedByName: z.string().optional(),
});

export type AttendanceResponseDto = z.infer<typeof attendanceResponseSchema>;

/**
 * #1628 R4B-3: the guardian to call about a student — the primary guardian
 * (else the first, skipping contact-restricted ones). From the linked Contact
 * when there is one (`source: 'contact'`), else the guardian row.
 */
export const guardianContactSchema = z.object({
  name: z.string().nullable(),
  relationship: z.string().optional(),
  phone: z.string().nullable(),
  source: z.enum(['contact', 'guardian']),
});
export type GuardianContactDto = z.infer<typeof guardianContactSchema>;

/** #1628 R4B-3: `GET /academics/attendance` query. */
export const attendanceListQuerySchema = z.object({
  schoolId: z.string().min(1),
  date: dateSchema,
  limit: z.coerce.number().int().min(1).max(200).optional(),
  /** Opaque, from the previous page's `lastEvaluatedKey`. */
  cursor: z.string().optional(),
  /** Comma list of statuses, e.g. `absent,late`. */
  status: z.string().optional(),
  /** `guardianContact` adds each record's guardian to call. */
  include: z.string().optional(),
  /** The caller's classrooms that day (classroom records). */
  teacher: z.literal('me').optional(),
  /** One classroom's records. */
  sectionId: z.string().min(1).optional(),
  /** #1948 — only the students in this saved group on `date`. */
  groupId: z.string().uuid().optional(),
  /** Only this student's marks. */
  studentId: z.string().min(1).optional(),
});
export type AttendanceListQueryDto = z.infer<typeof attendanceListQuerySchema>;

/** A record of `GET /academics/attendance`, with the guardian when `include=guardianContact`. */
export const attendanceListItemSchema = attendanceResponseSchema.extend({
  guardianContact: guardianContactSchema.nullable().optional(),
});
export type AttendanceListItemDto = z.infer<typeof attendanceListItemSchema>;

// ============================================
// Attendance List Response Schema
// ============================================

export const attendanceListResponseSchema = createPaginatedResponseSchema(attendanceListItemSchema);
export type AttendanceListResponseDto = z.infer<typeof attendanceListResponseSchema>;

// ============================================
// Bulk Attendance Record Schema
// ============================================

export const bulkAttendanceRecordSchema = z.object({
  studentId: z.string().uuid(),
  studentName: z.string().optional(),
  status: attendanceStatusSchema,
  checkInTime: timeSchema.optional(),
  minutesLate: z.number().int().min(0).max(480).optional(),
  notes: z.string().max(200).optional(),
});

export type BulkAttendanceRecordDto = z.infer<typeof bulkAttendanceRecordSchema>;

// ============================================
// Bulk Attendance Schema
// ============================================

export const bulkAttendanceSchema = z.object({
  date: dateSchema,
  schoolId: z.string().uuid(),
  classroomId: z.string().uuid().optional(),
  sectionId: z.string().uuid().optional(),
  periodNumber: z.number().int().positive().optional(),
  attendanceType: attendanceTypeSchema.default('daily'),
  records: z.array(bulkAttendanceRecordSchema).min(1).max(500),
});

export type BulkAttendanceDto = z.infer<typeof bulkAttendanceSchema>;

// ============================================
// Attendance Filter Schema
// ============================================

export const attendanceFilterSchema = z.object({
  schoolId: z.string().uuid().optional(),
  studentId: z.string().uuid().optional(),
  classroomId: z.string().uuid().optional(),
  gradeLevel: z.string().optional(),
  status: attendanceStatusSchema.optional(),
  attendanceType: attendanceTypeSchema.optional(),
  dateFrom: dateSchema.optional(),
  dateTo: dateSchema.optional(),
  academicYearId: z.string().uuid().optional(),
});

export type AttendanceFilterDto = z.infer<typeof attendanceFilterSchema>;

// ============================================
// Attendance Summary Schema
// ============================================

export const attendanceSummarySchema = z.object({
  studentId: z.string().uuid(),
  studentName: z.string(),
  totalDays: z.number().int().min(0),
  presentDays: z.number().int().min(0),
  absentDays: z.number().int().min(0),
  tardyDays: z.number().int().min(0),
  excusedDays: z.number().int().min(0),
  attendanceRate: z.number().min(0).max(100),
  dateRange: z.object({
    from: dateSchema,
    to: dateSchema,
  }),
});

export type AttendanceSummaryDto = z.infer<typeof attendanceSummarySchema>;

// ============================================
// Bulk Attendance Response Schema
// ============================================

export const bulkAttendanceResponseSchema = z.object({
  success: z.boolean().default(true),
  date: dateSchema,
  schoolId: z.string().uuid(),
  totalProcessed: z.number().int().min(0),
  recordsCreated: z.number().int().min(0),
  recordsUpdated: z.number().int().min(0),
  errors: z.array(z.object({
    studentId: z.string(),
    error: z.string(),
  })).default([]),
});

export type BulkAttendanceResponseDto = z.infer<typeof bulkAttendanceResponseSchema>;

// ============================================
// Daily Attendance Summary Schema (for getDailySummary)
// ============================================

export const dailyAttendanceSummarySchema = z.object({
  date: dateSchema,
  schoolId: z.string().uuid(),
  totalStudents: z.number().int().min(0),
  totalRecorded: z.number().int().min(0).optional(),
  present: z.number().int().min(0),
  absent: z.number().int().min(0),
  late: z.number().int().min(0),
  excused: z.number().int().min(0),
  halfDay: z.number().int().min(0),
  remote: z.number().int().min(0).optional(),
  /**
   * #1789/#1797: policy-weighted attended ÷ students marked, two decimals;
   * null when nobody is marked. Read with `coveragePct`: never a rate over
   * students nobody marked.
   */
  attendanceRate: z.number().min(0).max(100).nullable(),
  /** #1796: records whose status is not an attendance status; left out of every count. */
  unknownStatusRecords: z.number().int().min(0).optional(),
  /** #1790: the calendar says this is not a school day, yet it has records. Not averaged. */
  offDay: z.boolean().optional(),
  /**
   * Recording coverage = recorded ÷ enrolled (S4.T5). The share of the rate
   * denominator that actually has a record for the day; a low value explains a
   * low rate (sparse recording) vs. genuine absence. Surfaced so the UI can show
   * "X of Y recorded" alongside the rate.
   */
  coveragePct: z.number().min(0).max(100).optional(),
  /** #1674: members enrolled on the date (test records out); absent when enrolment could not be read. */
  expectedStudents: z.number().int().min(0).optional(),
  /** #1674: of `expectedStudents`, those with a record. */
  recordedStudents: z.number().int().min(0).optional(),
  /** #1674: policy-weighted attended student-days, one decimal. */
  attendedWeight: z.number().min(0).optional(),
  /** #1655: attendedWeight ÷ expectedStudents; null when not computable. */
  expectedRate: z.number().min(0).max(100).nullable().optional(),
  /** #1655: attendedWeight ÷ recordedStudents; null when nobody is recorded. */
  markedRate: z.number().min(0).max(100).nullable().optional(),
  /**
   * #1674: `recorded`; `unmarked` — a school day with no record (coverage 0,
   * not 0% attendance); `unavailable` — the day could not be read (rates
   * null). Plot neither of the last two as an ordinary 0% day.
   */
  dayState: z.enum(['recorded', 'unmarked', 'unavailable']).optional(),
  byGradeLevel: z.record(z.string(), z.object({
    total: z.number().int().min(0),
    present: z.number().int().min(0),
    absent: z.number().int().min(0),
    rate: z.number().min(0).max(100),
    /** Students of the grade with a school-day record for the date; 0 means the grade has no marks yet. */
    recordedCount: z.number().int().min(0).optional(),
  })).optional(),
});

export type DailyAttendanceSummaryDto = z.infer<typeof dailyAttendanceSummarySchema>;

// ============================================
// Student Attendance Summary Schema (for getStudentSummary)
// ============================================

export const studentAttendanceSummarySchema = z.object({
  studentId: z.string().uuid(),
  studentName: z.string(),
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid().optional(),
  totalDays: z.number().int().min(0),
  present: z.number().int().min(0),
  absent: z.number().int().min(0),
  late: z.number().int().min(0),
  excused: z.number().int().min(0),
  halfDay: z.number().int().min(0),
  /** W1C-2.5 (#1554) — null when no school day in the range has a mark: not measured, not 0%. */
  attendanceRate: z.number().min(0).max(100).nullable(),
  /** #1673 — school days inside the student's enrollment span in the range. Absent when the calendar or enrollments cannot be read. */
  expectedDays: z.number().int().min(0).optional(),
  /** #1673 — expected days with a mark. */
  recordedDays: z.number().int().min(0).optional(),
  /** #1673 — attended ÷ expected days; unmarked days count as not attended. */
  expectedRate: z.number().min(0).max(100).nullable().optional(),
  /** #1673 — attended ÷ recorded expected days. The headline for one student. */
  markedRate: z.number().min(0).max(100).nullable().optional(),
  /** #1673 — recorded ÷ expected days. Show beside the rate. */
  coveragePct: z.number().min(0).max(100).nullable().optional(),
  /** #1891 — the school days counted absent in the range, ascending. */
  absentDates: z.array(dateSchema).optional(),
  dateRange: z.object({
    start: dateSchema,
    end: dateSchema,
  }),
});

export type StudentAttendanceSummaryDto = z.infer<typeof studentAttendanceSummarySchema>;

// ============================================
// Daily Attendance Report Schema
// ============================================

export const dailyAttendanceReportSchema = z.object({
  date: dateSchema,
  schoolId: z.string().uuid(),
  totalStudents: z.number().int().min(0),
  presentCount: z.number().int().min(0),
  absentCount: z.number().int().min(0),
  tardyCount: z.number().int().min(0),
  excusedCount: z.number().int().min(0),
  attendanceRate: z.number().min(0).max(100),
  byGradeLevel: z.record(z.string(), z.object({
    total: z.number().int().min(0),
    present: z.number().int().min(0),
    absent: z.number().int().min(0),
    rate: z.number().min(0).max(100),
  })).optional(),
});

export type DailyAttendanceReportDto = z.infer<typeof dailyAttendanceReportSchema>;

// ============================================
// Attendance Overview Response Schema (Task 1.9)
// ============================================

/** ACAD-7.B07 — attendance by each student's own grade and by weekday; a group with nothing recorded has a null rate. */
export const attendanceBreakdownsSchema = z.object({
  from: z.string(),
  to: z.string(),
  byGrade: z.array(z.object({
    gradeLevel: z.string(),
    students: z.number().int().min(0),
    attended: z.number().min(0),
    recorded: z.number().int().min(0),
    rate: z.number().min(0).max(100).nullable(),
  })),
  byWeekday: z.array(z.object({
    weekday: z.number().int().min(0).max(6),
    days: z.number().int().min(0),
    attended: z.number().min(0),
    recorded: z.number().int().min(0),
    rate: z.number().min(0).max(100).nullable(),
  })),
});

export type AttendanceBreakdownsDto = z.infer<typeof attendanceBreakdownsSchema>;

/** #1895 — longest window of school days a streak is counted over. */
export const ATTENDANCE_STREAK_WINDOW_DAYS = 30;

/**
 * #1895 — a classroom on a true attendance streak: on each of `days`
 * consecutive school days its register was marked in full, on the day itself
 * (in the school's time zone). A day not yet marked today does not break it.
 */
export const attendanceStreakSchema = z.object({
  sectionId: z.string(),
  sectionNumber: z.string().optional(),
  courseName: z.string().optional(),
  days: z.number().int().min(2),
  /** The first school day of the streak. */
  since: z.string(),
});
export type AttendanceStreakDto = z.infer<typeof attendanceStreakSchema>;

export const attendanceOverviewResponseSchema = dayStatusSchema.partial().extend({
  todaySummary: dailyAttendanceSummarySchema.extend({
    totalRecorded: z.number().int().min(0),
    remote: z.number().int().min(0).optional(),
  }),
  sectionCompletion: z.object({
    totalSections: z.number().int().min(0),
    sectionsWithAttendance: z.number().int().min(0),
    sections: z.array(z.object({
      sectionId: z.string(),
      sectionNumber: z.string(),
      courseName: z.string(),
      studentCount: z.number().int().min(0),
      recordedCount: z.number().int().min(0),
      /** Rostered students recorded as attending (any status but absent or excused). */
      presentCount: z.number().int().min(0).optional(),
      isComplete: z.boolean(),
      takenBy: z.string().optional(),
      takenAt: z.string().optional(),
      meetsToday: z.boolean().optional(),
      keepsDailyRegister: z.boolean().optional(),
      expected: z.boolean().optional(),
    })),
    unavailable: z.literal(true).optional(),
  }),
  trend: z.array(dailyAttendanceSummarySchema),
  periodAverages: z.object({
    last7Days: z.number().min(0).max(100),
    last30Days: z.number().min(0).max(100),
    academicYear: z.number().min(0).max(100),
  }),
  atRiskStudents: z.array(z.object({
    studentId: z.string(),
    studentName: z.string(),
    gradeLevel: z.string().optional(),
    attendanceRate: z.number().min(0).max(100),
    totalDays: z.number().int().min(0),
    absentDays: z.number().int().min(0),
    trend: z.enum(['improving', 'declining', 'stable']),
  })),
  totalAtRiskCount: z.number().int().min(0),
  absenceBreakdown: z.object({
    unexcused: z.number().int().min(0),
    excused: z.number().int().min(0),
    late: z.number().int().min(0),
    halfDay: z.number().int().min(0),
    remote: z.number().int().min(0),
  }),
  dayOfWeekPattern: z.record(z.string(), z.object({
    avgRate: z.number().min(0).max(100),
    avgAbsent: z.number().min(0),
  })),
  breakdowns: attendanceBreakdownsSchema.optional(),
  /**
   * The school's attendance policy in force. `expected` on each classroom
   * follows it: under `daily_presence` only the register classrooms are due
   * (every meeting classroom when none is designated); under
   * `per_section_granular` every meeting classroom is. Omitted when the
   * policy cannot be resolved.
   */
  effectiveMode: attendancePolicySchema.optional(),
  /**
   * #1895 — the good news: classrooms on a streak of two school days or more,
   * longest first (at most 5), within the classrooms the caller can see. Real
   * marks only. Omitted when the markers or the school days cannot be read.
   */
  attendanceStreaks: z.array(attendanceStreakSchema).optional(),
});

export type AttendanceOverviewResponseDto = z.infer<typeof attendanceOverviewResponseSchema>;

// ============================================
// Attendance alerts and chronic absence (ACAD-1.B10)
// ============================================

/** A student below the at-risk threshold. Rates follow the school's counting policy. */
export const attendanceAlertSchema = z.object({
  studentId: z.string(),
  studentName: z.string(),
  gradeLevel: z.string().optional(),
  attendanceRate: z.number().min(0).max(100),
  totalDays: z.number().int().min(0),
  absentDays: z.number().min(0),
  trend: z.enum(['improving', 'declining', 'stable']),
  /** #1792: school days in the student's enrollment span over the window. */
  expectedDays: z.number().int().min(0).optional(),
  /** Marked days ÷ expected days, as a percent; null when nothing was expected. */
  coveragePct: z.number().min(0).max(100).nullable().optional(),
});

/**
 * GET /academics/attendance/alerts, worst first and paged (`limit`, `cursor`).
 * `totalAtRiskCount` counts every student at risk, not the page. `partial`
 * means a date could not be read, so the list may be short.
 */
export const attendanceAlertsResponseSchema = z.object({
  alerts: z.array(attendanceAlertSchema),
  totalAtRiskCount: z.number().int().min(0),
  /** #1792: students expected at school in the window with no register entry at all: not known, never "fine". */
  notKnownCount: z.number().int().min(0).optional(),
  hasMore: z.boolean(),
  lastEvaluatedKey: z.string().optional(),
  partial: z.literal(true).optional(),
});

export type AttendanceAlertDto = z.infer<typeof attendanceAlertSchema>;
export type AttendanceAlertsResponseDto = z.infer<typeof attendanceAlertsResponseSchema>;

export const chronicAbsenceStudentSchema = z.object({
  studentId: z.string(),
  studentName: z.string(),
  gradeLevel: z.string().optional(),
  attendanceRate: z.number().min(0).max(100),
  recordedDays: z.number().int().min(0),
  absentDays: z.number().min(0),
  /** #1792: school days in the student's enrollment span; the chronic denominator. */
  expectedDays: z.number().int().min(0).optional(),
  /** Marked days ÷ expected days, as a percent; null when nothing was expected. */
  coveragePct: z.number().min(0).max(100).nullable().optional(),
});

/**
 * GET /academics/attendance/chronic: chronically absent students, worst first.
 * `total` counts every chronic student, not the page; students with fewer than
 * `minimumRecordedDays` recorded days are only counted in `tooNewCount`.
 */
export const chronicAbsenceResponseSchema = z.object({
  items: z.array(chronicAbsenceStudentSchema),
  total: z.number().int().min(0),
  tooNewCount: z.number().int().min(0),
  /** #1792: students not chronic on their marked days but with under half their school days marked: not known. */
  notKnownCount: z.number().int().min(0).optional(),
  /** `expected`: absences over school days in the student's span (#1792); `recorded`: over marked days, when the calendar could not be read. */
  denominator: z.enum(['expected', 'recorded']).optional(),
  chronicThresholdPct: z.number().min(0).max(100),
  minimumRecordedDays: z.number().int().min(0),
  /** School days (instructional) from startDate to endDate inclusive; null when the school calendar could not be read. */
  schoolDays: z.number().int().min(0).nullable().optional(),
  hasMore: z.boolean(),
  lastEvaluatedKey: z.string().optional(),
  partial: z.literal(true).optional(),
});

export type ChronicAbsenceStudentDto = z.infer<typeof chronicAbsenceStudentSchema>;
export type ChronicAbsenceResponseDto = z.infer<typeof chronicAbsenceResponseSchema>;

// ============================================
// Cross-section presence locks (D4)
// ============================================

/**
 * One student already marked present (physically attended) in some section on a
 * date. Under `daily_presence`, subsequent sections lock the student's row as
 * already-present. This is a READ the frontend consults to render locks; the
 * recording POST stays policy-agnostic and never branches on it.
 */
export const studentPresenceLockSchema = z.object({
  studentId: z.string().uuid(),
  /** The section that already recorded this student as attending that day. */
  lockedBySectionId: z.string().uuid(),
  /** Human label for that section (denormalized course name; may be absent). */
  lockedBySectionName: z.string().optional(),
  /** The attending status recorded (present/late/tardy/remote/half_day/early_departure). */
  status: attendanceStatusSchema,
});
export type StudentPresenceLockDto = z.infer<typeof studentPresenceLockSchema>;

export const presenceLockResponseSchema = z.object({
  schoolId: z.string().uuid(),
  date: dateSchema,
  locks: z.array(studentPresenceLockSchema),
});
export type PresenceLockResponseDto = z.infer<typeof presenceLockResponseSchema>;

// ============================================
// Monthly aggregate + IEMiS export (Layer 4)
// ============================================

/** YYYY-MM. */
export const yearMonthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'yearMonth must be YYYY-MM');

/**
 * Per-student, per-month attendance rollup of the daily aggregate — the shape
 * IEMiS Flash II consumes. `totalSchoolDays` is the recorded-days proxy
 * (present+absent+excused) in V1.
 */
export const studentMonthlyAttendanceAggregateSchema = z.object({
  studentId: z.string().uuid(),
  studentName: z.string().optional(),
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid().optional(),
  yearMonth: yearMonthSchema,
  presentDays: z.number().int().min(0),
  absentDays: z.number().int().min(0),
  excusedDays: z.number().int().min(0),
  totalSchoolDays: z.number().int().min(0),
  computedAt: z.string().optional(),
});
export type StudentMonthlyAttendanceAggregateDto = z.infer<typeof studentMonthlyAttendanceAggregateSchema>;

/** One IEMiS export row (per student per month). */
export const iemisAttendanceExportRowSchema = z.object({
  studentId: z.string().uuid(),
  studentName: z.string().optional(),
  gradeLevel: z.string().optional(),
  presentDays: z.number().int().min(0),
  absentDays: z.number().int().min(0),
  excusedDays: z.number().int().min(0),
  totalSchoolDays: z.number().int().min(0),
  /** #1675: expected school days in the student's span (presentDays is whole attended days, half up). */
  schoolDays: z.number().int().min(0).optional(),
  attendedDays: z.number().min(0).optional(),
  expectedRate: z.number().min(0).max(100).nullable().optional(),
  coveragePct: z.number().min(0).max(100).nullable().optional(),
});
export type IemisAttendanceExportRowDto = z.infer<typeof iemisAttendanceExportRowSchema>;

export const iemisAttendanceExportResponseSchema = z.object({
  schoolId: z.string().uuid(),
  yearMonth: yearMonthSchema,
  generatedAt: z.string(),
  rowCount: z.number().int().min(0),
  rows: z.array(iemisAttendanceExportRowSchema),
  totals: attendanceMetricsTotalsSchema.optional(),
  anomalies: monthlyAttendanceAnomaliesSchema.optional(),
  complete: z.boolean().optional(),
});
export type IemisAttendanceExportResponseDto = z.infer<typeof iemisAttendanceExportResponseSchema>;

// ============================================
// #1628 R4B-4 — attendance backlog
// ============================================

/** A classroom that met on a school day and has no attendance entered for it. */
export const attendanceBacklogSectionSchema = z.object({
  sectionId: z.string(),
  sectionName: z.string().optional(),
  sectionNumber: z.string().optional(),
  courseName: z.string().optional(),
  primaryTeacherId: z.string().optional(),
  teacherName: z.string().optional(),
});

export const attendanceBacklogDaySchema = z.object({
  date: dateSchema,
  sections: z.array(attendanceBacklogSectionSchema),
});

/**
 * `GET /academics/attendance/summary?schoolId=&view=backlog[&teacher=me]`:
 * the last `windowDays` school days before today (the school's
 * `attendanceBacklogDays`), each with the classrooms that owed attendance and
 * have no "attendance taken" marker. Days with nothing missing are left out.
 */
export const attendanceBacklogResponseSchema = z.object({
  schoolId: z.string(),
  view: z.literal('backlog'),
  windowDays: z.number().int().min(1),
  /** The first and last school day of the window; null when the window holds no school day. */
  from: dateSchema.nullable(),
  to: dateSchema.nullable(),
  days: z.array(attendanceBacklogDaySchema),
  missingCount: z.number().int().min(0),
});
export type AttendanceBacklogResponseDto = z.infer<typeof attendanceBacklogResponseSchema>;
