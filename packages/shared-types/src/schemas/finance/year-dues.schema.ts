/**
 * Year rollover, dues step (#1944 ROLL-3): GET .../student-accounts?view=year-dues.
 * Read-only: open invoices already carry into the new year, so nothing is written.
 */
import { z } from 'zod';

export const YEAR_DUES_MAX_LIMIT = 500;

export const yearDuesQuerySchema = z.object({
  /** The year being closed. */
  academicYear: z.string().trim().min(1).max(40),
  academicYearId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(YEAR_DUES_MAX_LIMIT).default(100),
  cursor: z.string().regex(/^\d{1,6}$/).optional(),
});
export type YearDuesQuery = z.input<typeof yearDuesQuerySchema>;

export const yearDuesInvoiceSchema = z.object({
  invoiceId: z.string(),
  invoiceNumber: z.string(),
  dueDate: z.string().optional(),
  amountDue: z.number(),
  status: z.string(),
});

export const yearDuesStudentSchema = z.object({
  studentId: z.string(),
  studentName: z.string().optional(),
  /** Unpaid on invoices of the year being closed. */
  yearDue: z.number(),
  /** Unpaid on invoices of other years, already owed before this one. */
  otherYearsDue: z.number(),
  invoices: z.array(yearDuesInvoiceSchema),
});
export type YearDuesStudent = z.infer<typeof yearDuesStudentSchema>;

export const yearDuesProposalSchema = z.object({
  academicYear: z.string(),
  writes: z.literal('none'),
  totals: z.object({ students: z.number(), yearDue: z.number(), otherYearsDue: z.number(), invoices: z.number() }),
  items: z.array(yearDuesStudentSchema),
  nextCursor: z.string().optional(),
});
export type YearDuesProposal = z.infer<typeof yearDuesProposalSchema>;
