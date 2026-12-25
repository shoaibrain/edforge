/**
 * Section Attendance Schemas (Ed-Fi: StudentSectionAttendanceEvent)
 *
 * Zod schemas for section-level attendance DTOs.
 * sectionId is REQUIRED on all create/bulk operations.
 */

import { z } from 'zod';
import {
  isoDateSchema,
  dateSchema,
  timeSchema,
  createPaginatedResponseSchema,
} from '../common';
import { attendanceStatusSchema, excuseTypeSchema } from './attendance.schema';

// ============================================
// Create Section Attendance Schema
// ============================================

export const createSectionAttendanceSchema = z.object({
  // Required
  studentId: z.string().uuid(),
  sectionId: z.string().uuid(),
  date: dateSchema,
  schoolId: z.string().uuid(),
  status: attendanceStatusSchema,

  // Optional
  academicYearId: z.string().uuid().optional(),
  checkInTime: timeSchema.optional(),
  checkOutTime: timeSchema.optional(),
  durationMinutes: z.number().int().min(0).max(600).optional(),
  excuseType: excuseTypeSchema.optional(),
  excuseReason: z.string().max(500).optional(),
  /** #2554: a late or tardy mark that is excused. Omitted: a late mark keeps what it has. */
  excused: z.boolean().optional(),
  notes: z.string().max(500).optional(),
  parentNotified: z.boolean().default(false),
  parentNotifiedAt: isoDateSchema.optional(),
  /** #1658: the mark's version as loaded; 0 when the client saw no mark. Omitted: last write wins. */
  expectedVersion: z.number().int().min(0).optional(),
  /** #1658: one per deliberate Save, reused on every retry of it. */
  mutationId: z.string().uuid().optional(),
});

export type CreateSectionAttendanceDto = z.infer<typeof createSectionAttendanceSchema>;

// ============================================
// Update Section Attendance Schema
// ============================================

export const updateSectionAttendanceSchema = z.object({
  status: attendanceStatusSchema.optional(),
  checkInTime: timeSchema.optional(),
  checkOutTime: timeSchema.optional(),
  durationMinutes: z.number().int().min(0).max(600).optional(),
  excuseType: excuseTypeSchema.optional(),
  excuseReason: z.string().max(500).optional(),
  /** #2554: a late or tardy mark that is excused. Omitted: a late mark keeps what it has. */
  excused: z.boolean().optional(),
  notes: z.string().max(500).optional(),
  parentNotified: z.boolean().optional(),
  parentNotifiedAt: isoDateSchema.optional(),
  expectedVersion: z.number().int().min(0).optional(),
  /** #1658: one per deliberate Save, reused on every retry of it. */
  mutationId: z.string().uuid().optional(),
});

export type UpdateSectionAttendanceDto = z.infer<typeof updateSectionAttendanceSchema>;

/** #1658: DELETE /academics/section-attendance/:date/:sectionId/:studentId query, besides schoolId. */
export const clearSectionAttendanceQuerySchema = z.object({
  expectedVersion: z.coerce.number().int().min(0).optional(),
  mutationId: z.string().uuid().optional(),
});
export type ClearSectionAttendanceQuery = z.infer<typeof clearSectionAttendanceQuerySchema>;

// ============================================
// Section Attendance Response Schema
// ============================================

/**
 * #1722 — the classroom's teacher of record, class periods and bell on the
 * date, as recorded when the mark was first saved. Absent on older rows.
 */
export const sectionAttendanceRecordedContextSchema = z.object({
  teacherOfRecordId: z.string().optional(),
  teacherOfRecordName: z.string().optional(),
  classPeriods: z.array(z.object({
    classPeriodId: z.string(),
    classPeriodName: z.string().optional(),
    startTime: z.string().optional(),
    endTime: z.string().optional(),
  })).optional(),
  bellScheduleId: z.string().optional(),
  bellScheduleName: z.string().optional(),
});
export type SectionAttendanceRecordedContext = z.infer<typeof sectionAttendanceRecordedContextSchema>;

