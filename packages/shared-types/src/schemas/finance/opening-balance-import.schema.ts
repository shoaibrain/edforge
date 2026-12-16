/**
 * #1939 / #1958 — previous dues from the school's old books in one file
 * (`POST /finance/schools/:schoolId/student-accounts/opening-balances/import`).
 * Each row is one student's previous balance, set by the same rule as the
 * one-account `PUT .../opening-balance`. The client resolves each row to its
 * student id from the roster before sending.
 */
import { z } from 'zod';

/** One request; a longer file is sent in parts. A rerun converges: an unchanged balance is skipped. */
export const OPENING_BALANCE_IMPORT_MAX_ROWS = 100;

export const openingBalanceImportSchema = z.object({
  /** Rows: studentId, amount (a number, or text such as "1,500.50"), and optional asOf (YYYY-MM-DD) and note. */
  rows: z.array(z.record(z.unknown())).min(1).max(OPENING_BALANCE_IMPORT_MAX_ROWS),
  /** The date of a row with none: the day the old books were closed. */
  asOf: z.string().date(),
  /** Check every row and write nothing. */
  dryRun: z.boolean().optional(),
});
export type OpeningBalanceImportDto = z.infer<typeof openingBalanceImportSchema>;

export const OPENING_BALANCE_IMPORT_OUTCOMES = ['new', 'update', 'fix', 'skip'] as const;

export const OPENING_BALANCE_IMPORT_REASON_CODES = [
  'empty_row',
  'student_id_invalid',
  'amount_invalid',
  'as_of_invalid',
  'as_of_future',
  'note_too_long',
  'repeated_in_file',
  /** The student could not be confirmed as a student of this school. */
  'student_not_in_school',
  /** The account already has this previous balance. */
  'unchanged',
  /** Refused by the one-account rule; the reason carries its code (for example OPENING_BALANCE_HAS_HISTORY). */
  'set_refused',
] as const;
export type OpeningBalanceImportReasonCode = (typeof OPENING_BALANCE_IMPORT_REASON_CODES)[number];

export const openingBalanceImportRowSchema = z.object({
  row: z.number().int().min(1),
  outcome: z.enum(OPENING_BALANCE_IMPORT_OUTCOMES),
  reasons: z.array(z.object({
    code: z.enum(OPENING_BALANCE_IMPORT_REASON_CODES),
    field: z.string().optional(),
    message: z.string(),
    /** For set_refused: the one-account rule's error code. */
    errorCode: z.string().optional(),
    otherRow: z.number().int().optional(),
  })),
  studentId: z.string().optional(),
  accountId: z.string().optional(),
  amount: z.number().optional(),
  /** The previous balance before this row, when one was set. */
  previousAmount: z.number().optional(),
});
export type OpeningBalanceImportRowDto = z.infer<typeof openingBalanceImportRowSchema>;

export const openingBalanceImportResultSchema = z.object({
  dryRun: z.boolean(),
  /** Accounts whose previous balance was written. */
  written: z.number().int(),
  rows: z.array(openingBalanceImportRowSchema),
  counts: z.object({ new: z.number().int(), update: z.number().int(), fix: z.number().int(), skip: z.number().int() }),
});
export type OpeningBalanceImportResultDto = z.infer<typeof openingBalanceImportResultSchema>;
