/**
 * Course Section Schemas - Academics Service
 *
 * Zod schemas for course section (class instance) management DTOs.
 * A course section is a specific offering of a course with a teacher,
 * schedule, and enrollment cap for a given academic term.
 *
 * Ed-Fi Alignment:
 * - Maps to Ed-Fi "Section" entity
 * - sectionNumber -> Ed-Fi sectionIdentifier
 * - primaryTeacherId -> Ed-Fi StaffSectionAssociation (primary)
 * - maxEnrollment -> Ed-Fi availableCredits context
 *
 * @see https://api.ed-fi.org/v7.1/docs/swagger/index.html - Section
 */

import { z } from 'zod';
import {
  dateSchema,
  isoDateSchema,
  createPaginatedResponseSchema,
} from '../common';
import { courseSubjectAreaSchema } from './course.schema';

// ============================================
// Meetings, staff positions, environment and language (ACAD-3.B09, #1264)
// ============================================

/**
 * One weekly meeting (Ed-Fi Section → ClassPeriod). `dayOfWeek` is the school
 * configuration's day number: 0 = Sunday … 6 = Saturday.
 */
export const sectionMeetingSchema = z.object({
  dayOfWeek: z.number().int().min(0).max(6),
  classPeriodId: z.string().uuid(),
});
export type SectionMeeting = z.infer<typeof sectionMeetingSchema>;

/** Ed-Fi ClassroomPositionDescriptor codes a member of a classroom's staff can hold. */
export const classroomPositionSchema = z.enum([
  'TeacherOfRecord',
  'AssistantTeacher',
  'SupportTeacher',
  'SubstituteTeacher',
]);
export type ClassroomPosition = z.infer<typeof classroomPositionSchema>;

/** Ed-Fi StaffSectionAssociation, embedded on the section. */
export const sectionStaffSchema = z.object({
  staffId: z.string().uuid(),
  classroomPosition: classroomPositionSchema,
});
export type SectionStaff = z.infer<typeof sectionStaffSchema>;

/** Ed-Fi EducationalEnvironmentDescriptor values the classroom form offers. */
export const educationalEnvironmentSchema = z.enum(['Classroom', 'Laboratory', 'Virtual/Online', 'Independent study']);
export type EducationalEnvironment = z.infer<typeof educationalEnvironmentSchema>;

/** Ed-Fi InstructionLanguage: an ISO 639-2 language code, e.g. `eng`, `nep`. */
export const instructionLanguageSchema = z.string().regex(/^[a-z]{3}$/, 'Use an ISO 639-2 language code');

/** ACAD-3.B06 (#1246.6): a classroom's lifecycle, apart from isActive (soft delete). */
export const sectionStatusSchema = z.enum(['open', 'closed']);
export type SectionStatus = z.infer<typeof sectionStatusSchema>;

export const sectionCloseReasonSchema = z.enum(['end_of_year', 'merged', 'created_by_mistake', 'other']);
export type SectionCloseReason = z.infer<typeof sectionCloseReasonSchema>;

/** A current staff member with the date their assignment began, when recorded. */
export const sectionStaffAssignmentSchema = sectionStaffSchema.extend({
  beginDate: dateSchema.optional(),
});
export type SectionStaffAssignment = z.infer<typeof sectionStaffAssignmentSchema>;

/** An ended StaffSectionAssociation: `endDate` is its last day. */
export const sectionStaffHistorySchema = sectionStaffAssignmentSchema.extend({
  endDate: dateSchema,
});
export type SectionStaffHistory = z.infer<typeof sectionStaffHistorySchema>;

/** A timetable that was replaced: the meetings and single period it held, and its last day. */
export const sectionMeetingHistorySchema = z.object({
  meetings: z.array(sectionMeetingSchema),
  classPeriodId: z.string().uuid().optional(),
  beginDate: dateSchema.optional(),
  endDate: dateSchema,
});
export type SectionMeetingHistory = z.infer<typeof sectionMeetingHistorySchema>;

/**
 * A classroom's weekly meetings. A classroom saved before meetings existed
 * stores one class period, which means that period on every school day.
 */
