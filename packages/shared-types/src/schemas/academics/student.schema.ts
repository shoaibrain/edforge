/**
 * Student Schemas - Academics Service
 * 
 * Zod schemas for student management DTOs.
 */

import { z } from 'zod';
import { STUDENT_DOCUMENT_TYPES } from './student-document.schema';
import {
  emailSchema,
  phoneSchema,
  addressSchema,
  isoDateSchema,
  dateSchema,
  createPaginatedResponseSchema,
} from '../common';
import { iemisStudentIdSchema } from '../../identity/iemis-codes';
import {
  sexDescriptorUriSchema,
  languageDescriptorUriSchema,
  disabilityDescriptorUriSchema,
  anyEdFiDescriptorUriSchema,
} from '../../ed-fi/descriptors/descriptor-uri-schema';

// ============================================
// Enums
// ============================================

export const genderSchema = z.enum(['male', 'female', 'other', 'prefer_not_to_say']);
export type Gender = z.infer<typeof genderSchema>;

export const studentStatusSchema = z.enum([
  'active',
  'inactive',
  'pending',
  'graduated',
  'transferred',
  'withdrawn',
  'suspended',
]);
export type StudentStatus = z.infer<typeof studentStatusSchema>;

export const guardianRelationshipSchema = z.enum([
  'mother',
  'father',
  'guardian',
  'grandparent',
  'sibling',
  'aunt',
  'uncle',
  'other',
  /** ACAD-6.B01 (#1261.1) — the adult a boarder's school deals with locally. */
  'local_guardian',
  'elder_sibling',
]);
export type GuardianRelationship = z.infer<typeof guardianRelationshipSchema>;

export const phoneTypeSchema = z.enum(['mobile', 'home', 'work']);
export type PhoneType = z.infer<typeof phoneTypeSchema>;

// ============================================
// Sprint 3 S3.1 — IEMIS / Ed-Fi demographic descriptors
// ============================================

/**
 * Nested shape for a student's disability entries. Supports the common case
 * (one disability descriptor) as well as IEMIS's multi-disability model
 * (a child may be recorded under more than one CEHRD category). `notes` is
 * free-form and visible only to authorized staff per the privacy model
 * (Sprint 13). Keep it short — it is NOT a medical record.
 */
export const studentDisabilitySchema = z
  .object({
    descriptor: disabilityDescriptorUriSchema,
    notes: z.string().max(500).optional(),
  })
  .strict();

export type StudentDisabilityDto = z.infer<typeof studentDisabilitySchema>;

/**
 * The patchable subset of the Student schema that contains only Ed-Fi
 * descriptors. Used by `PATCH /students/:id/descriptors` (S3.7) so the
 * endpoint never accidentally clobbers an unrelated field.
 *
 * `ethnicityDescriptor` is validated only at the URI-shape level in Sprint 3
 * because the ethnicity / caste catalog lands in Sprint 6. The schema will
 * tighten to `ethnicityDescriptorUriSchema` (catalog-existence check) then.
 */
export const studentDescriptorPatchSchema = z
  .object({
    sexDescriptor: sexDescriptorUriSchema.optional(),
    languageDescriptor: languageDescriptorUriSchema.optional(),
    motherTongueDescriptor: languageDescriptorUriSchema.optional(),
    disabilities: z.array(studentDisabilitySchema).max(8).optional(),
    ethnicityDescriptor: anyEdFiDescriptorUriSchema.optional(),
    isTransferred: z.boolean().optional(),
    belowPovertyLine: z.boolean().optional(),
    scholarshipCategory: z.string().max(80).optional(),
    // Sprint E.0.3 — CEHRD Flash II amount field (optional; harmless if
    // IEMIS portal accepts only category)
    scholarshipAmountNpr: z.number().min(0).max(10_000_000).optional(),
    // Sprint E.0.1 — CEHRD Flash I Grade 1 ECED entrant flag
    hasEcedExperience: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) => !(v.scholarshipCategory && v.belowPovertyLine === false),
    {
      message:
        'scholarshipCategory only applies when belowPovertyLine is true; set belowPovertyLine=true first',
      path: ['scholarshipCategory'],
    },
  )
  .refine(
    (v) => !(v.scholarshipAmountNpr !== undefined && v.belowPovertyLine === false),
    {
      message:
        'scholarshipAmountNpr only applies when belowPovertyLine is true; set belowPovertyLine=true first',
      path: ['scholarshipAmountNpr'],
    },
  );

