/**
 * Enrollment Schemas - Academics Service
 * 
 * Zod schemas for student enrollment, staff, and parent management DTOs.
 */

import { z } from 'zod';
import {
  emailSchema,
  phoneSchema,
  addressSchema,
  isoDateSchema,
  dateSchema,
  createPaginatedResponseSchema,
} from '../common';
import { genderSchema, guardianSchema, emergencyContactSchema } from '../academics/student.schema';
import { promotionDecisionSchema } from '../academics/promotion-rule.schema';

// ============================================
// Enrollment Status Enum
// ============================================

export const enrollmentStatusSchema = z.enum([
  'pending',
  'active',
  'enrolled',     // Alias for active - used in entity model
  'provisional',  // Sprint D.2.8 — created by D.2.6 commit; flipped to 'enrolled' by D.2.10 atomic flip on terminal `result.published`
  'withdrawn',
  'graduated',
  'transferred',
  'suspended',
  'expelled',
  'completed',
]);
export type EnrollmentStatus = z.infer<typeof enrollmentStatusSchema>;

export const enrollmentTypeSchema = z.enum([
  'new',
  'transfer',
  'returning',
  're_enrollment',
]);
export type EnrollmentType = z.infer<typeof enrollmentTypeSchema>;

// ============================================
// Staff Role Schema
// ============================================

export const enrollmentStaffRoleTypeSchema = z.enum([
  'teacher',
  'principal',
  'vice_principal',
  'counselor',
  'administrator',
  'office_staff',
  'librarian',
  'nurse',
  'custodian',
  'security',
  'it_support',
  'substitute',
  'aide',
  'coach',
  'other',
]);
export type EnrollmentStaffRoleType = z.infer<typeof enrollmentStaffRoleTypeSchema>;

export const enrollmentEmploymentStatusSchema = z.enum([
  'active',
  'on_leave',
  'terminated',
  'retired',
  'pending',
]);
export type EnrollmentEmploymentStatus = z.infer<typeof enrollmentEmploymentStatusSchema>;

export const enrollmentEmploymentTypeSchema = z.enum([
  'full_time',
  'part_time',
  'contract',
  'temporary',
  'volunteer',
]);
export type EnrollmentEmploymentType = z.infer<typeof enrollmentEmploymentTypeSchema>;

// ============================================
// Education Schema (for Staff)
// ============================================

export const educationSchema = z.object({
  degree: z.string().min(1).max(100),
  institution: z.string().min(1).max(200),
  major: z.string().max(100).optional(),
  minor: z.string().max(100).optional(),
  graduationYear: z.number().int().min(1950).max(2100),
  gpa: z.number().min(0).max(4.0).optional(),
});

export type EducationDto = z.infer<typeof educationSchema>;

// ============================================
// Qualifications Schema (for Staff)
// ============================================

export const qualificationsSchema = z.object({
  certifications: z.array(z.object({
    name: z.string().min(1).max(200),
    issuingAuthority: z.string().max(200).optional(),
    issueDate: dateSchema.optional(),
    expirationDate: dateSchema.optional(),
    credentialNumber: z.string().max(100).optional(),
  })).optional(),
  licenses: z.array(z.object({
    type: z.string().min(1).max(100),
    state: z.string().max(50).optional(),
    number: z.string().max(100).optional(),
    expirationDate: dateSchema.optional(),
  })).optional(),
  endorsements: z.array(z.string().max(200)).optional(),
  specializations: z.array(z.string().max(200)).optional(),
  yearsOfExperience: z.number().int().min(0).max(60).optional(),
});

export type QualificationsDto = z.infer<typeof qualificationsSchema>;

// ============================================
// Staff Role Assignment Schema
// ============================================

export const enrollmentStaffRoleSchema = z.object({
  roleType: enrollmentStaffRoleTypeSchema,
  schoolId: z.string().uuid(),
  departmentId: z.string().uuid().optional(),
  isPrimary: z.boolean().default(false),
  startDate: dateSchema.optional(),
  endDate: dateSchema.optional(),
  subjects: z.array(z.string().max(100)).optional(),
  gradeLevels: z.array(z.string().max(10)).optional(),
});

