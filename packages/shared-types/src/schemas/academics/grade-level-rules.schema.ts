/**
 * Archetype curriculum rules (ADR-10, ACAD-2.B08): the grade bands an
 * archetype's curriculum defines, the compulsory subjects of each, its
 * optional groups and streams, and a school's local-subject replacement.
 *
 * Bands list canonical grade codes (`ECD`, `PPC`, `1`…`12`). A school's own
 * grade labels stay the school's; they meet a band through the
 * GradeLevelDescriptor aliases (`curriculumBandForGrade`).
 */

import { z } from 'zod';
import { academicSubjectSchema } from '../../descriptors/academic-subject';
import { activeArchetypeSchema } from '../identity/tenant.schema';
import { curriculumRefSchema } from '../archetype-defaults.schema';
import { courseRequirementSchema } from './course.schema';

/** A subject the band requires; any one of `academicSubjects` meets it. */
export const curriculumSubjectRuleSchema = z.object({
  key: z.string(),
  label: z.string(),
  academicSubjects: z.array(academicSubjectSchema).min(1),
});
export type CurriculumSubjectRule = z.infer<typeof curriculumSubjectRuleSchema>;

/** Pupils take `choose` of the group's subjects. */
export const curriculumOptionalGroupSchema = z.object({
  key: z.string(),
  label: z.string(),
  choose: z.number().int().min(1),
  academicSubjects: z.array(academicSubjectSchema).min(1),
});
export type CurriculumOptionalGroup = z.infer<typeof curriculumOptionalGroupSchema>;

export const curriculumStreamSchema = z.object({
  key: z.string(),
  label: z.string(),
  academicSubjects: z.array(academicSubjectSchema).min(1),
});
export type CurriculumStream = z.infer<typeof curriculumStreamSchema>;

/** Credit hours a subject carries in some of a band's grades (about 32 working hours a year each). */
export const curriculumCreditHoursSchema = z.object({
  academicSubject: academicSubjectSchema,
  grades: z.array(z.string()).min(1),
  creditHours: z.number().min(0),
});
export type CurriculumCreditHours = z.infer<typeof curriculumCreditHoursSchema>;

export const curriculumBandSchema = z.object({
  key: z.string(),
  label: z.string(),
  /** Canonical grade codes, in order. */
  grades: z.array(z.string()).min(1),
  /** Pre-primary is not credit-bearing. */
  creditBearing: z.boolean(),
  compulsory: z.array(curriculumSubjectRuleSchema),
  optionalGroups: z.array(curriculumOptionalGroupSchema),
  streams: z.array(curriculumStreamSchema),
  /** ACAD-2.B06. A subject not listed has no default, which is not 0. */
  creditHourDefaults: z.array(curriculumCreditHoursSchema),
});
export type CurriculumBand = z.infer<typeof curriculumBandSchema>;

export const archetypeCurriculumSchema = z.object({
  archetype: activeArchetypeSchema,
  /** Seed version; bumps when the archetype's defaults change. */
  version: z.string(),
  curriculumRef: curriculumRefSchema.optional(),
  /** How the archetype names each course requirement (ACAD-2.B05). */
  requirementLabels: z.record(courseRequirementSchema, z.string()),
  bands: z.array(curriculumBandSchema),
});
export type ArchetypeCurriculum = z.infer<typeof archetypeCurriculumSchema>;

// ============================================
// Local subject replacement (#1256.2)
// ============================================

/** What a school teaches in place of the curriculum's local subject. */
export const localSubjectReplacementSchema = z.union([
  z.object({ courseId: z.string().uuid() }).strict(),
  z.object({ academicSubject: academicSubjectSchema }).strict(),
]);
export type LocalSubjectReplacement = z.infer<typeof localSubjectReplacementSchema>;

/** PUT /academics/grade-level-rules/local-subject; `null` clears it. */
export const setLocalSubjectReplacementSchema = z.object({
  replacedBy: localSubjectReplacementSchema.nullable(),
  /** The version read with the rules; a stale one is a 409, and so is none for a saved setting while `versionCheck` is on. */
  expectedVersion: z.number().int().min(0).optional(),
});
export type SetLocalSubjectReplacementDto = z.infer<typeof setLocalSubjectReplacementSchema>;

// ============================================
// GET /academics/grade-level-rules
// ============================================

export const gradeLevelRulesQuerySchema = z.object({
  schoolId: z.string().uuid(),
});
export type GradeLevelRulesQueryDto = z.infer<typeof gradeLevelRulesQuerySchema>;

export const gradeLevelRulesResponseSchema = z.object({
  schoolId: z.string().uuid(),
  /** The tenant's archetype; null when it could not be resolved (no rules). */
  archetype: activeArchetypeSchema.nullable(),
  version: z.string().nullable(),
  curriculumRef: curriculumRefSchema.optional(),
  /** Empty when the archetype is unresolved. */
  requirementLabels: z.record(courseRequirementSchema, z.string()),
  bands: z.array(curriculumBandSchema),
  localSubjectReplacement: z.object({
    replacedBy: localSubjectReplacementSchema.nullable(),
    /** 0 before the school has saved the setting. */
    version: z.number().int().min(0),
    updatedAt: z.string().optional(),
    updatedBy: z.string().optional(),
  }),
});
export type GradeLevelRulesResponseDto = z.infer<typeof gradeLevelRulesResponseSchema>;

// ============================================
// GET /academics/grade-level-rules/unplaced-students (ACAD-2.B10)
// ============================================

export const unplacedStudentsQuerySchema = z.object({
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid(),
});
export type UnplacedStudentsQueryDto = z.infer<typeof unplacedStudentsQuerySchema>;

export const unplacedStudentsGradeSchema = z.object({
  /** The school's own grade label, as the enrollment holds it. */
  gradeLevel: z.string(),
  /** Students enrolled in the grade for the year, within the caller's scope. */
  enrolledCount: z.number().int().min(0),
  /** Of them, those in no active section of the year. */
  unplacedCount: z.number().int().min(0),
  students: z.array(z.object({ studentId: z.string(), studentName: z.string().optional() })),
});
export type UnplacedStudentsGradeDto = z.infer<typeof unplacedStudentsGradeSchema>;

export const unplacedStudentsResponseSchema = z.object({
  academicYearId: z.string().uuid(),
  grades: z.array(unplacedStudentsGradeSchema),
});
export type UnplacedStudentsResponseDto = z.infer<typeof unplacedStudentsResponseSchema>;
