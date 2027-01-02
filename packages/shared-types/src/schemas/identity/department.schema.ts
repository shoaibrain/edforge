/**
 * Department and School Configuration Schemas - Identity Service
 * 
 * Zod schemas for department and school configuration DTOs.
 */

import { z } from 'zod';
import { academicSubjectSchema } from '../../descriptors/academic-subject';
import { isoDateSchema, createPaginatedResponseSchema } from '../common';
import { attendancePolicySchema, schoolAttendanceCountingSchema } from '../common-policies';
import { academicCalendarTypeSchema, calendarSystemSchema } from './school.schema';

// ============================================
// Department Schemas
// ============================================

export const createDepartmentSchema = z.object({
  code: z.string().min(2).max(10),
  name: z.string().min(2).max(100),
  description: z.string().max(500).optional(),
  academicSubjects: z.array(academicSubjectSchema).max(20).optional(),
  headUserId: z.string().optional(),
});

export type CreateDepartmentDto = z.infer<typeof createDepartmentSchema>;

export const updateDepartmentSchema = z.object({
  name: z.string().min(2).max(100).optional(),
  description: z.string().max(500).optional(),
  academicSubjects: z.array(academicSubjectSchema).max(20).optional(),
  headUserId: z.string().optional(),
  isActive: z.boolean().optional(),
});

export type UpdateDepartmentDto = z.infer<typeof updateDepartmentSchema>;

export const departmentResponseSchema = z.object({
  departmentId: z.string(),
  schoolId: z.string(),
  code: z.string(),
  name: z.string(),
  description: z.string().optional(),
  academicSubjects: z.array(academicSubjectSchema).optional(),
  headUserId: z.string().optional(),
  headName: z.string().optional(),
  isActive: z.boolean(),
  teacherCount: z.number().int().min(0).optional(),
  courseCount: z.number().int().min(0).optional(),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
});

export type DepartmentResponseDto = z.infer<typeof departmentResponseSchema>;

export const departmentListResponseSchema = createPaginatedResponseSchema(departmentResponseSchema);
export type DepartmentListResponseDto = z.infer<typeof departmentListResponseSchema>;

// ============================================
// School Configuration Schemas
// ============================================

export const schoolGradingScaleTypeSchema = z.enum(['letter', 'percentage', 'points', 'custom']);
export type SchoolGradingScaleType = z.infer<typeof schoolGradingScaleTypeSchema>;

/**
 * Grade level configuration for school grading scale
 * (e.g., A = 90-100, B = 80-89, etc.)
 */
export const gradeLevelConfigSchema = z.object({
  letter: z.string().min(1),
  minScore: z.number().int().min(0).max(100),
  maxScore: z.number().int().min(0).max(100),
  gpa: z.number().min(0).max(5).optional(),
});

export type GradeLevelConfigDto = z.infer<typeof gradeLevelConfigSchema>;

/**
 * School-level grading scale configuration
 */
export const schoolGradingScaleSchema = z.object({
  type: schoolGradingScaleTypeSchema,
  passingGrade: z.number().int().min(0).max(100),
  scale: z.array(gradeLevelConfigSchema),
});

export type SchoolGradingScaleDto = z.infer<typeof schoolGradingScaleSchema>;

export const schoolFeaturesSchema = z.object({
  attendance: z.boolean().default(true).optional(),
  grades: z.boolean().default(true).optional(),
  enrollment: z.boolean().default(true).optional(),
  curriculum: z.boolean().default(true).optional(),
  scheduling: z.boolean().default(true).optional(),
  specialPrograms: z.boolean().default(true).optional(),
  parentPortal: z.boolean().default(true).optional(),
  studentPortal: z.boolean().default(true).optional(),
  /** Staff attendance (hajiri) in People. Off until a school admin turns it on. */
  staffAttendance: z.boolean().default(false).optional(),
  /**
   * #2200 (Q16): students aged 13–18 may upload their own profile photo.
   * Off until an organization admin turns it on; see
   * `studentSelfPhotoUploadAllowed`.
   */
  studentSelfPhotoUpload: z.boolean().default(false).optional(),
});

export type SchoolFeaturesDto = z.infer<typeof schoolFeaturesSchema>;

const timeRegex = /^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/;

/**
 * Sprint E.0.2 — Per-school municipality binding. Carries the local-government
 * (Municipality / Metropolitan City) identification + branding overlay used by:
 *   - Sprint D.3.1 ExternalExamRegistration.municipalityId (FK)
 *   - Sprint D.4.5 BLE admit-card PDF render (logo overlay)
 *   - Sprint E.1.3 Flash I/II export per-municipality header overrides
 * GENERIC tenants leave this undefined.
 */