export type EnrollmentStaffRoleDto = z.infer<typeof enrollmentStaffRoleSchema>;

// ============================================
// Create Enrollment Staff Schema
// ============================================

export const createEnrollmentStaffSchema = z.object({
  // Personal Info
  firstName: z.string().min(2).max(50),
  lastName: z.string().min(2).max(50),
  middleName: z.string().max(50).optional(),
  preferredName: z.string().max(50).optional(),
  dateOfBirth: dateSchema.optional(),
  gender: genderSchema.optional(),
  
  // Contact
  email: emailSchema,
  phone: z.string().max(20).optional(),
  alternatePhone: z.string().max(20).optional(),
  address: addressSchema.optional(),
  
  // Employment
  employeeNumber: z.string().max(20).optional(),
  hireDate: dateSchema,
  employmentType: enrollmentEmploymentTypeSchema.default('full_time'),
  employmentStatus: enrollmentEmploymentStatusSchema.default('active'),
  
  // Roles
  roles: z.array(enrollmentStaffRoleSchema).min(1).max(10),
  
  // Education & Qualifications
  education: z.array(educationSchema).optional(),
  qualifications: qualificationsSchema.optional(),
  
  // Emergency Contact
  emergencyContact: emergencyContactSchema.optional(),
  
  // Notes
  notes: z.string().max(2000).optional(),
});

export type CreateEnrollmentStaffDto = z.infer<typeof createEnrollmentStaffSchema>;

// ============================================
// Update Enrollment Staff Schema
// ============================================

export const updateEnrollmentStaffSchema = createEnrollmentStaffSchema.partial();

export type UpdateEnrollmentStaffDto = z.infer<typeof updateEnrollmentStaffSchema>;

// ============================================
// Enrollment Staff Response Schema
// ============================================

export const enrollmentStaffResponseSchema = z.object({
  staffId: z.string().uuid(),
  tenantId: z.string(),
  
  // Personal Info
  firstName: z.string(),
  lastName: z.string(),
  middleName: z.string().optional(),
  preferredName: z.string().optional(),
  fullName: z.string(),
  dateOfBirth: dateSchema.optional(),
  gender: genderSchema.optional(),
  
  // Contact
  email: z.string(),
  phone: z.string().optional(),
  alternatePhone: z.string().optional(),
  address: addressSchema.optional(),
  
  // Employment
  employeeNumber: z.string().optional(),
  hireDate: dateSchema,
  terminationDate: dateSchema.optional(),
  employmentType: enrollmentEmploymentTypeSchema,
  employmentStatus: enrollmentEmploymentStatusSchema,
  
  // Roles
  roles: z.array(enrollmentStaffRoleSchema),
  primarySchoolId: z.string().uuid().optional(),
  
  // Education & Qualifications
  education: z.array(educationSchema).optional(),
  qualifications: qualificationsSchema.optional(),
  
  // Emergency Contact
  emergencyContact: emergencyContactSchema.optional(),
  
  // Notes
  notes: z.string().optional(),
  
  // Metadata
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  createdBy: z.string().optional(),
  updatedBy: z.string().optional(),
});

export type EnrollmentStaffResponseDto = z.infer<typeof enrollmentStaffResponseSchema>;

// ============================================
// Enrollment Staff List Response Schema
// ============================================

export const enrollmentStaffListResponseSchema = createPaginatedResponseSchema(enrollmentStaffResponseSchema);
export type EnrollmentStaffListResponseDto = z.infer<typeof enrollmentStaffListResponseSchema>;

// ============================================
// Parent/Guardian Schema (for enrollment contact)
// ============================================

export const childAssociationSchema = z.object({
  studentId: z.string().uuid(),
  relationship: z.enum(['mother', 'father', 'guardian', 'grandparent', 'other']),
  isPrimaryContact: z.boolean().default(false),
  hasPickupPermission: z.boolean().default(true),
  canAccessPortal: z.boolean().default(true),
});

export type ChildAssociationDto = z.infer<typeof childAssociationSchema>;