export const sectionAttendanceResponseSchema = z.object({
  sectionAttendanceId: z.string().uuid(),
  studentId: z.string().uuid(),
  studentName: z.string().optional(),
  schoolId: z.string().uuid(),
  sectionId: z.string().uuid(),
  courseName: z.string().optional(),
  courseCode: z.string().optional(),
  academicYearId: z.string().uuid().optional(),

  date: dateSchema,
  dayOfWeek: z.number().int().min(0).max(6).optional(),
  status: attendanceStatusSchema,

  // Ed-Fi descriptors
  attendanceEventCategory: z.string().optional(),
  attendanceEventReason: z.string().optional(),
  educationalEnvironment: z.string().optional(),

  // Times
  checkInTime: z.string().optional(),
  /** #1934: `scan` when a QR scan station recorded the mark; absent when a person did, including a correction of a scan. */
  source: z.enum(['scan']).optional(),
  checkOutTime: z.string().optional(),
  durationMinutes: z.number().int().optional(),

  // Excuse
  excuseType: excuseTypeSchema.optional(),
  excuseReason: z.string().optional(),
  /** #2554: present, and true, only on an excused late. */
  excused: z.boolean().optional(),
  notes: z.string().optional(),

  // Communication
  parentNotified: z.boolean(),
  recordedContext: sectionAttendanceRecordedContextSchema.optional(),
  parentNotifiedAt: z.string().optional(),

  // Metadata
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  createdBy: z.string().optional(),
  updatedBy: z.string().optional(),
  version: z.number().int().optional(),
});

export type SectionAttendanceResponseDto = z.infer<typeof sectionAttendanceResponseSchema>;

// ============================================
// Section Attendance List Response
// ============================================

export const sectionAttendanceListResponseSchema = createPaginatedResponseSchema(sectionAttendanceResponseSchema);
export type SectionAttendanceListResponseDto = z.infer<typeof sectionAttendanceListResponseSchema>;

// ============================================
// Section Attendance for a Date Range (ACAD-4.B02, #1252.2)
// ============================================

/** Longest range one read covers, in calendar days, both ends included. */
export const SECTION_ATTENDANCE_RANGE_MAX_DAYS = 62;

export const sectionAttendanceRangeQuerySchema = z.object({
  sectionId: z.string().uuid(),
  schoolId: z.string().uuid(),
  from: dateSchema,
  to: dateSchema,
});
export type SectionAttendanceRangeQuery = z.infer<typeof sectionAttendanceRangeQuerySchema>;

/** The classroom's records from `from` to `to`, one entry per date that has records, oldest first. */
export const sectionAttendanceRangeResponseSchema = z.object({
  sectionId: z.string().uuid(),
  schoolId: z.string().uuid(),
  from: dateSchema,
  to: dateSchema,
  dates: z.array(z.object({
    date: dateSchema,
    items: z.array(sectionAttendanceResponseSchema),
  })),
});
export type SectionAttendanceRangeResponseDto = z.infer<typeof sectionAttendanceRangeResponseSchema>;

// ============================================
// Bulk Section Attendance Record
// ============================================

export const bulkSectionAttendanceRecordSchema = z.object({
  studentId: z.string().uuid(),
  studentName: z.string().optional(),
  status: attendanceStatusSchema,
  checkInTime: timeSchema.optional(),
  // Sprint 1.1 — the bulk path must carry the attendance reason end-to-end.
  // Previously omitted here, so the UI-selected reason was silently dropped
  // before it reached the backend (the bulk create/update never wrote
  // `entity.reason`). Mirrors the single-record schema above.
  excuseType: excuseTypeSchema.optional(),
  excuseReason: z.string().max(500).optional(),
  /** #2554: a late or tardy mark that is excused. Omitted: a late mark keeps what it has. */
  excused: z.boolean().optional(),
  notes: z.string().max(200).optional(),
  /** ATT-S1.03 (#1659): the row's version as loaded; 0 when the roll call showed no mark. Omitted: last write wins. */
  expectedVersion: z.number().int().min(0).optional(),
});

export type BulkSectionAttendanceRecordDto = z.infer<typeof bulkSectionAttendanceRecordSchema>;

// ============================================
// Bulk Section Attendance Schema
// ============================================

export const bulkSectionAttendanceSchema = z.object({
  sectionId: z.string().uuid(),
  date: dateSchema,
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid().optional(),
  records: z.array(bulkSectionAttendanceRecordSchema).min(1).max(500),
  /** ATT-S1.03 (#1659): one per deliberate Save, reused on every retry of it, so a retry replays the first outcome. */
  mutationId: z.string().uuid().optional(),
});

export type BulkSectionAttendanceDto = z.infer<typeof bulkSectionAttendanceSchema>;

// ============================================
// Bulk Section Attendance Response
// ============================================

