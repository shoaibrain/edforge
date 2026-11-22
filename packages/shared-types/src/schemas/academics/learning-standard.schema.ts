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
  /** ACAD-8.B03 — the last applied import. */
  lastImport: z.object({
    importVersion: z.number().int().min(1),
    importedAt: isoDateSchema,
    importedBy: z.string(),
    rows: z.number().int().min(0),
    created: z.number().int().min(0),
    updated: z.number().int().min(0),
    unchanged: z.number().int().min(0),
  }).optional(),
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

/**
 * ACAD-8.B03 (#1255.3) — a framework's standards imported from JSON rows or a
 * CSV file into one ContentStandard. A standard is keyed by its code, so a
 * re-import updates rather than duplicates; a parent is named by its code.
 * CSV headers are the row field names (`gradeLevels` separated by `;`).
 */
export const LEARNING_STANDARD_IMPORT_MAX_ROWS = 2000;

export const learningStandardImportRowSchema = z.object({
  learningStandardItemCode: text(60),
  description: text(2000),
  academicSubjectDescriptor: text(100).optional(),
  gradeLevels: gradeLevelsSchema.optional(),
  parentLearningStandardItemCode: text(60).optional(),
  learningStandardCategory: learningStandardCategorySchema.optional(),
});
export type LearningStandardImportRowDto = z.infer<typeof learningStandardImportRowSchema>;

export const learningStandardImportSchema = z.object({
  format: z.enum(['json', 'csv']),
  standards: z.array(learningStandardImportRowSchema).min(1).max(LEARNING_STANDARD_IMPORT_MAX_ROWS).optional(),
  csv: z.string().min(1).max(2_000_000).optional(),
  dryRun: z.boolean().optional(),
}).refine((v) => (v.format === 'json' ? !!v.standards && v.csv === undefined : !!v.csv && v.standards === undefined), {
  message: 'format json takes standards[]; format csv takes csv',
  path: ['format'],
});
export type LearningStandardImportDto = z.infer<typeof learningStandardImportSchema>;

export const LEARNING_STANDARD_IMPORT_ERROR_CODES = [
  'invalid_row',
  'duplicate_code',
  'parent_not_found',
  'parent_cycle',
  'too_many_rows',
  'csv_unreadable',
] as const;

export const learningStandardImportResponseSchema = z.object({
  contentStandardId: z.string().uuid(),
  dryRun: z.boolean(),
  /** The framework's import count once this one is applied. */
  importVersion: z.number().int().min(1),
  rows: z.number().int().min(0),
  created: z.number().int().min(0),
  updated: z.number().int().min(0),
  unchanged: z.number().int().min(0),
  /** Standards of the framework the file does not mention; kept, not removed. */
  notInFile: z.number().int().min(0),
  items: z.array(z.object({
    learningStandardItemCode: z.string(),
    learningStandardId: z.string().uuid(),
    outcome: z.enum(['created', 'updated', 'unchanged']),
  })),
  errors: z.array(z.object({
    row: z.number().int().min(0),
    code: z.enum(LEARNING_STANDARD_IMPORT_ERROR_CODES),
    field: z.string().optional(),
    message: z.string(),
  })),
});
export type LearningStandardImportResponseDto = z.infer<typeof learningStandardImportResponseSchema>;

/**
 * ACAD-8.B04 (#1255.4) — moves a school's courses from copied `standards[]`
 * labels to `learningStandardIds`: an entry whose `standardId` is a catalogue
 * id, or whose code names exactly one standard (narrowed by framework title
 * when several do), is replaced by the id; the rest stay and are listed.
 */
/** A dry run unless the body says `confirm: true`. */
/**
 * `confirm: true` applies (otherwise a dry run). The response is counts only;
 * `detail: true` adds the per-course report with course ids and codes, so a
 * dry-run transcript carries no row identifiers unless asked for.
 */
export const courseStandardsMigrationSchema = z.object({ confirm: z.boolean().optional(), detail: z.boolean().optional() });
export type CourseStandardsMigrationDto = z.infer<typeof courseStandardsMigrationSchema>;