export const createParentSchema = z.object({
  // Personal Info
  firstName: z.string().min(2).max(50),
  lastName: z.string().min(2).max(50),
  middleName: z.string().max(50).optional(),
  preferredName: z.string().max(50).optional(),
  
  // Contact
  email: emailSchema,
  phone: z.string().max(20),
  alternatePhone: z.string().max(20).optional(),
  workPhone: z.string().max(20).optional(),
  preferredContactMethod: z.enum(['email', 'phone', 'text']).default('email'),
  
  // Address
  address: addressSchema.optional(),
  
  // Employment
  employer: z.string().max(200).optional(),
  occupation: z.string().max(100).optional(),
  
  // Children
  children: z.array(childAssociationSchema).min(1).max(20),
  
  // Portal Access
  createPortalAccount: z.boolean().default(true),
  
  // Notes
  notes: z.string().max(2000).optional(),
});

export type CreateParentDto = z.infer<typeof createParentSchema>;

// ============================================
// Update Parent Schema
// ============================================

export const updateParentSchema = createParentSchema.partial();

export type UpdateParentDto = z.infer<typeof updateParentSchema>;

// ============================================
// Parent Response Schema
// ============================================

export const parentResponseSchema = z.object({
  parentId: z.string().uuid(),
  tenantId: z.string(),
  userId: z.string().uuid().optional(),
  
  // Personal Info
  firstName: z.string(),
  lastName: z.string(),
  middleName: z.string().optional(),
  preferredName: z.string().optional(),
  fullName: z.string(),
  
  // Contact
  email: z.string(),
  phone: z.string(),
  alternatePhone: z.string().optional(),
  workPhone: z.string().optional(),
  preferredContactMethod: z.enum(['email', 'phone', 'text']),
  
  // Address
  address: addressSchema.optional(),
  
  // Employment
  employer: z.string().optional(),
  occupation: z.string().optional(),
  
  // Children
  children: z.array(z.object({
    studentId: z.string().uuid(),
    studentName: z.string().optional(),
    relationship: z.string(),
    isPrimaryContact: z.boolean(),
    hasPickupPermission: z.boolean(),
    canAccessPortal: z.boolean(),
  })),
  
  // Portal
  hasPortalAccess: z.boolean(),
  lastLoginAt: isoDateSchema.optional(),
  
  // Notes
  notes: z.string().optional(),
  
  // Metadata
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
});

export type ParentResponseDto = z.infer<typeof parentResponseSchema>;

// ============================================
// Parent List Response Schema
// ============================================

export const parentListResponseSchema = createPaginatedResponseSchema(parentResponseSchema);
export type ParentListResponseDto = z.infer<typeof parentListResponseSchema>;

// ============================================
// Create Enrollment Schema
// ============================================

export const createEnrollmentSchema = z.object({
  studentId: z.string().uuid(),
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  gradeLevel: z.string().min(1).max(10),
  
  enrollmentType: enrollmentTypeSchema.default('new'),
  enrollmentDate: dateSchema,
  expectedGraduationDate: dateSchema.optional(),
  
  // Previous School (for transfers)
  previousSchoolName: z.string().max(200).optional(),
  previousSchoolAddress: z.string().max(500).optional(),
  transferReason: z.string().max(500).optional(),
  /** ACAD-5.B10 (#1260.4) — the last grade passed at the previous school; a transfer-in only. */
  lastGradePassed: z.string().min(1).max(10).optional(),
  
  // Section
  sectionId: z.string().uuid().optional(),

  // Ed-Fi StudentSchoolAssociation aligned fields
  entryGradeLevelDescriptor: z.string().max(100).optional(),
  entryTypeDescriptor: z.string().max(100).optional(),
  enrollmentTypeDescriptor: z.string().max(100).optional(),
  residencyStatusDescriptor: z.string().max(200).optional(),
  primarySchool: z.boolean().default(true),
  fullTimeEquivalency: z.number().min(0).max(1).default(1.0),
  repeatGradeIndicator: z.boolean().default(false),
  calendarCode: z.string().max(100).optional(),

  // Additional Info
  notes: z.string().max(2000).optional(),
});

export type CreateEnrollmentDto = z.infer<typeof createEnrollmentSchema>;

// ============================================
// Update Enrollment Status Schema
// ============================================