export const bulkSectionAttendanceResponseSchema = z.object({
  success: z.boolean(),
  date: dateSchema,
  schoolId: z.string().uuid(),
  sectionId: z.string().uuid(),
  totalProcessed: z.number().int().min(0),
  recordsCreated: z.number().int().min(0),
  recordsUpdated: z.number().int().min(0),
  errors: z.array(z.object({
    studentId: z.string(),
    error: z.string(),
  })).default([]),
  /**
   * ATT-S1.03 (#1659): one outcome per row, when the day-state protocol saved
   * the batch. `refused` and `conflict` rows were not saved; the rest were.
   */
  outcomes: z.array(z.object({
    studentId: z.string(),
    result: z.enum(['created', 'updated', 'cleared', 'unchanged', 'conflict', 'refused', 'failed']),
    version: z.number().int().min(0).optional(),
    code: z.string().optional(),
    currentVersion: z.number().int().min(0).optional(),
    ownerSectionId: z.string().optional(),
    ownerStatus: z.string().optional(),
    replayed: z.boolean().optional(),
  })).optional(),
});

export type BulkSectionAttendanceResponseDto = z.infer<typeof bulkSectionAttendanceResponseSchema>;

// ============================================
// QR scan attendance (#1934)
// ============================================

/** What a student ID card's QR holds: `edforge:student:<studentId>`. */
export const STUDENT_CARD_CODE_PREFIX = 'edforge:student:';

export function studentCardCode(studentId: string): string {
  return `${STUDENT_CARD_CODE_PREFIX}${studentId}`;
}

/** The student id a card code names, or undefined when the code is not an EdForge student card. */
export function parseStudentCardCode(code: string): string | undefined {
  const value = code.trim();
  if (value.slice(0, STUDENT_CARD_CODE_PREFIX.length).toLowerCase() !== STUDENT_CARD_CODE_PREFIX) return undefined;
  const id = value.slice(STUDENT_CARD_CODE_PREFIX.length).toLowerCase();
  return z.string().uuid().safeParse(id).success ? id : undefined;
}

/**
 * POST /academics/section-attendance/scans — scans a station queued,
 * sent when it is online. Each scan marks the student present, with the scan
 * time as the check-in time, in the register classroom they belong to that
 * day. A mark already there is kept: a person's mark is never overwritten by
 * a scan, and a second scan keeps the first scan's time.
 */
export const attendanceScanSchema = z.object({
  /** The QR text as scanned (`edforge:student:<id>`). */
  code: z.string().trim().min(1).max(200),
  /** The school day the scan was taken on, as the station saw it. */
  date: dateSchema,
  /** The station's local time of the scan. */
  checkInTime: timeSchema,
  /** One per scan, kept with the queued scan and sent again on every retry. */
  mutationId: z.string().uuid(),
});
export type AttendanceScanDto = z.infer<typeof attendanceScanSchema>;

export const ATTENDANCE_SCAN_MAX = 50;

export const attendanceScanBatchSchema = z.object({
  schoolId: z.string().uuid(),
  scans: z.array(attendanceScanSchema).min(1).max(ATTENDANCE_SCAN_MAX),
});
export type AttendanceScanBatchDto = z.infer<typeof attendanceScanBatchSchema>;

export const ATTENDANCE_SCAN_CODES = [
  'ATTENDANCE_SCAN_CODE_INVALID',
  'ATTENDANCE_SCAN_OUT_OF_SCOPE',
  'ATTENDANCE_SCAN_NOT_A_SCHOOL_DAY',
  'ATTENDANCE_SCAN_FUTURE_DATE',
  'ATTENDANCE_SCAN_NO_REGISTER_CLASSROOM',
] as const;

export const attendanceScanResultSchema = z.object({
  mutationId: z.string(),
  studentId: z.string().optional(),
  /** Set when the scan wrote nothing for a reason that is the scan's, not a classroom's. */
  code: z.string().optional(),
  /** One per register classroom the scan was for. `unchanged` means a mark was already there and was kept. */
  marks: z.array(z.object({
    sectionId: z.string(),
    result: z.enum(['created', 'updated', 'cleared', 'unchanged', 'conflict', 'refused', 'failed']),
    code: z.string().optional(),
    replayed: z.boolean().optional(),
  })),
});
export type AttendanceScanResultDto = z.infer<typeof attendanceScanResultSchema>;

export const attendanceScanBatchResponseSchema = z.object({
  schoolId: z.string().uuid(),
  results: z.array(attendanceScanResultSchema),
});
export type AttendanceScanBatchResponseDto = z.infer<typeof attendanceScanBatchResponseSchema>;