export type StudentDescriptorPatchDto = z.infer<typeof studentDescriptorPatchSchema>;

// ============================================
// Guardian Schema
// ============================================

export const guardianSchema = z.object({
  guardianId: z.string().uuid().optional(),
  relationship: guardianRelationshipSchema,
  firstName: z.string().min(1).max(50),
  lastName: z.string().min(1).max(50),
  email: emailSchema.optional(),
  phone: z.string().max(20).optional(),
  phoneType: phoneTypeSchema.optional(),
  alternatePhone: z.string().max(20).optional(),
  isPrimary: z.boolean().default(false),
  hasPortalAccess: z.boolean().default(false),
  canPickup: z.boolean().default(true),
  address: addressSchema.optional(),
  employer: z.string().max(100).optional(),
  occupation: z.string().max(100).optional(),
  /**
   * CORE-11.B07 (POL-12) — a custody or no-contact restriction: this
   * guardian's contact details are hidden from other guardians and from
   * portal views. Staff still see them.
   */
  contactRestricted: z.boolean().optional(),
  /**
   * ACAD-6.B01 (#1261.1) — roles beside `isPrimary`. Ed-Fi
   * StudentContactAssociation `legalGuardian` and `emergencyContactStatus`;
   * `isLocalGuardian` marks the adult responsible for a boarder near the
   * school. When no guardian of the student is marked `isEmergencyContact`,
   * responses report the primary guardian as the emergency contact.
   */
  isLegalGuardian: z.boolean().optional(),
  isLocalGuardian: z.boolean().optional(),
  isEmergencyContact: z.boolean().optional(),
  /**
   * #1625 — the Ed-Fi Contact this row projects. The server stamps it; a
   * client sends it on a new guardian only to link an existing Contact (a
   * sibling's parent) instead of creating a new one.
   */
  contactId: z.string().uuid().optional(),
});

export type GuardianDto = z.infer<typeof guardianSchema>;

/**
 * Whether a guardian's portal account is really linked (Platform Core S5,
 * CORE-5.B02, GP-07): `linked` — the account exists and the link row is
 * written; `invited` — provisioning is under way; `missing` — no link (the
 * guardian cannot see the child); `failed` — provisioning failed, with
 * `linkFailureCode`. The server sets it; `hasPortalAccess` on a response is
 * derived from it (5.B09). No account id is exposed.
 */
export const guardianLinkStatusSchema = z.enum(['linked', 'invited', 'missing', 'failed']);
export type GuardianLinkStatus = z.infer<typeof guardianLinkStatusSchema>;

/** A guardian as a response carries it: the input fields plus the server-set link status. */
export const guardianResponseSchema = guardianSchema.extend({
  linkStatus: guardianLinkStatusSchema.optional(),
  linkFailureCode: z.string().optional(),
  /** ACAD-6.B02 — set when this guardian is linked with siblings' guardians as one person (`shared-contact.schema`). */
  contactUniqueId: z.string().optional(),
});
export type GuardianResponseDto = z.infer<typeof guardianResponseSchema>;

/** POST /academics/students/:id/guardians/:guardianId/repair-link (CORE-5.B11), and a provisioning job's result (CORE-5.B08). */
export const guardianLinkResultSchema = z.object({
  guardianId: z.string(),
  linkStatus: guardianLinkStatusSchema,
  linkFailureCode: z.string().optional(),
  /** Whether an existing account was linked rather than a new one invited. */
  reused: z.boolean().optional(),
});
export type GuardianLinkResultDto = z.infer<typeof guardianLinkResultSchema>;

// ============================================
// Emergency Contact Schema
// ============================================

export const emergencyContactSchema = z.object({
  name: z.string().min(1).max(100),
  relationship: z.string().min(1).max(50),
  phone: z.string().max(20),
  alternatePhone: z.string().max(20).optional(),
  priority: z.number().int().min(1).max(5).default(1),
});

