/**
 * #1939 / #1958 — the staff import (`POST /staff/import`): a school's staff
 * list from a spreadsheet, classified row by row (new, needs a fix, skip) by
 * one rule for the dry run and the apply, as the student import does. No
 * logins are created; each staff member gets one later from their profile.
 */
import { z } from 'zod';
import { samePersonCandidateSchema } from './same-person.schema';

export const STAFF_IMPORT_MAX_ROWS = 200;

export const staffImportSchema = z.object({
  schoolId: z.string().uuid(),
  /**
   * Rows as the template names them: firstName, lastName, email, phone, role, title, hireDate (YYYY-MM-DD),
   * gender, staffUniqueId. role defaults to teacher; hireDate to the school's today; staffUniqueId is
   * generated from the initials when absent.
   */
  rows: z.array(z.record(z.unknown())).min(1).max(STAFF_IMPORT_MAX_ROWS),
  /** Classify every row and write nothing. */
  dryRun: z.boolean().optional(),
});
export type StaffImportDto = z.infer<typeof staffImportSchema>;

export const STAFF_IMPORT_OUTCOMES = ['new', 'fix', 'skip'] as const;

export const STAFF_IMPORT_REASON_CODES = [
  'empty_row',
  'first_name_required',
  'last_name_required',
  'email_invalid',
  'role_unknown',
  'gender_unknown',
  'hire_date_invalid',
  /** The email belongs to a staff member already here. */
  'already_here',
  /** An earlier row of the file has the same email. */
  'repeated_in_file',
  /** The staff id is used by another staff member or an earlier row. */
  'staff_id_taken',
  'create_failed',
  'same_person',
] as const;
export type StaffImportReasonCode = (typeof STAFF_IMPORT_REASON_CODES)[number];

export const staffImportRowResultSchema = z.object({
  /** 1-based data row. */
  row: z.number().int().min(1),
  outcome: z.enum(STAFF_IMPORT_OUTCOMES),
  reasons: z.array(z.object({
    code: z.enum(STAFF_IMPORT_REASON_CODES),
    field: z.string().optional(),
    /** With `same_person`: who the row could be. Answer in the row's `differentFrom`. */
    candidates: z.array(samePersonCandidateSchema).optional(),
    message: z.string(),
    otherRow: z.number().int().optional(),
  })),
  /** The staff member written (apply) or matched (skip). */
  staffId: z.string().optional(),
  /** The staff id the row is (or would be) written with. */
  staffUniqueId: z.string().optional(),
});
export type StaffImportRowResultDto = z.infer<typeof staffImportRowResultSchema>;

export const staffImportResultSchema = z.object({
  dryRun: z.boolean(),
  imported: z.number().int(),
  rows: z.array(staffImportRowResultSchema),
  counts: z.object({ new: z.number().int(), fix: z.number().int(), skip: z.number().int() }),
});
export type StaffImportResultDto = z.infer<typeof staffImportResultSchema>;