export function sectionMeetings(
  section: { meetings?: SectionMeeting[]; classPeriodId?: string },
  schoolDays: readonly number[],
): SectionMeeting[] {
  if (section.meetings?.length) return section.meetings;
  const classPeriodId = section.classPeriodId;
  return classPeriodId ? schoolDays.map((dayOfWeek) => ({ dayOfWeek, classPeriodId })) : [];
}

// ============================================
// Create Section Schema
// ============================================

const createSectionObject = z.object({
  // Course reference (Ed-Fi: CourseOfferingReference). Every section is a
  // classroom — a specific offering of a course — so a courseId is required.
  courseId: z.string().uuid(),

  // School reference (Ed-Fi: SchoolReference / LocationSchoolReference)
  schoolId: z.string().uuid(),

  // Academic session (Ed-Fi: SessionReference)
  academicYearId: z.string().uuid(),
  termId: z.string().uuid().optional(),

  // Section identity (Ed-Fi: sectionIdentifier)
  sectionNumber: z.string()
    .min(1, 'Section number is required')
    .max(20, 'Section number must not exceed 20 characters'),
  sectionName: z.string().max(100).optional(),
  /** #1758: the grade this classroom teaches; one of the course's gradeLevels. */
  gradeLevel: z.string().trim().min(1).max(20).optional(),

  // Teacher assignment (Ed-Fi: StaffSectionAssociation)
  // Optional at create: a classroom without a class teacher is flagged by the setup check `no_teacher` (#1693).
  primaryTeacherId: z.string().uuid().optional(),
  coTeacherIds: z.array(z.string().uuid()).max(5).optional(),

  // Physical location
  roomId: z.string().uuid().optional(),

  // Ed-Fi Master Schedule references (optional for backward compat)
  courseOfferingId: z.string().uuid().optional(),
  classPeriodId: z.string().uuid().optional(),
  locationId: z.string().uuid().optional(),

  // Enrollment capacity
  maxEnrollment: z.number()
    .int()
    .min(1, 'Max enrollment must be at least 1')
    .max(500, 'Max enrollment must not exceed 500'),

  // ACAD-3.B09: the weekly timetable, staff with positions, environment, language.
  // When staff is sent it must name primaryTeacherId as the one TeacherOfRecord.
  meetings: z.array(sectionMeetingSchema).max(70).optional(),
  staff: z.array(sectionStaffSchema).min(1).max(6).optional(),
  educationalEnvironment: educationalEnvironmentSchema.optional(),
  instructionLanguage: instructionLanguageSchema.optional(),
  /** ACAD-7.B08 (#1247.7, POL-A5): this classroom keeps the school's daily register. */
  keepsDailyRegister: z.boolean().optional(),
});

export const createSectionSchema = createSectionObject;

export type CreateSectionDto = z.infer<typeof createSectionSchema>;

/**
 * POST /academics/sections?mode=bulk-by-grade — stand up `count` classrooms
 * (A, B, C, ...) of one grade from the course that carries that grade.
 * Re-running converges: letters that already exist are skipped.
 */
export const bulkCreateSectionsByGradeSchema = z.object({
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  gradeLevel: z.string().trim().min(1).max(20),
  count: z.number().int().min(1).max(26),
  /** Needed only when more than one course carries the grade. */
  courseId: z.string().uuid().optional(),
  primaryTeacherId: z.string().uuid().optional(),
  maxEnrollment: z.number().int().min(1).max(500).default(40),
});
export type BulkCreateSectionsByGradeDto = z.infer<typeof bulkCreateSectionsByGradeSchema>;

export const bulkCreateSectionsByGradeResponseSchema = z.object({
  courseId: z.string().uuid(),
  gradeLevel: z.string(),
  created: z.array(z.object({ sectionId: z.string().uuid(), sectionNumber: z.string() })),
  existing: z.array(z.object({ sectionId: z.string().uuid(), sectionNumber: z.string() })),
});
export type BulkCreateSectionsByGradeResponseDto = z.infer<typeof bulkCreateSectionsByGradeResponseSchema>;

