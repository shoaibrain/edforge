/**
 * Course integrity rules — shared contract for create, edit and the live
 * `/courses/validate` dry run.
 *
 * The academics service enforces the rules; the course pages show the same
 * results before save. Both sides read the codes, `meta` shapes and helpers
 * from here so the form's checks and the save can never disagree.
 *
 * Blocking codes leave the API in the standard error envelope
 * `{ code, message, meta }`, so every `meta` is an object.
 */

import { z } from 'zod';
import { academicSubjectSchema, type AcademicSubjectDescriptor } from '../../descriptors/academic-subject';
import { PABSON_COURSE_CATALOG } from '../../archetype/pabson-courses';
import { resolveDescriptorEntry } from '../../ed-fi/descriptors/resolve-descriptor';
import { GRADE_LEVEL_DESCRIPTOR_CATALOG } from '../../ed-fi/descriptors/grade-level-descriptor';
import type { Archetype } from '../identity/tenant.schema';
import type { CurriculumRef } from '../archetype-defaults.schema';
import {
  createCourseSchema,
  updateCourseSchema,
  courseResponseSchema,
  courseTypeSchema,
  creditTypeSchema,
  type CourseType,
  type CreditType,
} from './course.schema';

// ============================================
// Codes
// ============================================

export const courseErrorCodeSchema = z.enum([
  'COURSE_CODE_TAKEN',
  'COURSE_GRADE_NOT_OFFERED',
  'COURSE_GRADE_HAS_SECTIONS',
  'COURSE_PREREQ_CYCLE',
  'COURSE_PREREQ_COREQ_OVERLAP',
  'COURSE_CREDIT_TYPE_MISMATCH',
  'COURSE_HAS_ACTIVE_SECTIONS',
  'SECTION_STUDENT_GRADE_NOT_IN_COURSE',
]);
export type CourseErrorCode = z.infer<typeof courseErrorCodeSchema>;

export const courseWarningCodeSchema = z.enum([
  'COURSE_POSSIBLE_DUPLICATE',
  'COURSE_GRADE_OUTSIDE_BAND',
  'COURSE_CREDITS_NOT_EXPECTED',
  'COURSE_CREDITS_DIFFER_FROM_DEFAULT',
]);
export type CourseWarningCode = z.infer<typeof courseWarningCodeSchema>;

/** HTTP status for each blocking code; everything not listed is 400. */
export const COURSE_ERROR_HTTP_STATUS: Record<CourseErrorCode, 400 | 409> = {
  COURSE_CODE_TAKEN: 409,
  COURSE_GRADE_NOT_OFFERED: 400,
  COURSE_GRADE_HAS_SECTIONS: 400,
  COURSE_PREREQ_CYCLE: 400,
  COURSE_PREREQ_COREQ_OVERLAP: 400,
  COURSE_CREDIT_TYPE_MISMATCH: 400,
  COURSE_HAS_ACTIVE_SECTIONS: 400,
  SECTION_STUDENT_GRADE_NOT_IN_COURSE: 400,
};

// ============================================
// Issues
// ============================================

/** Form field an issue belongs to, so the page can mark it and focus it. */
export const courseRuleFieldSchema = z.enum([
  'courseCode',
  'courseName',
  'gradeLevels',
  'academicSubject',
  'creditType',
  'credits',
  'prerequisites',
  'corequisites',
]);
export type CourseRuleField = z.infer<typeof courseRuleFieldSchema>;

const gradeSectionCountSchema = z.object({
  grade: z.string(),
  sectionCount: z.number().int().min(1),
});
export type GradeSectionCount = z.infer<typeof gradeSectionCountSchema>;

const duplicateMatchSchema = z.object({
  courseId: z.string().uuid(),
  courseCode: z.string(),
  courseName: z.string(),
  gradeLevels: z.array(z.string()),
});
export type CourseDuplicateMatch = z.infer<typeof duplicateMatchSchema>;