export const updateEnrollmentStatusSchema = z.object({
  status: enrollmentStatusSchema,
  statusChangeDate: dateSchema.optional(),
  reason: z.string().max(500).optional(),
  notes: z.string().max(2000).optional(),
});

export type UpdateEnrollmentStatusDto = z.infer<typeof updateEnrollmentStatusSchema>;

// ============================================
// Transfer Enrollment Schema
// ============================================

export const transferEnrollmentSchema = z.object({
  newSchoolId: z.string().uuid(),
  effectiveDate: dateSchema,
  transferReason: z.string().max(500).optional(),
  notes: z.string().max(2000).optional(),
});

export type TransferEnrollmentDto = z.infer<typeof transferEnrollmentSchema>;

// ============================================
// Enrollment Response Schema
// ============================================

export const enrollmentResponseSchema = z.object({
  enrollmentId: z.string().uuid(),
  studentId: z.string().uuid(),
  studentName: z.string().optional(),
  schoolId: z.string().uuid(),
  schoolName: z.string().optional(),
  tenantId: z.string(),
  academicYearId: z.string().uuid(),
  academicYearName: z.string().optional(),
  
  gradeLevel: z.string(),
  enrollmentType: enrollmentTypeSchema,
  status: enrollmentStatusSchema,
  
  // Ed-Fi canonical date fields
  entryDate: dateSchema.optional(),          // Ed-Fi: StudentSchoolAssociation.entryDate
  exitWithdrawDate: dateSchema.optional(),   // Ed-Fi: StudentSchoolAssociation.exitWithdrawDate
  // Legacy date fields (kept for backward compat)
  enrollmentDate: dateSchema,
  withdrawalDate: dateSchema.optional(),
  expectedGraduationDate: dateSchema.optional(),
  actualGraduationDate: dateSchema.optional(),
  
  previousSchoolName: z.string().optional(),
  previousSchoolAddress: z.string().optional(),
  transferReason: z.string().optional(),
  lastGradePassed: z.string().optional(),
  /** ACAD-5.B07 — the student is a test record; this association is not counted or reported. */
  isTestRecord: z.boolean().optional(),
  
  sectionId: z.string().uuid().optional(),

  // Ed-Fi StudentSchoolAssociation aligned fields
  entryGradeLevelDescriptor: z.string().optional(),
  entryTypeDescriptor: z.string().optional(),
  enrollmentTypeDescriptor: z.string().optional(),
  residencyStatusDescriptor: z.string().optional(),
  primarySchool: z.boolean().optional(),
  fullTimeEquivalency: z.number().optional(),
  repeatGradeIndicator: z.boolean().optional(),
  calendarCode: z.string().optional(),
  exitWithdrawTypeDescriptor: z.string().optional(),
  /** ACAD-8.B09 — the transfer certificate issued on leaving. */
  transferCertificateNumber: z.string().optional(),
  transferCertificateIssueDate: dateSchema.optional(),
  /** Set on a leaving that asked for its certificate when the paper could not be made; the leaving stands. */
  transferCertificateError: z.string().optional(),

  notes: z.string().optional(),

  // Sprint D.2.7 — cross-year handoff fields.
  // `priorEnrollmentId` is set on AY2 provisional enrollments created by
  // D.2.6 commit; absent on AY1 originals + on the seed/import path.
  // `promotionDecision` is set on AY1 enrolments after D.2.6 commit
  // (write-once enforced at DDB layer via attribute_not_exists).
  priorEnrollmentId: z.string().uuid().optional(),
  promotionDecision: promotionDecisionSchema.optional(),

  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  createdBy: z.string().optional(),
  updatedBy: z.string().optional(),
});

export type EnrollmentResponseDto = z.infer<typeof enrollmentResponseSchema>;

// ============================================
// Enrollment List Response Schema
// ============================================

export const enrollmentListResponseSchema = createPaginatedResponseSchema(enrollmentResponseSchema);
export type EnrollmentListResponseDto = z.infer<typeof enrollmentListResponseSchema>;

// ============================================
// Filter Schemas
// ============================================