export type EmergencyContactDto = z.infer<typeof emergencyContactSchema>;

// ============================================
// Medical Info Schema
// ============================================

export const medicalInfoSchema = z.object({
  allergies: z.array(z.string().max(100)).optional(),
  medications: z.array(z.string().max(100)).optional(),
  conditions: z.array(z.string().max(100)).optional(),
  dietaryRestrictions: z.array(z.string().max(100)).optional(),
  bloodType: z.string().max(10).optional(),
  notes: z.string().max(1000).optional(),
  physicianName: z.string().max(100).optional(),
  physicianPhone: z.string().max(20).optional(),
  insuranceProvider: z.string().max(100).optional(),
  insurancePolicyNumber: z.string().max(50).optional(),
  hasIEP: z.boolean().optional(),
  has504Plan: z.boolean().optional(),
});

export type MedicalInfoDto = z.infer<typeof medicalInfoSchema>;

// ============================================
// Student Contact Info Schema
// ============================================

export const studentContactInfoSchema = z.object({
  email: emailSchema.optional(),
  phone: z.string().max(20).optional(),
  phoneType: phoneTypeSchema.optional(),
  address: addressSchema.optional(),
  mailingAddress: addressSchema.optional(),
  useMailingAddress: z.boolean().optional(),
});

export type StudentContactInfoDto = z.infer<typeof studentContactInfoSchema>;

// ============================================
// Create Student Schema
// ============================================

/** ACAD-5.B10 — whether the student lives at the school (boarder) or goes home each day. */
export const STUDENT_RESIDENCIES = ['day_scholar', 'boarder'] as const;
export const studentResidencySchema = z.enum(STUDENT_RESIDENCIES);
export type StudentResidency = z.infer<typeof studentResidencySchema>;

export const createStudentSchema = z.object({
  // Basic Info
  firstName: z.string().min(2).max(50),
  lastName: z.string().min(2).max(50),
  middleName: z.string().max(50).optional(),
  preferredName: z.string().max(50).optional(),
  suffix: z.string().max(10).optional(),
  dateOfBirth: dateSchema,
  gender: genderSchema,

  // School Info
  schoolId: z.string().uuid(),
  currentGradeLevel: z.string().min(1).max(10),
  studentNumber: z.string().max(20).optional(),
  stateStudentId: z.string().max(30).optional(),
  /**
   * External government/EMIS student ID (e.g. Nepal IEMIS 16-digit ID).
   * Required for PABSON tenants (enforced at service layer since archetype
   * lookup is not in Zod scope). Unique per tenant (see GSI7).
   *
   * Format enforced by `iemisStudentIdSchema` (S1.1): exactly 16 digits,
   * leading zeros preserved — CEHRD treats `0012…` as a distinct ID from
   * `12…` so silent trimming would corrupt data. Tightened 2026-04-23
   * from loose `z.string().min(1).max(64)`; malformed IDs previously
   * landed in DDB and blocked downstream import dedup (GSI7) from
   * matching against the CEHRD portal.
   */
  emisStudentId: iemisStudentIdSchema.optional(),
  
  // Contact Info
  contactInfo: studentContactInfoSchema.optional(),
  
  // Family
  guardians: z.array(guardianSchema).min(1).max(10).optional(),
  emergencyContacts: z.array(emergencyContactSchema).max(5).optional(),
  
  // Health
  medicalInfo: medicalInfoSchema.optional(),
  
  // Programs & Accommodations
  specialPrograms: z.array(z.string().max(100)).optional(),
  accommodations: z.array(z.string().max(200)).optional(),
  
  // Demographics (legacy free-form — kept for backwards compatibility with
  // every pre-Sprint-3 caller; new code should use the descriptor fields below)
  ethnicity: z.string().max(50).optional(),
  primaryLanguage: z.string().max(50).optional(),
  homeLanguage: z.string().max(50).optional(),
  countryOfBirth: z.string().max(100).optional(),

  // Sprint 3 S3.1 — Ed-Fi descriptor fields (IEMIS demographic columns).
  // All optional and additive; `deriveDescriptorsFromLegacy()` can backfill
  // from `gender` / `primaryLanguage` for pre-existing rows.
  sexDescriptor: sexDescriptorUriSchema.optional(),
  languageDescriptor: languageDescriptorUriSchema.optional(),
  motherTongueDescriptor: languageDescriptorUriSchema.optional(),
  disabilities: z.array(studentDisabilitySchema).max(8).optional(),
  // Ethnicity catalog lands in Sprint 6; validated at URI shape only for now.
  ethnicityDescriptor: anyEdFiDescriptorUriSchema.optional(),
  isTransferred: z.boolean().optional(),
  belowPovertyLine: z.boolean().optional(),
  scholarshipCategory: z.string().max(80).optional(),
  // Sprint E.0.3 — CEHRD Flash II amount field
  scholarshipAmountNpr: z.number().min(0).max(10_000_000).optional(),
  // Sprint E.0.1 — CEHRD Flash I Grade 1 ECED entrant flag
  hasEcedExperience: z.boolean().optional(),

  // Enrollment
  enrollmentDate: dateSchema.optional(),
  previousSchool: z.string().max(200).optional(),

  // ACAD-5.B10 (#1260.2, .3) — what a front desk records and official
  // returns ask for. `residency` is boarding, not Ed-Fi ResidencyStatus (on
  // the enrollment); the transport route is free text until routes exist.
  residency: studentResidencySchema.optional(),
  transportRouteId: z.string().min(1).max(100).optional(),
  fatherName: z.string().min(1).max(200).optional(),
  motherName: z.string().min(1).max(200).optional(),

  // Notes
  notes: z.string().max(2000).optional(),
});

