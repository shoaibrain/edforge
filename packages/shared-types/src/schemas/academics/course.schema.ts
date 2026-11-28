/**
 * Course Schemas - Academics Service
 *
 * Zod schemas for course catalog management DTOs.
 * Aligned with Ed-Fi CourseOffering and Course data models.
 *
 * Ed-Fi References:
 * - Course: Represents a course catalog entry
 * - CourseOffering: A specific offering of a course during an academic session
 * - CourseCode: Unique identifier for the course
 */

import { z } from 'zod';
import {
  isoDateSchema,
  createPaginatedResponseSchema,
} from '../common';
import { academicSubjectSchema } from '../../descriptors/academic-subject';
import { curriculumRefSchema } from '../archetype-defaults.schema';

// ============================================
// Enums (aligned with Ed-Fi AcademicSubjectDescriptor)
// ============================================

/**
 * Course subject area - aligned with Ed-Fi AcademicSubjectDescriptor.
 * Named `courseSubjectAreaSchema` to avoid collision with
 * `courseSubjectAreaSchema` in classroom.schema.ts (which uses different values).
 * This is the Ed-Fi canonical set.
 * @see https://api.ed-fi.org/v7.1/docs/swagger/index.html
 */
export const courseSubjectAreaSchema = z.enum([
  'mathematics',
  'english_language_arts',
  'science',
  'social_studies',
  'world_languages',
  'arts',
  'physical_education',
  'technology',
  'business',
  'vocational',
  'other',
]);
export type CourseSubjectArea = z.infer<typeof courseSubjectAreaSchema>;

/**
 * Course type classification - aligned with Ed-Fi CourseLevelCharacteristicDescriptor.
 * The level characteristic is honors, ap, ib, remedial, dual_enrollment,
 * vocational. `required`, `elective` and `enrichment` are legacy requirement
 * values kept for existing rows and clients; the requirement itself is
 * `requirement` (ACAD-2.B05).
 */
export const courseTypeSchema = z.enum([
  'required',
  'elective',
  'enrichment',
  'remedial',
  'honors',
  'ap',
  'ib',
  'dual_enrollment',
  'vocational',
]);
export type CourseType = z.infer<typeof courseTypeSchema>;

/**
 * Whether pupils must take the course (#1254.2): compulsory, optional (a
 * choice, Optional I/II in Grades 9–10 for PABSON) or school-added. Labels
 * come from the archetype curriculum (`requirementLabels`).
 */
export const courseRequirementSchema = z.enum(['compulsory', 'optional', 'school_added']);
export type CourseRequirement = z.infer<typeof courseRequirementSchema>;

const OPTIONAL_SUBJECTS = new Set(['optional_mathematics', 'optional_computer_science', 'optional_economics', 'accounting']);
const SCHOOL_ADDED_SUBJECTS = new Set(['general_knowledge', 'moral_education', 'computer_science']);

