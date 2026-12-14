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
  checkOutTime: z.string().optional(),
  durationMinutes: z.number().int().optional(),

  // Excuse
  excuseType: excuseTypeSchema.optional(),
  excuseReason: z.string().optional(),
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