export type CreateStudentDto = z.infer<typeof createStudentSchema>;

// ============================================
// Update Student Schema
// ============================================

export const updateStudentSchema = createStudentSchema.partial().omit({
  schoolId: true,
}).extend({
  /** Required when a TenantAdmin replaces an emisStudentId that is already set; recorded in the academic audit row. */
  emisStudentIdCorrectionReason: z.string().trim().min(1).max(500).optional(),
  /** The `version` the page read. A record changed since then is refused (409 VERSION_CONFLICT). */
  expectedVersion: z.number().int().min(0).optional(),
});

export type UpdateStudentDto = z.infer<typeof updateStudentSchema>;

// ============================================
// Student Response Schema
// ============================================

export const studentResponseSchema = z.object({
  /** Changes with every write; send it back as `expectedVersion` on an update. */
  version: z.number().int().optional(),
  studentId: z.string().uuid(),
  schoolId: z.string().uuid(),
  tenantId: z.string(),
  
  // Basic Info
  firstName: z.string(),
  lastName: z.string(),
  middleName: z.string().optional(),
  preferredName: z.string().optional(),
  suffix: z.string().optional(),
  fullName: z.string(),
  dateOfBirth: dateSchema,
  gender: genderSchema,
  
  // Identifiers
  studentNumber: z.string().optional(),
  stateStudentId: z.string().optional(),
  emisStudentId: z.string().optional(),
  
  // School Info
  currentGradeLevel: z.string(),
  status: studentStatusSchema,
  
  // Contact Info
  contactInfo: studentContactInfoSchema.optional(),
  
  // Family
  guardians: z.array(guardianResponseSchema).optional(),
  emergencyContacts: z.array(emergencyContactSchema).optional(),
  
  // Health
  /** Keys left out of this copy because the caller may not see them; empty when nothing was. */
  withheldFields: z.array(z.string()).optional(),
  /** Update replies only: fields the request sent that the caller may not write, so were not saved. Names, never values. */
  notSavedFields: z.array(z.string()).optional(),
  /** When the health details last changed; absent when no such change is on record. */
  healthDetailsUpdated: z.object({ at: z.string(), byName: z.string().optional() }).optional(),
  medicalInfo: medicalInfoSchema.optional(),
  
  // Programs
  specialPrograms: z.array(z.string()).optional(),
  accommodations: z.array(z.string()).optional(),
  
  // Demographics (legacy)
  ethnicity: z.string().optional(),
  primaryLanguage: z.string().optional(),
  homeLanguage: z.string().optional(),
  countryOfBirth: z.string().optional(),

  // Sprint 3 S3.1 — Ed-Fi descriptor fields
  sexDescriptor: z.string().optional(),
  languageDescriptor: z.string().optional(),
  motherTongueDescriptor: z.string().optional(),
  disabilities: z.array(studentDisabilitySchema).optional(),
  ethnicityDescriptor: z.string().optional(),
  isTransferred: z.boolean().optional(),
  belowPovertyLine: z.boolean().optional(),
  scholarshipCategory: z.string().optional(),
  // Sprint E.0.3 — CEHRD Flash II amount field
  scholarshipAmountNpr: z.number().optional(),
  // Sprint E.0.1 — CEHRD Flash I Grade 1 ECED entrant flag
  hasEcedExperience: z.boolean().optional(),

  // Enrollment
  enrollmentDate: dateSchema.optional(),
  /** Flag `acadStudentEntrySource`, staff readers: how this year's enrollment began. */
  entrySource: z.enum(['admission', 'transfer', 'import']).optional(),
  previousSchool: z.string().optional(),

  // ACAD-5.B10
  residency: studentResidencySchema.optional(),
  transportRouteId: z.string().optional(),
  fatherName: z.string().optional(),
  motherName: z.string().optional(),

  /** CORE-11.B06 — whether the student has a portal login. No account id is exposed. */
  hasLogin: z.boolean().optional(),
  /** ACAD-5.B06 — set on a record merged into another; read that record instead. */
  mergedIntoStudentId: z.string().uuid().optional(),
  /** ACAD-5.B07 — a test or sample record, left out of counts and official reporting. */
  isTestRecord: z.boolean().optional(),

  // Notes
  notes: z.string().optional(),
  
  // Metadata
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  createdBy: z.string().optional(),
  updatedBy: z.string().optional(),
});