function wholeGrade(code: string): number | null {
  const trimmed = code.trim();
  if (!/^\d{1,2}$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return n >= 1 && n <= 12 ? n : null;
}

/**
 * The requirement of a course that does not store one, as the tenant UI
 * derives it: an optional subject taught only below Grade 9 is school-added,
 * other optional subjects are optional, school-added subjects (General
 * Knowledge, Moral Education, Computer Science) are school-added, elective and enrichment course types
 * are optional, and everything else is compulsory.
 */
export function deriveCourseRequirement(course: {
  academicSubject?: string | null;
  courseType?: string | null;
  gradeLevels?: readonly string[] | null;
}): CourseRequirement {
  if (OPTIONAL_SUBJECTS.has(course.academicSubject ?? '')) {
    const grades = (course.gradeLevels ?? []).map(wholeGrade).filter((n): n is number => n !== null);
    return grades.length > 0 && grades.every((n) => n < 9) ? 'school_added' : 'optional';
  }
  if (SCHOOL_ADDED_SUBJECTS.has(course.academicSubject ?? '')) return 'school_added';
  if (course.courseType === 'elective' || course.courseType === 'enrichment') return 'optional';
  return 'compulsory';
}

/**
 * Credit type - aligned with Ed-Fi CourseLevelCharacteristicDescriptor
 */
export const creditTypeSchema = z.enum([
  'academic',
  'elective',
  'honors',
  'ap',
  'ib',
  'dual_enrollment',
]);
export type CreditType = z.infer<typeof creditTypeSchema>;

/**
 * Course duration type - aligned with Ed-Fi AcademicTermDescriptor
 */
export const courseDurationSchema = z.enum([
  'semester',
  'year',
  'quarter',
  'trimester',
]);
export type CourseDuration = z.infer<typeof courseDurationSchema>;

// ============================================
// Course Standard Schema (Ed-Fi LearningStandard alignment)
// ============================================

export const courseStandardSchema = z.object({
  standardId: z.string().min(1).max(50),
  standardCode: z.string().min(1).max(60),
  standardName: z.string().min(1).max(255),
  framework: z.string().min(1).max(100), // e.g., 'Common Core', 'NGSS', 'State Standard'
});
export type CourseStandardDto = z.infer<typeof courseStandardSchema>;

// ============================================
// Course Material Schema
// ============================================

export const courseMaterialSchema = z.object({
  materialId: z.string().uuid().optional(),
  type: z.enum(['textbook', 'workbook', 'digital', 'other']),
  title: z.string().min(1).max(255),
  author: z.string().max(255).optional(),
  publisher: z.string().max(255).optional(),
  isbn: z.string().max(17).optional(), // ISBN-13 max length
  edition: z.string().max(50).optional(),
  isRequired: z.boolean().default(true),
});
export type CourseMaterialDto = z.infer<typeof courseMaterialSchema>;

// ============================================
// Create Course Schema
// ============================================

export const createCourseSchema = z.object({
  // Identity (Ed-Fi: CourseCode, CourseTitle)
  courseCode: z.string()
    .min(2, 'Course code must be at least 2 characters')
    .max(20, 'Course code must not exceed 20 characters')
    .regex(/^[A-Z0-9_-]+$/i, 'Course code must contain only letters, numbers, hyphens, and underscores'),
  courseName: z.string()
    .min(2, 'Course name must be at least 2 characters')
    .max(200, 'Course name must not exceed 200 characters'),

  // School reference (Ed-Fi: EducationOrganizationReference)
  schoolId: z.string().uuid(),

  // Department (Ed-Fi: not directly mapped, extension)
  departmentId: z.string().uuid().optional(),
  departmentName: z.string().max(100).optional(),

  // Description (Ed-Fi: CourseDescription)
  description: z.string().max(2000).optional(),
  objectives: z.array(z.string().max(500)).max(20).optional(),

  // Grade levels (Ed-Fi: GradeLevelDescriptor)
  gradeLevels: z.array(z.string().min(1).max(10)).min(1).max(15),

  // Credits (Ed-Fi: MaximumAvailableCredits, CourseDefinedByDescriptor)
  credits: z.number().min(0).max(12),
  creditType: creditTypeSchema.optional(),

  // Subject area (Ed-Fi V6 Core — coarse, archetype-blind rollup; federal interop).
  // Optional because it is a *derived projection* of the granular `academicSubject`
  // (the archetype Edge) when that is supplied — the service derives + persists it.
  // The "at least one of subjectArea/academicSubject" invariant is enforced
  // server-side (a zod .refine here would make this object a ZodEffects and break
  // `updateCourseSchema = createCourseSchema.partial().omit(...)` + createZodDto).
  subjectArea: courseSubjectAreaSchema.optional(),

  // Course type
  courseType: courseTypeSchema,

  // ACAD-2.B05 — derived from the subject, grades and course type when omitted.
  requirement: courseRequirementSchema.optional(),

  // Curriculum-specific subject identity (Sprint A.2.1 — Core descriptor).
  // Granular subject identifier; distinct from `subjectArea` (Ed-Fi rollup).
  // Optional in V1 for back-compat with legacy Course rows; Phase 2 service
  // validation enforces enum membership on writes when supplied.
  // See `packages/shared-types/src/descriptors/academic-subject.ts`.
  academicSubject: academicSubjectSchema.optional(),

  // CDC / NEB subject code (e.g. "004" for English G12 per NEB).
  // V1 best-guess scope: optional, operators populate when source doc is in hand.
  stateSubjectCode: z.string().min(1).max(20).optional(),

  // Curriculum reference (Sprint A.2.1 — Core descriptor / Edge marker).
  // Discriminates parallel tracks (CDC NCF 2076 vs Cambridge IGCSE vs IB MYP)
  // for schools that offer multi-track curricula. Optional in V1 for back-compat;
  // PABSON-archetype schools default to 'CDC_NCF_2076' via A.2.4 catalog.
  curriculumRef: curriculumRefSchema.optional(),

  // Prerequisites (Ed-Fi: not directly mapped, common extension)
  prerequisites: z.array(z.string().uuid()).max(10).optional(),
  corequisites: z.array(z.string().uuid()).max(5).optional(),

  // Scheduling
  typicalDuration: courseDurationSchema,
  periodsPerWeek: z.number().int().min(1).max(20).optional(),

  // Year-specific
  academicYearId: z.string().uuid().optional(),

  // Standards alignment (Ed-Fi: LearningStandard). `standards` copies labels
  // and is refused once acadStandardIds enforces; ACAD-8.B04 moves it to
  // `learningStandardIds` (CourseLearningStandard, ids of the school's catalogue).
  standards: z.array(courseStandardSchema).max(50).optional(),
  learningStandardIds: z.array(z.string().uuid()).max(100).optional(),

  // Materials
  textbooks: z.array(courseMaterialSchema).max(20).optional(),
});

export type CreateCourseDto = z.infer<typeof createCourseSchema>;

// ============================================
// Update Course Schema
// ============================================

export const updateCourseSchema = createCourseSchema.partial().omit({
  schoolId: true,
  courseCode: true, // courseCode is immutable after creation
}).extend({
  /** ACAD-1.B07 (#1254.1): activate or deactivate the course; audited. */
  isActive: z.boolean().optional(),
  /** ACAD-2.B07 (#1254.4): archive or unarchive the course; audited. */
  archived: z.boolean().optional(),
});

export type UpdateCourseDto = z.infer<typeof updateCourseSchema>;

// ============================================
// Course Response Schema
// ============================================

export const courseResponseSchema = z.object({
  courseId: z.string().uuid(),
  schoolId: z.string().uuid(),
  tenantId: z.string(),

  // Identity
  courseCode: z.string(),
  courseName: z.string(),

  // Department
  departmentId: z.string().uuid().optional(),
  departmentName: z.string().optional(),

  // Description
  description: z.string().optional(),
  objectives: z.array(z.string()).optional(),

  // Grade levels
  gradeLevels: z.array(z.string()),

  // Credits
  credits: z.number(),
  creditType: creditTypeSchema.optional(),

  // Subject area
  subjectArea: courseSubjectAreaSchema,

  // Course type
  courseType: courseTypeSchema,
  /** Stored, or derived for rows saved before ACAD-2.B05. */
  requirement: courseRequirementSchema,

  // Sprint A.2.1 — Course extension fields (optional in V1 response;
  // populated on new rows + via A.2.5 dev-pabson-primary backfill).
  academicSubject: academicSubjectSchema.optional(),
  stateSubjectCode: z.string().optional(),
  curriculumRef: curriculumRefSchema.optional(),

  // Prerequisites
  prerequisites: z.array(z.string().uuid()).optional(),
  corequisites: z.array(z.string().uuid()).optional(),

  // Scheduling
  typicalDuration: courseDurationSchema,
  periodsPerWeek: z.number().int().optional(),

  // Status
  isActive: z.boolean(),
  /** ACAD-2.B07: separate from isActive; archived courses are left out of lists by default. */
  archived: z.boolean(),
  archivedAt: isoDateSchema.optional(),
  academicYearId: z.string().uuid().optional(),

  // Standards
  standards: z.array(courseStandardSchema).optional(),
  learningStandardIds: z.array(z.string().uuid()).optional(),

  // Materials
  textbooks: z.array(courseMaterialSchema).optional(),

  // Metadata
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  createdBy: z.string().optional(),
  updatedBy: z.string().optional(),
});

export type CourseResponseDto = z.infer<typeof courseResponseSchema>;

// ============================================
// Course List Response Schema
// ============================================

export const courseListResponseSchema = createPaginatedResponseSchema(courseResponseSchema);
export type CourseListResponseDto = z.infer<typeof courseListResponseSchema>;

// ============================================
// Course Filter Schema
// ============================================

export const courseFilterSchema = z.object({
  schoolId: z.string().uuid().optional(),
  departmentId: z.string().uuid().optional(),
  subjectArea: courseSubjectAreaSchema.optional(),
  courseType: courseTypeSchema.optional(),
  creditType: creditTypeSchema.optional(),
  gradeLevel: z.string().max(10).optional(),
  isActive: z.boolean().optional(),
  /** ACAD-2.B07: `true` lists only archived courses, `any` both; absent leaves them out. */
  archived: z.enum(['true', 'any']).optional(),
  academicYearId: z.string().uuid().optional(),
  searchTerm: z.string().max(100).optional(),
  // Sprint A.2.1 — filter by curriculum-specific descriptors.
  academicSubject: academicSubjectSchema.optional(),
  curriculumRef: curriculumRefSchema.optional(),
});

export type CourseFilterDto = z.infer<typeof courseFilterSchema>;