// ============================================
// Update Section Schema
// ============================================

// courseId / schoolId / academicYearId are immutable on a section, so they are
// omitted from the update schema.
export const updateSectionSchema = createSectionObject.partial().omit({
  courseId: true,
  schoolId: true,
  academicYearId: true,
}).extend({
  /** First day a staff or timetable change applies; earlier days keep the old assignment (default: today). */
  effectiveDate: dateSchema.optional(),
  /**
   * #1720 — the `version` the editor read. A stale one is refused with 409
   * SECTION_VERSION_CONFLICT instead of overwriting another person's edit.
   * Optional while clients move to sending it.
   */
  expectedVersion: z.number().int().min(0).optional(),
});

export type UpdateSectionDto = z.infer<typeof updateSectionSchema>;

// ============================================
// Section Response Schema
// ============================================

export const sectionResponseSchema = z.object({
  sectionId: z.string().uuid(),
  tenantId: z.string(),
  /** #1720 — send it back as `expectedVersion` on PATCH. */
  version: z.number().int().optional(),

  // Course reference. Optional on the response only to tolerate reading legacy
  // courseless rows; every section created now carries a courseId.
  courseId: z.string().uuid().optional(),
  courseCode: z.string().optional(),
  courseName: z.string().optional(),
  subjectArea: courseSubjectAreaSchema.optional(),

  // School reference
  schoolId: z.string().uuid(),

  // Academic session
  academicYearId: z.string().uuid(),
  termId: z.string().uuid().optional(),

  // Section identity
  sectionNumber: z.string(),
  sectionName: z.string().optional(),
  /** #1758: absent on classrooms not yet given one. */
  gradeLevel: z.string().optional(),

  // Teacher assignment
  primaryTeacherId: z.string().uuid().optional(),
  primaryTeacherName: z.string().optional(),
  coTeacherIds: z.array(z.string().uuid()).optional(),

  // Physical location
  roomId: z.string().uuid().optional(),
  roomNumber: z.string().optional(),

  // Ed-Fi Master Schedule references
  courseOfferingId: z.string().uuid().optional(),
  classPeriodId: z.string().uuid().optional(),
  locationId: z.string().uuid().optional(),
  periodName: z.string().optional(),
  locationRoomNumber: z.string().optional(),

  // ACAD-3.B09. `staff` is derived from primaryTeacherId / coTeacherIds on
  // classrooms saved before positions existed; `meetings` is empty there and
  // `classPeriodId` means every school day (see sectionMeetings).
  meetings: z.array(sectionMeetingSchema),
  meetingsBeginDate: dateSchema.optional(),
  staff: z.array(sectionStaffAssignmentSchema),
  staffHistory: z.array(sectionStaffHistorySchema).optional(),
  meetingHistory: z.array(sectionMeetingHistorySchema).optional(),
  educationalEnvironment: educationalEnvironmentSchema.optional(),
  instructionLanguage: instructionLanguageSchema.optional(),
  keepsDailyRegister: z.boolean().optional(),

  // Enrollment
  maxEnrollment: z.number().int(),
  currentEnrollment: z.number().int().min(0),

  // Status
  isActive: z.boolean(),
  /** ACAD-3.B06 lifecycle, apart from isActive: a closed classroom is read-only and listed as Closed. */
  status: sectionStatusSchema,
  closedAt: isoDateSchema.optional(),
  /** The classroom's last day, when closed. */
  endDate: dateSchema.optional(),
  closeReason: sectionCloseReasonSchema.optional(),

  // Metadata
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  createdBy: z.string().optional(),
  updatedBy: z.string().optional(),
  /** #1628 R4B-1: with `teacher=me`, the caller's place on the classroom on the date (primary, co or staff). */
  teachingRole: z.enum(['primary', 'co', 'staff']).optional(),
});

export type SectionResponseDto = z.infer<typeof sectionResponseSchema>;

