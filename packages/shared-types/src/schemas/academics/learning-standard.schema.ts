/**
 * ACAD-S8 (#1255) — curriculum standards, Ed-Fi aligned: a ContentStandard is
 * a published framework (for example CDC NCF 2076, a version of it), held by
 * a school. Its LearningStandards are added in ACAD-8.B02.
 */
import { z } from 'zod';
import { dateSchema, isoDateSchema } from '../common';

const text = (max: number) => z.string().trim().min(1).max(max);

/** Every standards route is school-scoped by `?schoolId=` (the permission guard reads it there). */
export const standardsSchoolQuerySchema = z.object({ schoolId: z.string().uuid() });
export type StandardsSchoolQueryDto = z.infer<typeof standardsSchoolQuerySchema>;

export const createContentStandardSchema = z.object({
  title: text(200),
  version: text(40),
  publisher: text(200).optional(),
  publicationYear: z.number().int().min(1900).max(2200).optional(),
  beginDate: dateSchema.optional(),
  endDate: dateSchema.optional(),
}).refine((v) => !v.beginDate || !v.endDate || v.beginDate <= v.endDate, { message: 'endDate is before beginDate', path: ['endDate'] });
export type CreateContentStandardDto = z.infer<typeof createContentStandardSchema>;

/** Title and version name the framework; a new version is a new ContentStandard. */
export const updateContentStandardSchema = z.object({
  publisher: text(200).nullable().optional(),
  publicationYear: z.number().int().min(1900).max(2200).nullable().optional(),
  beginDate: dateSchema.nullable().optional(),
  endDate: dateSchema.nullable().optional(),
});
export type UpdateContentStandardDto = z.infer<typeof updateContentStandardSchema>;

export const contentStandardResponseSchema = z.object({
  contentStandardId: z.string().uuid(),
  schoolId: z.string().uuid(),
  title: z.string(),
  version: z.string(),
  publisher: z.string().optional(),
  publicationYear: z.number().int().optional(),
  beginDate: dateSchema.optional(),
  endDate: dateSchema.optional(),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  updatedBy: z.string(),
});
export type ContentStandardResponseDto = z.infer<typeof contentStandardResponseSchema>;

export const contentStandardListSchema = z.object({ items: z.array(contentStandardResponseSchema) });
export type ContentStandardListDto = z.infer<typeof contentStandardListSchema>;

/**
 * ACAD-8.B02 (#1255.2) — a LearningStandard (Ed-Fi) in a ContentStandard.
 * `parentLearningStandardId` builds the hierarchy (NCF: a competency per
 * band, then a learning outcome per grade). `gradeLevels` are the school's
 * own labels.
 */
export const LEARNING_STANDARD_CATEGORIES = ['competency', 'outcome'] as const;
export const learningStandardCategorySchema = z.enum(LEARNING_STANDARD_CATEGORIES);
export type LearningStandardCategory = z.infer<typeof learningStandardCategorySchema>;

const gradeLevelsSchema = z.array(text(20)).max(20);

export const createLearningStandardSchema = z.object({
  contentStandardId: z.string().uuid(),
  learningStandardItemCode: text(60),
  description: text(2000),
  academicSubjectDescriptor: text(100).optional(),
  gradeLevels: gradeLevelsSchema.optional(),
  parentLearningStandardId: z.string().uuid().optional(),
  learningStandardCategory: learningStandardCategorySchema.optional(),
});
export type CreateLearningStandardDto = z.infer<typeof createLearningStandardSchema>;

/** The code names the standard in its framework (its id comes from it), so it is not patched. */
export const updateLearningStandardSchema = z.object({
  description: text(2000).optional(),
  academicSubjectDescriptor: text(100).nullable().optional(),
  gradeLevels: gradeLevelsSchema.optional(),
  parentLearningStandardId: z.string().uuid().nullable().optional(),
  learningStandardCategory: learningStandardCategorySchema.nullable().optional(),
});
export type UpdateLearningStandardDto = z.infer<typeof updateLearningStandardSchema>;

export const learningStandardsQuerySchema = z.object({
  schoolId: z.string().uuid(),
  contentStandardId: z.string().uuid().optional(),
  gradeLevel: z.string().min(1).max(20).optional(),
  academicSubjectDescriptor: z.string().min(1).max(100).optional(),
  parentLearningStandardId: z.string().uuid().optional(),
});
export type LearningStandardsQueryDto = z.infer<typeof learningStandardsQuerySchema>;

export const learningStandardResponseSchema = z.object({
  learningStandardId: z.string().uuid(),
  contentStandardId: z.string().uuid(),
  schoolId: z.string().uuid(),
  learningStandardItemCode: z.string(),
  description: z.string(),
  academicSubjectDescriptor: z.string().optional(),
  gradeLevels: z.array(z.string()),
  parentLearningStandardId: z.string().uuid().optional(),
  learningStandardCategory: learningStandardCategorySchema.optional(),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  updatedBy: z.string(),
});
export type LearningStandardResponseDto = z.infer<typeof learningStandardResponseSchema>;

export const learningStandardListSchema = z.object({ items: z.array(learningStandardResponseSchema) });
export type LearningStandardListDto = z.infer<typeof learningStandardListSchema>;