export const courseStandardsMigrationResponseSchema = z.object({
  dryRun: z.boolean(),
  coursesWithCopiedStandards: z.number().int().min(0),
  migrated: z.number().int().min(0),
  matched: z.number().int().min(0),
  notFound: z.number().int().min(0),
  ambiguous: z.number().int().min(0),
  courses: z.array(z.object({
    courseId: z.string().uuid(),
    courseCode: z.string(),
    matched: z.array(z.object({ standardCode: z.string(), learningStandardId: z.string().uuid() })),
    unmatched: z.array(z.object({ standardCode: z.string(), reason: z.enum(['not_found', 'ambiguous']) })),
  })).optional(),
});
export type CourseStandardsMigrationResponseDto = z.infer<typeof courseStandardsMigrationResponseSchema>;

/**
 * ACAD-8.B06 (#1255.6) — standards coverage for a school year, per course and
 * grade. An outcome is a standard with no child. "Aligned" (the plan) is the
 * outcomes under the course's learningStandardIds that apply to the grade
 * (no grade levels, or the grade among them); "assessed" (the evidence) is
 * the aligned outcomes named by at least one published classwork item of the
 * course's sections in the year or one of its exam papers in the year.
 */
export const standardsCoverageQuerySchema = z.object({
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  courseId: z.string().uuid().optional(),
  gradeLevel: z.string().min(1).max(20).optional(),
});
export type StandardsCoverageQueryDto = z.infer<typeof standardsCoverageQuerySchema>;

export const standardsCoverageResponseSchema = z.object({
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  courses: z.array(z.object({
    courseId: z.string().uuid(),
    courseCode: z.string(),
    courseName: z.string(),
    gradeLevel: z.string(),
    aligned: z.number().int().min(0),
    assessed: z.number().int().min(0),
    alignedOutcomeIds: z.array(z.string().uuid()),
    assessedOutcomeIds: z.array(z.string().uuid()),
    evidence: z.object({ classworkItems: z.number().int().min(0), examPapers: z.number().int().min(0) }),
  })),
});
export type StandardsCoverageResponseDto = z.infer<typeof standardsCoverageResponseSchema>;

/**
 * ACAD-8.B07 (#1255.7) — LearningStandardEquivalenceAssociation (Ed-Fi): a
 * crosswalk between standards of two of the school's frameworks. It reads
 * from either side.
 */
export const LEARNING_STANDARD_EQUIVALENCE_STRENGTHS = ['identical', 'strong', 'moderate', 'weak'] as const;

export const createLearningStandardEquivalenceSchema = z.object({
  targetLearningStandardId: z.string().uuid(),
  learningStandardEquivalenceStrengthDescriptor: z.enum(LEARNING_STANDARD_EQUIVALENCE_STRENGTHS).optional(),
  learningStandardEquivalenceStrengthDescription: text(500).optional(),
  effectiveDate: dateSchema.optional(),
});
export type CreateLearningStandardEquivalenceDto = z.infer<typeof createLearningStandardEquivalenceSchema>;

export const learningStandardEquivalenceResponseSchema = z.object({
  sourceLearningStandardId: z.string().uuid(),
  targetLearningStandardId: z.string().uuid(),
  /** The other standard's framework and code, so a list reads without a lookup. */
  targetContentStandardId: z.string().uuid(),
  targetLearningStandardItemCode: z.string(),
  learningStandardEquivalenceStrengthDescriptor: z.enum(LEARNING_STANDARD_EQUIVALENCE_STRENGTHS).optional(),
  learningStandardEquivalenceStrengthDescription: z.string().optional(),
  effectiveDate: dateSchema.optional(),
  createdAt: isoDateSchema,
  createdBy: z.string(),
});
export type LearningStandardEquivalenceResponseDto = z.infer<typeof learningStandardEquivalenceResponseSchema>;

export const learningStandardEquivalenceListSchema = z.object({ items: z.array(learningStandardEquivalenceResponseSchema) });
export type LearningStandardEquivalenceListDto = z.infer<typeof learningStandardEquivalenceListSchema>;