/** ACAD-3.B06: the closed classroom and how many students were moved and ended. */
export const closeSectionResponseSchema = z.object({
  section: sectionResponseSchema,
  moved: z.number().int().min(0),
  ended: z.number().int().min(0),
});
export type CloseSectionResponseDto = z.infer<typeof closeSectionResponseSchema>;

// ============================================
// Section List Response Schema
// ============================================

export const sectionListResponseSchema = createPaginatedResponseSchema(sectionResponseSchema);
export type SectionListResponseDto = z.infer<typeof sectionListResponseSchema>;

// ============================================
// Section Filter Schema
// ============================================

export const sectionFilterSchema = z.object({
  schoolId: z.string().uuid().optional(),
  courseId: z.string().uuid().optional(),
  academicYearId: z.string().uuid().optional(),
  termId: z.string().uuid().optional(),
  teacherId: z.string().uuid().optional(),
  isActive: z.boolean().optional(),
  status: sectionStatusSchema.optional(),
  searchTerm: z.string().max(100).optional(),
});

export type SectionFilterDto = z.infer<typeof sectionFilterSchema>;

// ============================================
// Student-Section Enrollment Schemas
// ============================================

const sectionBeginDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const enrollStudentInSectionSchema = z.object({
  studentId: z.string().uuid(),
  /** Ed-Fi BeginDate; today when absent. Within the classroom's term, never before the student joined the school. */
  beginDate: sectionBeginDateSchema.optional(),
});

export const correctSectionBeginDateSchema = z.object({ beginDate: sectionBeginDateSchema });
export type CorrectSectionBeginDateDto = z.infer<typeof correctSectionBeginDateSchema>;

export type EnrollStudentInSectionDto = z.infer<typeof enrollStudentInSectionSchema>;

/**
 * ACAD-3.B04 (#1246.4, ADR-11): why a StudentSectionAssociation ended. Leaving
 * the school is a withdrawal (ExitWithdrawTypeDescriptor), not a section drop.
 * Stored rows also hold `section_closed`, written only by a classroom close.
 */
export const sectionDropReasonSchema = z.enum(['moved', 'added_by_mistake', 'other']);
export type SectionDropReason = z.infer<typeof sectionDropReasonSchema>;

/** Optional body of `DELETE /academics/sections/{id}/students/{studentId}`. */
export const dropStudentFromSectionSchema = z.object({
  reason: sectionDropReasonSchema.optional(),
  /** Last day in the classroom (default today). */
  endDate: dateSchema.optional(),
});
export type DropStudentFromSectionDto = z.infer<typeof dropStudentFromSectionSchema>;

/**
 * ACAD-3.B03 (#1246.3): move a student to another classroom of the same course
 * and year. The association here ends on `effectiveDate` (reason `moved`) and
 * one there begins on it.
 */
export const moveStudentBetweenSectionsSchema = z.object({
  toSectionId: z.string().uuid(),
  /** Why, in the school's words; kept on the audit row. */
  reason: z.string().trim().max(500).optional(),
  effectiveDate: dateSchema.optional(),
});
export type MoveStudentBetweenSectionsDto = z.infer<typeof moveStudentBetweenSectionsSchema>;

export const sectionMoveResponseSchema = z.object({
  studentId: z.string(),
  fromSectionId: z.string(),
  toSectionId: z.string(),
  effectiveDate: dateSchema,
});
export type SectionMoveResponseDto = z.infer<typeof sectionMoveResponseSchema>;

// ============================================
// Close and reopen (ACAD-3.B06, #1246.6)
// ============================================

export const closeSectionSchema = z.object({
  /** The classroom's last day (default today). */
  endDate: dateSchema.optional(),
  reason: sectionCloseReasonSchema,
  note: z.string().trim().max(500).optional(),
  /** Students to move to other classrooms of the same course first. */
  moves: z.array(z.object({
    studentIds: z.array(z.string().uuid()).min(1).max(500),
    toSectionId: z.string().uuid(),
  })).max(20).optional(),
  /** End every other student's membership on endDate. When false, students left in the classroom refuse the close. */
  endRemaining: z.boolean().default(true),
});
export type CloseSectionDto = z.infer<typeof closeSectionSchema>;