export type StudentResponseDto = z.infer<typeof studentResponseSchema>;

// ============================================
// Slim list-item schemas (D-1 — PII minimization)
// ============================================

/**
 * Guardian shape for the LIST endpoint. The roster only renders the summary
 * (name, relationship, portal/pickup), so guardian PII — email, phone(s),
 * address, employer, occupation — is intentionally dropped from the list
 * payload. The single-student GET (`studentResponseSchema`) keeps the full
 * `guardianSchema`. NOTE: responses are not Zod-parsed on the wire, so the
 * mapper must drop these fields too — the schema documents the contract.
 */
export const guardianListItemSchema = guardianResponseSchema.omit({
  email: true,
  phone: true,
  phoneType: true,
  alternatePhone: true,
  address: true,
  employer: true,
  occupation: true,
}).extend({
  /**
   * ACAD-5.B02 (#1257.6) — whether a phone or alternate phone (at least 7
   * digits) is on record. Not the number. Left out for a contact-restricted
   * guardian when a portal reader other than that guardian lists the student.
   */
  hasPhone: z.boolean().optional(),
});
export type GuardianListItemDto = z.infer<typeof guardianListItemSchema>;

export const STUDENT_LIST_INCLUDES = ['sections', 'attendanceRate', 'documents', 'classSection'] as const;
export const studentListIncludeSchema = z.enum(STUDENT_LIST_INCLUDES);
export type StudentListInclude = z.infer<typeof studentListIncludeSchema>;

/** Classroom summary attached to a student list item when `?include=sections`. */
export const studentListSectionSchema = z.object({
  sectionId: z.string().uuid(),
  sectionName: z.string(),
  sectionNumber: z.string(),
  courseId: z.string().uuid().optional(),
});
export type StudentListSectionDto = z.infer<typeof studentListSectionSchema>;

