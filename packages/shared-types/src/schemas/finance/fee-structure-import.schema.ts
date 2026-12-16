/**
 * #1939 / C8.1 — a school's fee list from one sheet
 * (`POST /finance/schools/:schoolId/fee-structures?action=import`). Each row
 * is one fee for the chosen academic year. A rerun converges: a fee the year
 * already has is skipped, never changed.
 */
import { z } from 'zod';

export const FEE_STRUCTURE_IMPORT_MAX_ROWS = 100;

export const feeStructureImportSchema = z.object({
  academicYearId: z.string().uuid(),
  /** Rows: name, feeType, amount, frequency, and optional grades ("1, 2, 3"; blank or "all" = every grade), optional ("yes" = only students given the fee) and description. */
  rows: z.array(z.record(z.unknown())).min(1).max(FEE_STRUCTURE_IMPORT_MAX_ROWS),
  /** Check every row and write nothing. */
  dryRun: z.boolean().optional(),
});
export type FeeStructureImportDto = z.infer<typeof feeStructureImportSchema>;

export const FEE_STRUCTURE_IMPORT_OUTCOMES = ['new', 'fix', 'skip'] as const;

export const FEE_STRUCTURE_IMPORT_REASON_CODES = [
  'empty_row',
  'name_invalid',
  'fee_type_invalid',
  'amount_invalid',
  'frequency_invalid',
  'grade_unknown',
  'optional_invalid',
  'description_too_long',
  'repeated_in_file',
  /** The year already has this exact fee. */
  'already_exists',
  /** The year has a fee of this type and name with a different amount, frequency or grades; change it on the fee itself. */
  'name_taken',
] as const;
export type FeeStructureImportReasonCode = (typeof FEE_STRUCTURE_IMPORT_REASON_CODES)[number];

export const feeStructureImportRowSchema = z.object({
  row: z.number().int().min(1),
  outcome: z.enum(FEE_STRUCTURE_IMPORT_OUTCOMES),
  reasons: z.array(z.object({
    code: z.enum(FEE_STRUCTURE_IMPORT_REASON_CODES),
    field: z.string().optional(),
    message: z.string(),
    otherRow: z.number().int().optional(),
  })),
  name: z.string().optional(),
  /** The created fee, or the existing one a skip matched. */
  feeStructureId: z.string().optional(),
});
export type FeeStructureImportRowDto = z.infer<typeof feeStructureImportRowSchema>;

export const feeStructureImportResultSchema = z.object({
  dryRun: z.boolean(),
  academicYear: z.string(),
  /** Fees created. */
  written: z.number().int(),
  rows: z.array(feeStructureImportRowSchema),
  counts: z.object({ new: z.number().int(), fix: z.number().int(), skip: z.number().int() }),
});
export type FeeStructureImportResultDto = z.infer<typeof feeStructureImportResultSchema>;