export const reopenSectionSchema = z.object({
  note: z.string().trim().max(500).optional(),
});
export type ReopenSectionDto = z.infer<typeof reopenSectionSchema>;

/** ACAD-3.B02 (#1246.2): enroll many students; each is enrolled or refused on its own. */
export const batchEnrollStudentsInSectionSchema = z.object({
  studentIds: z.array(z.string().uuid()).min(1).max(100),
  /** One BeginDate for every student in the batch; today when absent. */
  beginDate: sectionBeginDateSchema.optional(),
});
export type BatchEnrollStudentsInSectionDto = z.infer<typeof batchEnrollStudentsInSectionSchema>;

export const sectionBatchEnrollResponseSchema = z.object({
  results: z.array(z.object({
    studentId: z.string(),
    status: z.enum(['enrolled', 'refused']),
    /** The single enroll's error code, e.g. SECTION_AT_CAPACITY, SECTION_COURSE_ALREADY_TAKEN. */
    code: z.string().optional(),
    message: z.string().optional(),
  })),
});
export type SectionBatchEnrollResponseDto = z.infer<typeof sectionBatchEnrollResponseSchema>;

/**
 * ACAD-5.B09 (#1260.1, POL-A1 recommended default) — roll numbers on the
 * classroom's StudentSectionAssociations, set in bulk:
 * `PUT /academics/sections/:id/roll-numbers?schoolId=`. A roll is a
 * school-local label, unique among the classroom's current students; `null`
 * clears one. A move or drop ends the association with its roll, so the
 * printed roll stays readable on the ended row.
 */
export const ROLL_NUMBER_MAX_LENGTH = 10;
/** One transaction of 100 items: the section's roll token, one update per roll, one audit row. */
export const SECTION_ROLL_NUMBERS_MAX_ITEMS = 98;
export const sectionRollNumbersSchema = z.object({
  items: z.array(z.object({
    studentId: z.string().uuid(),
    rollNumber: z.string().trim().min(1).max(ROLL_NUMBER_MAX_LENGTH).nullable(),
  })).min(1).max(SECTION_ROLL_NUMBERS_MAX_ITEMS),
});
export type SectionRollNumbersDto = z.infer<typeof sectionRollNumbersSchema>;

export const sectionRollNumbersResponseSchema = z.object({
  sectionId: z.string().uuid(),
  updated: z.number().int().min(0),
  items: z.array(z.object({ studentId: z.string().uuid(), rollNumber: z.string().nullable() })),
});
export type SectionRollNumbersResponseDto = z.infer<typeof sectionRollNumbersResponseSchema>;

export const studentSectionResponseSchema = z.object({
  studentId: z.string().uuid(),
  studentName: z.string().optional(),
  studentNumber: z.string().optional(),
  currentGradeLevel: z.string().optional(),
  sectionId: z.string().uuid(),
  /** ACAD-5.B09 — the student's roll number in this classroom (POL-A1). */
  rollNumber: z.string().optional(),
  enrolledAt: isoDateSchema,
  enrolledBy: z.string().optional(),
  // Enriched section details (resolved from CourseSection entity)
  courseId: z.string().uuid().optional(),
  courseCode: z.string().optional(),
  courseName: z.string().optional(),
  sectionName: z.string().optional(),
  teacherName: z.string().optional(),
  /** Kept for older clients; the same value as `room`. */
  roomNumber: z.string().optional(),
  /** R4B-11 (#1627 item 13): the classroom's room, its weekly meetings, and the first meeting's period. */
  room: z.string().optional(),
  meetings: z.array(sectionMeetingSchema).optional(),
  periodId: z.string().optional(),
});

export type StudentSectionResponseDto = z.infer<typeof studentSectionResponseSchema>;

export const sectionRosterResponseSchema = z.object({
  sectionId: z.string().uuid(),
  courseName: z.string().optional(),
  sectionNumber: z.string().optional(),
  students: z.array(studentSectionResponseSchema),
  totalCount: z.number().int().min(0),
});

export type SectionRosterResponseDto = z.infer<typeof sectionRosterResponseSchema>;