/** Attendance rate summary attached to a student list item when `?include=attendanceRate`. */
export const studentListAttendanceRateSchema = z.object({
  studentId: z.string().uuid(),
  presentDays: z.number().min(0),
  recordedDays: z.number().int().min(0),
  /**
   * Attended ÷ recorded school days (the marked rate), over the days the student
   * was expected at school. Null when nothing is recorded. Same meaning as
   * `markedRate`; kept for existing readers.
   */
  rate: z.number().min(0).max(100).nullable(),
  /** #1673 — school days inside the student's enrollment span, through the window end. Absent when the calendar or enrollments cannot be read. */
  expectedDays: z.number().int().min(0).optional(),
  /** #1673 — policy-weighted attended days (half day 0.5), one decimal. */
  attendedDays: z.number().min(0).optional(),
  /** #1673 — attended ÷ expected days; unmarked days count as not attended. Null with no expected days. */
  expectedRate: z.number().min(0).max(100).nullable().optional(),
  /** #1673 — attended ÷ recorded days. The headline for one student: unmarked days are unknown, not absences. */
  markedRate: z.number().min(0).max(100).nullable().optional(),
  /** #1673 — recorded ÷ expected days: how much of the student's school time has a mark. Show beside the rate. */
  coveragePct: z.number().min(0).max(100).nullable().optional(),
});
export type StudentListAttendanceRateDto = z.infer<typeof studentListAttendanceRateSchema>;

/**
 * Student shape for the LIST endpoint — identical to the single-student
 * response except guardians carry no PII (see `guardianListItemSchema`).
 * Optional `sections` and `attendanceRate` fields are populated only when
 * requested via `?include=sections` / `?include=attendanceRate`.
 */
export const studentListItemSchema = studentResponseSchema
  .omit({ guardians: true })
  .extend({
    guardians: z.array(guardianListItemSchema).optional(),
    sections: z.array(studentListSectionSchema).optional(),
    attendanceRate: studentListAttendanceRateSchema.optional(),
    /**
     * #1846 — with `?include=documents`: the kinds of document the student has
     * on file (uploaded and not refused by the scan, not removed), only the
     * kinds the caller's role may read. What is missing is the school's list
     * minus these.
     */
    documentTypes: z.array(z.enum(STUDENT_DOCUMENT_TYPES)).optional(),
    /**
     * #1612 — with `?include=classSection` (flag `acadStudentClassSection`):
     * the class section letter for the year ("A" in "Grade 8 A"), from the
     * register classroom, else the letter most of the student's classrooms
     * share. Left out when there is none or two letters tie. Needs only
     * `students:view`.
     */
    classSection: z.string().optional(),
    /**
     * Flag `acadStudentListPhone`, staff readers only: the phone of the
     * primary guardian (else the first) not marked contactRestricted, in full
     * for office and leadership roles and masked to its last three digits for
     * the rest. Left out when there is no such guardian or they have no phone.
     */
    guardianPhone: z.string().optional(),
    /** Set when `guardianPhone` is masked. */
    guardianPhoneMasked: z.literal(true).optional(),
    /** Whose `guardianPhone` it is: that guardian's full name. Sent only with the phone. */
    guardianName: z.string().optional(),
    /** That guardian's relationship to the student. Sent only with the phone. */
    guardianRelationship: guardianRelationshipSchema.optional(),
  });
export type StudentListItemDto = z.infer<typeof studentListItemSchema>;

/** Fields POL-13 keeps off a student list for roles without `students:medical` (CORE-2.B00/B03). */
export const STUDENT_SENSITIVE_LIST_FIELDS = ['medicalInfo', 'healthDetailsUpdated', 'disabilities', 'accommodations', 'specialPrograms', 'notes'] as const;

/**
 * The list item a Teacher (or any role without `students:medical`) receives:
 * the list item without medical, disability, programme and notes fields.
 */
export const studentListItemLimitedSchema = studentListItemSchema.omit({
  healthDetailsUpdated: true,
  medicalInfo: true,
  disabilities: true,
  accommodations: true,
  specialPrograms: true,
  notes: true,
});
export type StudentListItemLimitedDto = z.infer<typeof studentListItemLimitedSchema>;

// ============================================
// Student List Response Schema
// ============================================

export const studentListResponseSchema = createPaginatedResponseSchema(studentListItemSchema);
export type StudentListResponseDto = z.infer<typeof studentListResponseSchema>;