export const enrollmentStaffFilterSchema = z.object({
  schoolId: z.string().uuid().optional(),
  departmentId: z.string().uuid().optional(),
  roleType: enrollmentStaffRoleTypeSchema.optional(),
  employmentStatus: enrollmentEmploymentStatusSchema.optional(),
  employmentType: enrollmentEmploymentTypeSchema.optional(),
  searchTerm: z.string().max(100).optional(),
});

export type EnrollmentStaffFilterDto = z.infer<typeof enrollmentStaffFilterSchema>;

export const enrollmentFilterSchema = z.object({
  studentId: z.string().uuid().optional(),
  schoolId: z.string().uuid().optional(),
  academicYearId: z.string().uuid().optional(),
  gradeLevel: z.string().optional(),
  status: enrollmentStatusSchema.optional(),
  enrollmentType: enrollmentTypeSchema.optional(),
  searchTerm: z.string().max(100).optional(),
});

export type EnrollmentFilterDto = z.infer<typeof enrollmentFilterSchema>;

// ============================================
// Update Enrollment Schema
// ============================================

export const updateEnrollmentSchema = z.object({
  gradeLevel: z.string().min(1).max(10).optional(),
  sectionId: z.string().uuid().optional(),
  expectedGraduationDate: dateSchema.optional(),
  notes: z.string().max(2000).optional(),
});

export type UpdateEnrollmentDto = z.infer<typeof updateEnrollmentSchema>;

// ============================================
// Withdraw Student Schema
// ============================================

/**
 * ACAD-8.B09 (#1262.2) — the transfer certificate (TC) a school issues to a
 * leaver: its number (unique at the school) and issue date, recorded on the
 * ending StudentSchoolAssociation.
 */
export const transferCertificateSchema = z.object({
  /** Left out where the school issues certificates here: the server numbers and prints it. */
  transferCertificateNumber: z.string().trim().min(1).max(40).optional(),
  issueDate: dateSchema,
  /** Printed on a certificate the server issues. */
  conduct: z.string().trim().min(1).max(100).optional(),
  remarks: z.string().trim().min(1).max(500).optional(),
  /**
   * #1479 — with `acadTransferCertificateDues` on, a student whose account
   * owes money (or whose balance cannot be read) needs a school leader's
   * reason here; it is recorded in the audit row, never refused outright.
   */
  duesOverrideReason: z.string().trim().min(10).max(300).optional(),
});
export type TransferCertificateDto = z.infer<typeof transferCertificateSchema>;

export const withdrawStudentSchema = z.object({
  withdrawalDate: dateSchema,
  reason: z.string().max(500),
  notes: z.string().max(2000).optional(),
  lastDayAttended: dateSchema.optional(),
  exitCode: z.string().max(20).optional(),
  exitWithdrawTypeDescriptor: z.string().min(1, 'Exit type is required for Ed-Fi compliance').max(100),
  transferCertificate: transferCertificateSchema.optional(),
});

export type WithdrawStudentDto = z.infer<typeof withdrawStudentSchema>;

// ============================================
// Re-enroll a returning student (ACAD-5.B04, ADR-08)
// ============================================

/**
 * `POST /academics/schools/:schoolId/years/:yearId/students/:studentId/re-enroll`.
 * A student who left (withdrawn, transferred, graduated or inactive) gets a
 * new StudentSchoolAssociation for the year on the same Student record.
 */
export const reEnrollStudentSchema = z.object({
  gradeLevel: z.string().min(1).max(10),
  entryDate: dateSchema,
  enrollmentType: z.literal('returning').default('returning'),
  previousSchoolName: z.string().max(200).optional(),
  notes: z.string().max(2000).optional(),
});

export type ReEnrollStudentDto = z.infer<typeof reEnrollStudentSchema>;

/** Student statuses a re-enroll accepts: the student has left. */
export const RE_ENROLLABLE_STUDENT_STATUSES = ['withdrawn', 'transferred', 'graduated', 'inactive'] as const;

// ============================================
// Transfer Student Schema  
// ============================================