const issueBase = { field: courseRuleFieldSchema.optional(), message: z.string() };
const errorIssue = { ...issueBase, severity: z.literal('error') };
const warningIssue = { ...issueBase, severity: z.literal('warning') };

export const courseRuleIssueSchema = z.discriminatedUnion('code', [
  z.object({
    ...errorIssue,
    code: z.literal('COURSE_CODE_TAKEN'),
    meta: z.object({ existingCourseId: z.string().uuid(), suggestion: z.string().optional() }),
  }),
  z.object({
    ...errorIssue,
    code: z.literal('COURSE_GRADE_NOT_OFFERED'),
    meta: z.object({ grades: z.array(z.string()).min(1) }),
  }),
  z.object({
    ...errorIssue,
    code: z.literal('COURSE_GRADE_HAS_SECTIONS'),
    meta: z.object({ grades: z.array(gradeSectionCountSchema).min(1) }),
  }),
  z.object({
    ...errorIssue,
    code: z.literal('COURSE_PREREQ_CYCLE'),
    /** Course codes from the edited course round to itself. */
    meta: z.object({ cycle: z.array(z.string()).min(2) }),
  }),
  z.object({
    ...errorIssue,
    code: z.literal('COURSE_PREREQ_COREQ_OVERLAP'),
    meta: z.object({ courseIds: z.array(z.string().uuid()).min(1) }),
  }),
  z.object({
    ...errorIssue,
    code: z.literal('COURSE_CREDIT_TYPE_MISMATCH'),
    meta: z.object({
      courseType: courseTypeSchema,
      creditType: creditTypeSchema,
      allowed: z.array(creditTypeSchema).min(1),
    }),
  }),
  z.object({
    ...errorIssue,
    code: z.literal('COURSE_HAS_ACTIVE_SECTIONS'),
    meta: z.object({ sectionCount: z.number().int().min(1) }),
  }),
  z.object({
    ...errorIssue,
    code: z.literal('SECTION_STUDENT_GRADE_NOT_IN_COURSE'),
    /** Raised by section enrollment, not by course create or edit. */
    meta: z.object({
      studentGrade: z.string().optional(),
      courseGrades: z.array(z.string()),
    }),
  }),
  z.object({
    ...warningIssue,
    code: z.literal('COURSE_POSSIBLE_DUPLICATE'),
    meta: z.object({ matches: z.array(duplicateMatchSchema).min(1) }),
  }),
  z.object({
    ...warningIssue,
    code: z.literal('COURSE_GRADE_OUTSIDE_BAND'),
    meta: z.object({
      academicSubject: academicSubjectSchema,
      /** The subject's canonical grades, e.g. ['9', '10']. */
      band: z.array(z.string()).min(1),
      /** The school's own grade labels that fall outside it. */
      outside: z.array(z.string()).min(1),
    }),
  }),
  z.object({
    ...warningIssue,
    code: z.literal('COURSE_CREDITS_NOT_EXPECTED'),
    /** Credits on a course whose grades are all outside credit-bearing bands (pre-primary). */
    meta: z.object({ credits: z.number() }),
  }),
  z.object({
    ...warningIssue,
    code: z.literal('COURSE_CREDITS_DIFFER_FROM_DEFAULT'),
    meta: z.object({
      credits: z.number(),
      academicSubject: academicSubjectSchema,
      /** The archetype's credit hours for the subject in each of the course's grades that has one. */
      defaults: z.array(z.object({ grade: z.string(), creditHours: z.number() })).min(1),
    }),
  }),
]);
export type CourseRuleIssue = z.infer<typeof courseRuleIssueSchema>;

// ============================================
// POST /courses/validate
// ============================================

/**
 * A dry run of create or update. The create draft is partial because the
 * page validates while the person is still filling the form; rules only
 * run on the fields that are present.
 *
 * Both modes name the school at the top level, where the permission guard
 * reads it, so the school that is authorized is the school that is evaluated.
 */
