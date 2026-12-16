/**
 * ACAD-6.B06 (#1263.1) — the generic student import
 * (`POST /academics/students/import`): a dry run, a background job and the
 * per-row outcome the register import already gives (new, update existing,
 * needs a fix, skip, with reasons). Dry run and apply classify every row by
 * the same rule (ADR-08).
 */
import { z } from 'zod';

export const GENERIC_IMPORT_SYNC_MAX_ROWS = 200;
export const GENERIC_IMPORT_MAX_ROWS = 1000;

export const genericStudentImportSchema = z.object({
  /**
   * Rows as the template names them: firstName, lastName, birthDate (YYYY-MM-DD), gender, gradeLevel,
   * guardianName, guardianPhone, guardianEmail, guardianRelationship; a second guardian as guardian2Name,
   * guardian2Phone, guardian2Email, guardian2Relationship; and section, the classroom name (for example `A`)
   * the student joins in every open classroom of their grade in `enrollInAcademicYearId`.
   */
  students: z.array(z.record(z.unknown())).max(GENERIC_IMPORT_MAX_ROWS),
  schoolId: z.string(),
  /** Classify every row and write nothing (up to 1000 rows). With `enrollInAcademicYearId`, returning students are classified for that year. */
  dryRun: z.boolean().optional(),
  /** Run as a background job (up to 1000 rows): 202 with the job id; poll GET /academics/students/import/jobs/:jobId. */
  background: z.boolean().optional(),
  /** On a background job, enroll each created student into this active academic year. */
  enrollInAcademicYearId: z.string().optional(),
});
export type GenericStudentImportDto = z.infer<typeof genericStudentImportSchema>;

export const IMPORT_ROW_OUTCOMES = ['new', 'update', 'fix', 'skip'] as const;
export type ImportRowOutcome = (typeof IMPORT_ROW_OUTCOMES)[number];

export const IMPORT_ROW_REASON_CODES = [
  'empty_row',
  'first_name_required',
  'last_name_required',
  'birth_date_invalid',
  'gender_unknown',
  'grade_required',
  'repeated_in_file',
  'already_here',
  'possible_duplicate',
  'create_failed',
  'enrollment_failed',
  /** ACAD-6.B07 — the row is a student who left; the existing record is re-enrolled (`update`). */
  'returning_student',
  /** ACAD-6.B07 — a returning student, but no year was chosen to re-enroll them into. */
  'returning_needs_year',
  /** ACAD-6.B07 — the row matches more than one record, one of them a leaver: choose explicitly. */
  'ambiguous_match',
  'reenroll_failed',
  /** The row names a section, but no academic year was chosen to place the student in. */
  'section_needs_year',
  /** No open classroom of the row's grade has that section name in the chosen year. */
  'section_not_found',
  /** The student was written, but joining one or more of the section's classrooms was refused. */
  'section_enroll_failed',
  /** The guardian relationship is not one the school can record. */
  'relationship_unknown',
] as const;
export type ImportRowReasonCode = (typeof IMPORT_ROW_REASON_CODES)[number];

export const importRowResultSchema = z.object({
  /** 1-based data row, as `errors[].row` has always been. */
  row: z.number().int().min(1),
  outcome: z.enum(IMPORT_ROW_OUTCOMES),
  reasons: z.array(z.object({
    code: z.enum(IMPORT_ROW_REASON_CODES),
    field: z.string().optional(),
    message: z.string(),
    /** The existing record(s) the row matched. */
    studentIds: z.array(z.string()).optional(),
    /** For repeated_in_file: the earlier row. */
    otherRow: z.number().int().optional(),
  })),
  /** The record written (apply) or matched (skip). */
  studentId: z.string().optional(),
});
export type ImportRowResultDto = z.infer<typeof importRowResultSchema>;

export const genericImportResultSchema = z.object({
  dryRun: z.boolean(),
  imported: z.number().int(),
  enrolled: z.number().int(),
  skipped: z.number().int(),
  errors: z.array(z.object({ row: z.number().int(), field: z.string(), message: z.string() })),
  duplicates: z.array(z.object({ row: z.number().int(), matches: z.array(z.object({ studentId: z.string(), name: z.string(), confidence: z.string() })) })),
  rows: z.array(importRowResultSchema),
  counts: z.object({ new: z.number().int(), update: z.number().int(), fix: z.number().int(), skip: z.number().int() }),
  /** Students placed in their section's classrooms (at least one classroom joined). */
  placed: z.number().int().optional(),
});
export type GenericImportResultDto = z.infer<typeof genericImportResultSchema>;

export const genericImportJobAckSchema = z.object({
  jobId: z.string(),
  status: z.literal('queued'),
  totalRows: z.number().int(),
  schoolId: z.string(),
  enrollInAcademicYearId: z.string().optional(),
});
export type GenericImportJobAckDto = z.infer<typeof genericImportJobAckSchema>;

// ============================================================================
// ACAD-6.B08 (#1263.3) — saved column mappings per school and source
// ============================================================================

/** The import fields a file column can be matched to (the import page's `IMPORT_FIELDS`). */
export const IMPORT_MAPPING_FIELDS = ['firstName', 'lastName', 'fullName', 'dateOfBirth', 'gender', 'gradeLevel', 'section', 'reportingId', 'guardianName', 'guardianPhone', 'guardianEmail', 'guardianRelationship', 'guardian2Name', 'guardian2Phone', 'guardian2Email', 'guardian2Relationship'] as const;
export type ImportMappingField = (typeof IMPORT_MAPPING_FIELDS)[number];

/** A source: `template`, `register`, `other`, or the school's own name for another system, as a slug. */
export const importMappingSourceSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'A lowercase slug of letters, digits, - or _ (up to 40)');

/** PUT /academics/schools/:schoolId/import-mappings/:source — the file header each field reads from. */
export const saveImportMappingSchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  columns: z.object(Object.fromEntries(IMPORT_MAPPING_FIELDS.map((f) => [f, z.string().trim().min(1).max(100).optional()])) as Record<ImportMappingField, z.ZodOptional<z.ZodString>>),
});
export type SaveImportMappingDto = z.infer<typeof saveImportMappingSchema>;

export const importMappingResponseSchema = z.object({
  source: z.string(),
  label: z.string().optional(),
  columns: z.record(z.string()),
  updatedBy: z.string(),
  updatedAt: z.string(),
});
export type ImportMappingResponseDto = z.infer<typeof importMappingResponseSchema>;

export const importMappingListSchema = z.object({ items: z.array(importMappingResponseSchema) });
export type ImportMappingListDto = z.infer<typeof importMappingListSchema>;