export const transferStudentSchema = z.object({
  newSchoolId: z.string().uuid(),
  effectiveDate: dateSchema,
  transferReason: z.string().max(500).optional(),
  /**
   * ACAD-5.B11 (#1262.1) — the exit type on the source association, a code,
   * alias or URI from the ExitWithdrawTypeDescriptor catalog. Defaults to a
   * transfer; `transferReason` is its note.
   */
  exitWithdrawTypeDescriptor: z.string().min(1).max(100).optional(),
  notes: z.string().max(2000).optional(),
  newGradeLevel: z.string().max(10).optional(),
  sendRecords: z.boolean().default(true),
  transferCertificate: transferCertificateSchema.optional(),
});

export type TransferStudentDto = z.infer<typeof transferStudentSchema>;

/**
 * ACAD-5.B11 (#1262.1) — `POST …/students/:studentId/no-show` takes an
 * optional body: an exit type from the ExitWithdrawTypeDescriptor catalog
 * (code, alias or URI) and a note. Without one the association records the
 * existing "No show" marker.
 */
export const markNoShowSchema = z.object({
  exitWithdrawTypeDescriptor: z.string().min(1).max(100).optional(),
  notes: z.string().max(500).optional(),
});

export type MarkNoShowDto = z.infer<typeof markNoShowSchema>;

// ============================================
// Enrollment Summary Schema
// ============================================

export const enrollmentSummarySchema = z.object({
  schoolId: z.string().uuid(),
  schoolName: z.string().optional(),
  academicYearId: z.string().uuid(),
  academicYearName: z.string().optional(),
  totalEnrolled: z.number().int().min(0),
  byGradeLevel: z.record(z.string(), z.number().int().min(0)),
  byStatus: z.record(z.string(), z.number().int().min(0)),
  recentEnrollments: z.number().int().min(0),
  recentWithdrawals: z.number().int().min(0),
  recentSince: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  attendanceRate: z.number().min(0).max(100).optional(),
});

export type EnrollmentSummaryDto = z.infer<typeof enrollmentSummarySchema>;

// ============================================
// Close Academic Year Schema
// ============================================

export const closeYearSchema = z.object({
  lastDayOfSchool: z.string().regex(
    /^\d{4}-\d{2}-\d{2}$/,
    'lastDayOfSchool must be in YYYY-MM-DD format',
  ),
});

export type CloseYearDto = z.infer<typeof closeYearSchema>;

// ============================================
// Movements read (ACAD-5.B12, ADR-11)
// ============================================

/** At most this many days between `from` and `to`, inclusive. */
export const MOVEMENTS_MAX_DAYS = 400;

/**
 * `GET /academics/schools/:schoolId/movements?from&to&limit&cursor` — who
 * joined and who left the school between two school-local dates (inclusive).
 */
export const movementsQuerySchema = z.object({
  from: dateSchema,
  to: dateSchema,
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});
export type MovementsQueryDto = z.infer<typeof movementsQuerySchema>;

/**
 * One movement. An entry is a StudentSchoolAssociation's `entryDate` with its
 * enrollment type; an exit is its `exitWithdrawDate` with the status it ended
 * in (withdrawn or transferred), the exit type as stored, the catalog code it
 * resolves to (or none) and the note. A year-end graduation is not a
 * movement; the enrollment summary counts it separately (CORE-12.B01).
 */
export const movementSchema = z.object({
  kind: z.enum(['entry', 'exit']),
  date: dateSchema,
  studentId: z.string().uuid(),
  studentName: z.string().optional(),
  gradeLevel: z.string(),
  academicYearId: z.string().uuid(),
  enrollmentId: z.string(),
  enrollmentType: enrollmentTypeSchema.optional(),
  previousSchoolName: z.string().optional(),
  exitStatus: z.enum(['withdrawn', 'transferred']).optional(),
  exitWithdrawTypeDescriptor: z.string().optional(),
  exitCode: z.string().optional(),
  note: z.string().optional(),
});
export type MovementDto = z.infer<typeof movementSchema>;

export const movementsResponseSchema = createPaginatedResponseSchema(movementSchema).extend({
  schoolId: z.string().uuid(),
  from: dateSchema,
  to: dateSchema,
  /** Entries and exits in the whole range, for the summary line. */
  counts: z.object({ entries: z.number().int().min(0), exits: z.number().int().min(0) }),
});
export type MovementsResponseDto = z.infer<typeof movementsResponseSchema>;