export const validateCourseRequestSchema = z
  .discriminatedUnion('mode', [
    z.object({
      mode: z.literal('create'),
      schoolId: z.string().uuid(),
      course: createCourseSchema.partial(),
    }),
    z.object({
      mode: z.literal('update'),
      schoolId: z.string().uuid(),
      courseId: z.string().uuid(),
      course: updateCourseSchema,
    }),
  ])
  .superRefine((body, ctx) => {
    if (body.mode === 'create' && body.course.schoolId !== undefined && body.course.schoolId !== body.schoolId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['course', 'schoolId'],
        message: 'course.schoolId must match schoolId',
      });
    }
  });
export type ValidateCourseRequestDto = z.infer<typeof validateCourseRequestSchema>;

export const validateCourseResponseSchema = z.object({
  errors: z.array(courseRuleIssueSchema),
  warnings: z.array(courseRuleIssueSchema),
});
export type ValidateCourseResponseDto = z.infer<typeof validateCourseResponseSchema>;

// ============================================
// POST /courses, PATCH /courses/:courseId
// ============================================

/** The saved course, with the warnings the save raised (never blocking). */
export const courseWriteResponseSchema = courseResponseSchema.extend({
  warnings: z.array(courseRuleIssueSchema).optional(),
});
export type CourseWriteResponseDto = z.infer<typeof courseWriteResponseSchema>;

// ============================================
// GET /courses/code-availability
// ============================================

export const courseCodeAvailabilityQuerySchema = z.object({
  schoolId: z.string().uuid(),
  code: createCourseSchema.shape.courseCode,
});
export type CourseCodeAvailabilityQueryDto = z.infer<typeof courseCodeAvailabilityQuerySchema>;

export const courseCodeAvailabilityResponseSchema = z.object({
  available: z.boolean(),
  /** Set when the code is taken. */
  existingCourseId: z.string().uuid().optional(),
  /** A free code close to the one asked for, when it is taken. */
  suggestion: z.string().optional(),
});
export type CourseCodeAvailabilityResponseDto = z.infer<typeof courseCodeAvailabilityResponseSchema>;

// ============================================
// GET /courses/:courseId/impact
// ============================================

export const courseImpactResponseSchema = z.object({
  /** Every active section of this course, with or without students. */
  activeSectionCount: z.number().int().min(0),
  /** Active sections holding students of each grade; grades with none are left out. */
  activeSectionsByGrade: z.array(gradeSectionCountSchema),
  /** Exams that include this course. */
  examCount: z.number().int().min(0),
  /** Active sections placed on the timetable (they have a class period). */
  timetableSlots: z.number().int().min(0),
});
export type CourseImpactResponseDto = z.infer<typeof courseImpactResponseSchema>;

// ============================================
// GET /courses/usage
// ============================================

export const courseUsageQuerySchema = z.object({
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid(),
});
export type CourseUsageQueryDto = z.infer<typeof courseUsageQuerySchema>;

export const courseUsageItemSchema = z.object({
  courseId: z.string(),
  /** CourseOfferings whose session belongs to the year. */
  offeringCount: z.number().int().min(0),
  /** Active sections of the course in the year. */
  activeSectionCount: z.number().int().min(0),
  /** Distinct teachers of record and co-teachers of those sections. */
  teacherCount: z.number().int().min(0),
  /** Distinct students in those sections who are enrolled in the school for the year. */
  enrolledStudentCount: z.number().int().min(0),
});
export type CourseUsageItemDto = z.infer<typeof courseUsageItemSchema>;

/** Courses with no offering and no active section in the year are left out. */
export const courseUsageResponseSchema = z.object({
  academicYearId: z.string().uuid(),
  items: z.array(courseUsageItemSchema),
  /** Sessions of some offering that could not be found, so those offerings are not counted. Absent when all were found. */
  unknownSessionIds: z.array(z.string()).optional(),
});
export type CourseUsageResponseDto = z.infer<typeof courseUsageResponseSchema>;