/**
 * ACAD-5.B01 — `GET /academics/students?sort=`. The whole filtered roster is
 * ordered before it is paged: `name` is surname, given name, then id; `grade`
 * follows the grade order (unknown codes last), then name; `enrollmentDate`
 * is oldest first (none last), then name. A sorted or `total=true` list
 * carries `total`, and its cursor is valid only for the same sort and filters.
 */
export const STUDENT_LIST_SORTS = ['name', 'grade', 'enrollmentDate'] as const;
export const studentListSortSchema = z.enum(STUDENT_LIST_SORTS);
export type StudentListSort = z.infer<typeof studentListSortSchema>;

// ============================================
// Duplicate check and candidates (ACAD-5.B05, ADR-08)
// ============================================

export const STUDENT_MATCH_REASONS = ['name_dob_exact', 'name_dob_similar', 'surname_dob', 'name_phone', 'guardian_phone'] as const;
export const studentMatchReasonSchema = z.enum(STUDENT_MATCH_REASONS);
export const studentMatchConfidenceSchema = z.enum(['high', 'medium', 'low']);

/**
 * `POST /academics/students/check-duplicate`. `guardianPhones` are the
 * incoming child's guardian phones in any format; a matching phone only
 * corroborates a name match (siblings share phones).
 */
export const studentDuplicateCheckSchema = z.object({
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
  dateOfBirth: dateSchema,
  schoolId: z.string().uuid(),
  guardianPhones: z.array(z.string().max(30)).max(10).optional(),
});
export type StudentDuplicateCheckDto = z.infer<typeof studentDuplicateCheckSchema>;

/**
 * One masked match (CORE-3.B03): the record to open, never another
 * student's details. Students who left are included, with their status and
 * the calendar year of their last exit from the school.
 */
export const studentDuplicateMatchSchema = z.object({
  studentId: z.string().uuid(),
  firstName: z.string(),
  lastName: z.string(),
  dateOfBirth: dateSchema,
  confidence: studentMatchConfidenceSchema,
  matchReasons: z.array(z.string()),
  reasonCodes: z.array(studentMatchReasonSchema),
  status: studentStatusSchema,
  exitYear: z.string().regex(/^\d{4}$/).optional(),
});
export type StudentDuplicateMatchDto = z.infer<typeof studentDuplicateMatchSchema>;

export const studentDuplicateCheckResponseSchema = z.object({
  hasDuplicates: z.boolean(),
  matches: z.array(studentDuplicateMatchSchema),
});
export type StudentDuplicateCheckResponseDto = z.infer<typeof studentDuplicateCheckResponseSchema>;

/** A student in a candidates group: the school's own roster, so names are not masked. */
export const duplicateCandidateStudentSchema = z.object({
  studentId: z.string().uuid(),
  firstName: z.string(),
  lastName: z.string(),
  studentNumber: z.string().optional(),
  dateOfBirth: dateSchema,
  currentGradeLevel: z.string(),
  status: studentStatusSchema,
});

/**
 * `GET /academics/students/duplicate-candidates?schoolId=` — records that may
 * be the same child, grouped (a group is every record linked by a high or
 * medium match), with each matching pair and its reasons. Strongest first.
 */
export const duplicateCandidateGroupSchema = z.object({
  confidence: z.enum(['high', 'medium']),
  students: z.array(duplicateCandidateStudentSchema).min(2),
  pairs: z.array(z.object({
    studentIds: z.tuple([z.string().uuid(), z.string().uuid()]),
    confidence: z.enum(['high', 'medium']),
    reasonCodes: z.array(studentMatchReasonSchema),
  })).min(1),
});
export type DuplicateCandidateGroupDto = z.infer<typeof duplicateCandidateGroupSchema>;

export const duplicateCandidatesResponseSchema = createPaginatedResponseSchema(duplicateCandidateGroupSchema);
export type DuplicateCandidatesResponseDto = z.infer<typeof duplicateCandidatesResponseSchema>;

// ============================================
// Merge two records of one child (ACAD-5.B06)
// ============================================