export const municipalityConfigSchema = z.object({
  municipalityId: z.string().min(1).max(64),
  municipalityName: z.string().min(1).max(120),
  municipalityLogoS3Url: z.string().url().optional(),
  iemsExportHeaderOverrides: z.record(z.string().min(1).max(80)).optional(),
});

export type MunicipalityConfigDto = z.infer<typeof municipalityConfigSchema>;

export const updateSchoolConfigSchema = z.object({
  /** The version the page read; a later one refuses the write with VERSION_CONFLICT. */
  expectedVersion: z.number().int().min(0).optional(),
  academicCalendarType: academicCalendarTypeSchema.optional(),
  gradingScale: schoolGradingScaleSchema.optional(),
  attendanceRequired: z.boolean().optional(),
  // Attendance Domain epic (S2.T1): per-school attendance mode override.
  attendancePolicy: attendancePolicySchema.optional(),
  schoolDays: z.array(z.number().int().min(0).max(6)).optional(),
  /**
   * The first day (AD) a new school week applies, after today. Allows the
   * change while a school year is open; earlier days keep their record.
   */
  schoolDaysFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD').optional(),
  startTime: z.string().regex(timeRegex, 'Must be HH:MM format').optional(),
  endTime: z.string().regex(timeRegex, 'Must be HH:MM format').optional(),
  periodDuration: z.number().int().min(15).max(120).optional(),
  notificationsEnabled: z.boolean().optional(),
  emailNotifications: z.boolean().optional(),
  smsNotifications: z.boolean().optional(),
  features: schoolFeaturesSchema.optional(),
  // Sprint E.0.2
  municipalityConfig: municipalityConfigSchema.optional(),
  /** #1628 R4B-4: school days before today checked for missing attendance. The one field a Principal may edit. */
  attendanceBacklogDays: z.number().int().min(1).max(30).optional(),
  /** The domain of staff work email addresses, to suggest one; '' clears it. */
  staffEmailDomain: z.union([z.literal(''), z.string().max(253).regex(/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i, 'Must be a domain such as school.example')]).optional(),
  /** #1791: how excused absences and half days count for this school (replaces the whole object). */
  attendanceCounting: schoolAttendanceCountingSchema.optional(),
});

export type UpdateSchoolConfigDto = z.infer<typeof updateSchoolConfigSchema>;

export const schoolConfigResponseSchema = z.object({
  schoolId: z.string(),
  version: z.number().int().optional(),
  // S0.4: calendarSystem is the school's primary calendar system (bikram_sambat
  // for PABSON, gregorian otherwise). It lives on the School entity itself but
  // is surfaced here as a read-through so frontend `DateInput` components can
  // route to the right picker from a single config-fetch.
  calendarSystem: calendarSystemSchema.optional(),
  // S0.2: academicCalendarType is duplicated with AcademicYear.calendarType
  // (the AY-level field is authoritative — a school could change calendar
  // shape between years). Kept here as optional for backward compatibility;
  // the response mapper no longer emits it.
  academicCalendarType: academicCalendarTypeSchema.optional(),
  gradingScale: schoolGradingScaleSchema,
  attendanceRequired: z.boolean(),
  // Attendance Domain epic (S2.T1): resolved per-school attendance mode
  // (inherited from the tenant default at create time; optional for legacy rows).
  attendancePolicy: attendancePolicySchema.optional(),
  schoolDays: z.array(z.number().int()),
  /** A week still to come: `schoolDays` above is the one in force today. */
  schoolDaysChange: z.object({ from: z.string(), schoolDays: z.array(z.number().int()) }).optional(),
  /** How many days ahead a week change may start; absent on a server that can't take a start date. */
  schoolDaysFromMaxDaysAhead: z.number().int().optional(),
  startTime: z.string(),
  endTime: z.string(),
  periodDuration: z.number().int(),
  notificationsEnabled: z.boolean(),
  emailNotifications: z.boolean(),
  smsNotifications: z.boolean(),
  features: schoolFeaturesSchema,
  // Sprint E.0.2 — read-through of per-school municipality binding
  municipalityConfig: municipalityConfigSchema.optional(),
  /** #1628 R4B-4: the attendance backlog window in school days (default 5, 1–30). */
  attendanceBacklogDays: z.number().int().optional(),
  staffEmailDomain: z.string().optional(),
  /** #1791: the school's own counting choices; absent means the archetype default. */
  attendanceCounting: schoolAttendanceCountingSchema.optional(),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
});

export type SchoolConfigResponseDto = z.infer<typeof schoolConfigResponseSchema>;

/** #1628 R4B-4: the attendance backlog window used when a school has not set one. */
export const DEFAULT_ATTENDANCE_BACKLOG_DAYS = 5;