// ============================================
// Rule 5 — course type vs credit type
// ============================================

const ALLOWED_CREDIT_TYPES: Record<CourseType, readonly CreditType[]> = {
  honors: ['honors', 'academic'],
  ap: ['ap'],
  ib: ['ib'],
  dual_enrollment: ['dual_enrollment'],
  elective: ['elective', 'academic'],
  required: ['academic', 'elective'],
  enrichment: ['academic', 'elective'],
  remedial: ['academic', 'elective'],
  vocational: ['academic', 'elective'],
};

/** Credit types that agree with a course type, the default first. */
export function allowedCreditTypes(courseType: CourseType): readonly CreditType[] {
  return ALLOWED_CREDIT_TYPES[courseType];
}

/** The credit type a course gets when none is chosen. */
export function defaultCreditType(courseType: CourseType): CreditType {
  return ALLOWED_CREDIT_TYPES[courseType][0];
}

// ============================================
// Rule 7 — grades vs the subject's curriculum band
// ============================================

const GRADE_ORDER = new Map(
  GRADE_LEVEL_DESCRIPTOR_CATALOG.entries.map((entry, index) => [entry.codeShort, index]),
);

/** The canonical short code ('7', 'ECD', 'PPC') for a school's grade label, or null. */
function canonicalGrade(label: string): string | null {
  return resolveDescriptorEntry('GradeLevelDescriptor', label)?.codeShort ?? null;
}

function byGradeOrder(a: string, b: string): number {
  return (GRADE_ORDER.get(a) ?? Number.MAX_SAFE_INTEGER) - (GRADE_ORDER.get(b) ?? Number.MAX_SAFE_INTEGER);
}

// NEB Grade 11–12 subjects are not in the PABSON catalog yet (Sprint D.6).
const NEB_SECONDARY_BAND: Partial<Record<AcademicSubjectDescriptor, readonly string[]>> = {
  physics: ['11', '12'],
  chemistry: ['11', '12'],
  biology: ['11', '12'],
  accounting: ['11', '12'],
  optional_economics: ['11', '12'],
};

function pabsonBand(subject: AcademicSubjectDescriptor): string[] | null {
  const grades = new Set<string>(NEB_SECONDARY_BAND[subject] ?? []);
  for (const template of PABSON_COURSE_CATALOG) {
    if (template.academicSubject === subject) template.gradeLevels.forEach((g) => grades.add(g));
  }
  return grades.size > 0 ? [...grades].sort(byGradeOrder) : null;
}

/**
 * The grades the archetype's curriculum teaches a subject in, as canonical
 * short codes, or null when the archetype has no band for it (a GENERIC
 * school, or a subject like `local_subject`).
 */
export function subjectGradeBand(
  academicSubject: AcademicSubjectDescriptor,
  archetype: Archetype | undefined,
): string[] | null {
  if (archetype === 'PABSON') return pabsonBand(academicSubject);
  return null;
}

/**
 * The school's grade labels that fall outside a band. Labels that don't map
 * to a canonical grade are left out: the school's labels are its own, and an
 * unknown label is no evidence of a mistake.
 */
export function gradesOutsideBand(gradeLevels: readonly string[], band: readonly string[]): string[] {
  const inBand = new Set(band);
  return gradeLevels.filter((label) => {
    const canonical = canonicalGrade(label);
    return canonical !== null && !inBand.has(canonical);
  });
}

// ============================================
// Grade matching (rule 1, enrollment)
// ============================================

// Reporting bands that several school grades collapse into (PG and NUR are
// both ECD). Two different school grades in one band are still different grades.
const MULTI_GRADE_BANDS = new Set(['ECD', 'PPC']);

/**
 * Whether two grade labels name the same grade: the same label (ignoring
 * case and outer spaces), or labels that resolve to the same single canonical
 * Ed-Fi grade ("Class 7" and "7").
 */