/**
 * `POST /academics/students/:id/merge` — `:id` survives. The duplicate's
 * associations, section memberships, grades, attendance, exam scores and
 * family membership move to the survivor, its guardians are added where
 * missing, and the duplicate is left `inactive` with `mergedIntoStudentId`.
 * `dryRun` reports what would move and writes nothing.
 */
export const studentMergeSchema = z.object({
  schoolId: z.string().uuid(),
  duplicateStudentId: z.string().uuid(),
  reason: z.string().min(1).max(500).optional(),
  dryRun: z.boolean().optional(),
});
export type StudentMergeDto = z.infer<typeof studentMergeSchema>;

export const studentMergeResultSchema = z.object({
  survivorStudentId: z.string().uuid(),
  duplicateStudentId: z.string().uuid(),
  dryRun: z.boolean(),
  /** Rows moved (or that would move), by entity type. */
  moved: z.record(z.string(), z.number().int().min(0)),
  guardiansAdded: z.number().int().min(0),
  survivorStatus: studentStatusSchema,
});
export type StudentMergeResultDto = z.infer<typeof studentMergeResultSchema>;

// ============================================
// Test records (ACAD-5.B07, POL-A6 recommended default)
// ============================================

/**
 * `PUT /academics/students/:id/test-record` — a school leader marks (or
 * unmarks) a test or sample record. A marked student and their
 * StudentSchoolAssociations are left out of the enrolled counts and the
 * official reporting snapshot. A test record is its own state, separate from
 * archived courses and from real history (withdrawn, graduated, transferred).
 */
export const studentTestRecordSchema = z.object({
  schoolId: z.string().uuid(),
  isTestRecord: z.boolean(),
  reason: z.string().min(1).max(500).optional(),
});
export type StudentTestRecordDto = z.infer<typeof studentTestRecordSchema>;

// ============================================
// Student Search/Filter Schema
// ============================================

export const studentFilterSchema = z.object({
  schoolId: z.string().uuid().optional(),
  gradeLevel: z.string().optional(),
  status: studentStatusSchema.optional(),
  searchTerm: z.string().max(100).optional(),
  enrollmentDateFrom: dateSchema.optional(),
  enrollmentDateTo: dateSchema.optional(),
  hasIEP: z.boolean().optional(),
  has504Plan: z.boolean().optional(),
});

export type StudentFilterDto = z.infer<typeof studentFilterSchema>;

// ============================================
// Student Profile Response Schema (Extended)
// ============================================

export const studentProfileResponseSchema = studentResponseSchema.extend({
  // Enrollment History
  currentEnrollment: z.object({
    enrollmentId: z.string().uuid(),
    academicYearId: z.string().uuid(),
    academicYearName: z.string().optional(),
    gradeLevel: z.string(),
    enrollmentDate: dateSchema,
    status: z.string(),
  }).optional(),
  
  enrollmentHistory: z.array(z.object({
    enrollmentId: z.string().uuid(),
    academicYearId: z.string().uuid(),
    academicYearName: z.string().optional(),
    gradeLevel: z.string(),
    schoolId: z.string().uuid(),
    schoolName: z.string().optional(),
    enrollmentDate: dateSchema,
    withdrawalDate: dateSchema.optional(),
    status: z.string(),
  })).optional(),
  
  // Attendance Summary
  attendanceSummary: z.object({
    totalDays: z.number().int().min(0),
    present: z.number().int().min(0),
    absent: z.number().int().min(0),
    late: z.number().int().min(0),
    excused: z.number().int().min(0),
    attendanceRate: z.number().min(0).max(100).nullable(),
  }).optional(),
  
  // Academic Performance (optional summary)
  academicSummary: z.object({
    gpa: z.number().min(0).max(5).optional(),
    currentCourses: z.number().int().min(0).optional(),
    completedCredits: z.number().min(0).optional(),
  }).optional(),
  
  // Classrooms
  classrooms: z.array(z.object({
    classroomId: z.string().uuid(),
    name: z.string(),
    subject: z.string().optional(),
    teacherName: z.string().optional(),
  })).optional(),
});

export type StudentProfileResponseDto = z.infer<typeof studentProfileResponseSchema>;