export function isSameGrade(a: string, b: string): boolean {
  if (a.trim().toLowerCase() === b.trim().toLowerCase()) return true;
  const canonicalA = canonicalGrade(a);
  if (canonicalA === null || MULTI_GRADE_BANDS.has(canonicalA)) return false;
  return canonicalA === canonicalGrade(b);
}

/** Whether a grade label matches any of a list of grade labels. */
export function isGradeInList(grade: string, grades: readonly string[]): boolean {
  return grades.some((g) => isSameGrade(grade, g));
}

/** The grade labels that match none of the allowed labels, as written. */
export function gradesNotIn(gradeLevels: readonly string[], allowed: readonly string[]): string[] {
  return gradeLevels.filter((g) => !isGradeInList(g, allowed));
}

// ============================================
// Course code suggestion
// ============================================

/** Subject mnemonics; the catalog's `NCF-<SUBJ>-G<band>` codes use the same ones. */
export const COURSE_CODE_SUBJECT_MNEMONIC: Record<AcademicSubjectDescriptor, string> = {
  mathematics: 'MATH',
  science: 'SCI',
  english: 'ENG',
  nepali: 'NEP',
  social_studies: 'SOC',
  environment_population_health: 'EPH',
  health_physical_creative_arts: 'HPE',
  local_subject: 'LOC',
  optional_mathematics: 'OPMATH',
  optional_computer_science: 'OCS',
  optional_economics: 'OPECO',
  accounting: 'ACC',
  physics: 'PHY',
  chemistry: 'CHEM',
  biology: 'BIO',
  general_knowledge: 'GK',
  moral_education: 'MORAL',
  computer_science: 'COMP',
  early_literacy: 'LIT',
  our_surroundings: 'OURS',
};

const CURRICULUM_CODE_PREFIX: Record<CurriculumRef, string> = {
  CDC_NCF_2076: 'NCF',
  CAMBRIDGE_IGCSE: 'IGCSE',
  IB_MYP: 'MYP',
  TEKS: 'TEKS',
  CCSS: 'CCSS',
};

const COURSE_CODE_MAX = 20;

function gradeToken(gradeLevels: readonly string[]): string {
  const tokens = gradeLevels.map((label) => canonicalGrade(label) ?? label.replace(/[^A-Za-z0-9]/g, '').toUpperCase());
  const unique = [...new Set(tokens.filter((t) => t.length > 0))].sort(byGradeOrder);
  if (unique.length === 0) return '';
  const first = unique[0];
  const last = unique[unique.length - 1];
  return `G${first === last ? first : `${first}${last}`}`;
}

/**
 * A course code in the catalog's form, e.g. Opt. Computer Science for
 * grades 6–8 under CDC NCF 2076 → `NCF-OCS-G68`. Returns null without a
 * subject. The result always satisfies the course code rule (2–20 of
 * letters, digits, `-`, `_`); the prefix is dropped first when it would
 * not fit.
 */
export function suggestCourseCode(input: {
  academicSubject?: AcademicSubjectDescriptor;
  gradeLevels?: readonly string[];
  curriculumRef?: CurriculumRef;
}): string | null {
  if (!input.academicSubject) return null;
  const subject = COURSE_CODE_SUBJECT_MNEMONIC[input.academicSubject];
  const grades = gradeToken(input.gradeLevels ?? []);
  const prefix = input.curriculumRef ? CURRICULUM_CODE_PREFIX[input.curriculumRef] : undefined;

  const join = (parts: Array<string | undefined>) => parts.filter(Boolean).join('-');
  const full = join([prefix, subject, grades]);
  if (full.length <= COURSE_CODE_MAX) return full;
  const withoutPrefix = join([subject, grades]);
  if (withoutPrefix.length <= COURSE_CODE_MAX) return withoutPrefix;
  return withoutPrefix.slice(0, COURSE_CODE_MAX).replace(/-+$/, '');
}
