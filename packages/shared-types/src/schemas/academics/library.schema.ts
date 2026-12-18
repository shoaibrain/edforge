/**
 * School library (#1936): catalogue, copies by barcode, loans, late fines billed through finance.
 * Routes under /academics/library, behind the `library` permission.
 */
import { z } from 'zod';

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const whole = (max: number) => z.number().int().min(0).max(max);

export const librarySchoolQuerySchema = z.object({ schoolId: uuid });
export const libraryTitleQuerySchema = z.object({ schoolId: uuid, q: z.string().trim().max(100).optional() });
export const libraryLoansQuerySchema = z.object({ schoolId: uuid, borrowerId: uuid });
export const libraryFinesQuerySchema = z.object({ schoolId: uuid, status: z.enum(['pending', 'billed', 'waived']).optional() });

export const librarySettingsSchema = z.object({
  loanDays: z.number().int().min(1).max(365),
  graceDays: whole(60),
  finePerDayNpr: whole(10_000),
  maxOpenLoans: z.number().int().min(1).max(50),
  /** 0 means no cap. */
  maxFineNpr: whole(1_000_000),
}).strict();

export const createLibraryTitleSchema = z.object({
  schoolId: uuid,
  title: z.string().trim().min(1).max(300),
  authors: z.array(z.string().trim().min(1).max(150)).max(10).default([]),
  isbn: z.string().trim().max(20).optional(),
  publisher: z.string().trim().max(200).optional(),
  publishedYear: z.number().int().min(1000).max(3000).optional(),
  language: z.string().trim().max(35).optional(),
  subjects: z.array(z.string().trim().min(1).max(80)).max(10).default([]),
  callNumber: z.string().trim().max(50).optional(),
}).strict();
export const updateLibraryTitleSchema = createLibraryTitleSchema.omit({ schoolId: true }).partial().extend({ version: z.number().int().min(1) }).strict();

export const addLibraryCopySchema = z.object({
  schoolId: uuid,
  barcode: z.string().min(1).max(64),
  shelf: z.string().trim().max(50).optional(),
  acquiredOn: isoDate.optional(),
}).strict();

export const setLibraryCopyStatusSchema = z.object({
  schoolId: uuid,
  status: z.enum(['available', 'lost', 'withdrawn']),
  reason: z.string().trim().min(1).max(300),
}).strict();

export const issueLibraryLoanSchema = z.object({
  schoolId: uuid,
  barcode: z.string().min(1).max(64),
  borrowerType: z.enum(['student', 'staff']),
  /** A student id, or a staff member's user id. */
  borrowerId: uuid,
  /** Defaults to today plus the school's loan days. */
  dueOn: isoDate.optional(),
}).strict();

/** `lost: true` closes the loan without the book; `replacementNpr` is what the desk charges for it (whole rupees). */
export const returnLibraryLoanSchema = z.object({
  schoolId: uuid,
  barcode: z.string().min(1).max(64),
  lost: z.boolean().optional(),
  replacementNpr: whole(100_000).optional(),
}).strict().refine((b) => b.replacementNpr === undefined || b.lost === true, { message: 'replacementNpr is only for a lost copy', path: ['replacementNpr'] });
export const waiveLibraryFineSchema = z.object({ schoolId: uuid, reason: z.string().trim().min(1).max(300) }).strict();
/** The finance invoice that now carries the fine as a `library` line. */
export const billLibraryFineSchema = z.object({ schoolId: uuid, invoiceId: uuid }).strict();

export type LibrarySettingsBody = z.infer<typeof librarySettingsSchema>;
export type CreateLibraryTitleBody = z.infer<typeof createLibraryTitleSchema>;
export type UpdateLibraryTitleBody = z.infer<typeof updateLibraryTitleSchema>;
export type AddLibraryCopyBody = z.infer<typeof addLibraryCopySchema>;
export type SetLibraryCopyStatusBody = z.infer<typeof setLibraryCopyStatusSchema>;
export type IssueLibraryLoanBody = z.infer<typeof issueLibraryLoanSchema>;
export type ReturnLibraryLoanBody = z.infer<typeof returnLibraryLoanSchema>;

export const LIBRARY_COPY_STATUSES = ['available', 'on_loan', 'lost', 'withdrawn'] as const;
export type LibraryCopyStatus = (typeof LIBRARY_COPY_STATUSES)[number];
export const LIBRARY_BORROWER_TYPES = ['student', 'staff'] as const;
export type LibraryBorrowerType = (typeof LIBRARY_BORROWER_TYPES)[number];

const stampSchema = z.object({
  schoolId: z.string(),
  createdAt: z.string(),
  createdBy: z.string(),
  updatedAt: z.string(),
  updatedBy: z.string(),
  version: z.number(),
});
const fineTermsSchema = librarySettingsSchema.pick({ graceDays: true, finePerDayNpr: true, maxFineNpr: true });
const borrowerType = z.enum(LIBRARY_BORROWER_TYPES);

export const librarySettingsResponseSchema = librarySettingsSchema;
export type LibrarySettings = z.infer<typeof librarySettingsResponseSchema>;

export const libraryTitleResponseSchema = stampSchema.extend({
  titleId: z.string(),
  title: z.string(),
  authors: z.array(z.string()),
  isbn: z.string().optional(),
  publisher: z.string().optional(),
  publishedYear: z.number().optional(),
  language: z.string().optional(),
  subjects: z.array(z.string()),
  callNumber: z.string().optional(),
  copiesTotal: z.number(),
});
export type LibraryTitleResponse = z.infer<typeof libraryTitleResponseSchema>;

export const libraryCopyResponseSchema = stampSchema.extend({
  titleId: z.string(),
  copyId: z.string(),
  barcode: z.string(),
  status: z.enum(LIBRARY_COPY_STATUSES),
  loanId: z.string().optional(),
  shelf: z.string().optional(),
  acquiredOn: z.string().optional(),
});
export type LibraryCopyResponse = z.infer<typeof libraryCopyResponseSchema>;

export const libraryLoanResponseSchema = stampSchema.extend({
  loanId: z.string(),
  titleId: z.string(),
  copyId: z.string(),
  barcode: z.string(),
  title: z.string(),
  borrowerType,
  borrowerId: z.string(),
  issuedOn: z.string(),
  dueOn: z.string(),
  status: z.enum(['open', 'returned', 'lost']),
  /** The fine terms in force at issue; a later settings change does not reach a loan already out. */
  terms: fineTermsSchema.optional(),
  returnedOn: z.string().optional(),
  daysLate: z.number().optional(),
  fineNpr: z.number().optional(),
});
export type LibraryLoanResponse = z.infer<typeof libraryLoanResponseSchema>;

export const libraryFineResponseSchema = stampSchema.extend({
  loanId: z.string(),
  borrowerType,
  borrowerId: z.string(),
  title: z.string(),
  dueOn: z.string(),
  returnedOn: z.string(),
  chargeableDays: z.number(),
  lateFineNpr: z.number(),
  /** Charged when the borrower lost the copy (set by the desk at the time). */
  replacementNpr: z.number(),
  amountNpr: z.number(),
  status: z.enum(['pending', 'billed', 'waived']),
  /** What the office adds to the student's finance invoice (`customLineItems`). */
  invoiceLine: z.object({ feeType: z.literal('library'), name: z.string(), amount: z.number() }),
  invoiceId: z.string().optional(),
  invoiceLineId: z.string().optional(),
  waivedReason: z.string().optional(),
});
export type LibraryFineResponse = z.infer<typeof libraryFineResponseSchema>;

export const libraryLoanSummarySchema = z.object({
  loanId: z.string(),
  barcode: z.string(),
  title: z.string(),
  borrowerType,
  borrowerId: z.string(),
  issuedOn: z.string(),
  dueOn: z.string(),
  daysOverdue: z.number().optional(),
});
export type LibraryLoanSummary = z.infer<typeof libraryLoanSummarySchema>;

export const libraryTitleListResponseSchema = z.object({ items: z.array(libraryTitleResponseSchema) });
export const libraryTitleDetailResponseSchema = z.object({ title: libraryTitleResponseSchema, copies: z.array(libraryCopyResponseSchema) });
export const libraryBarcodeLookupResponseSchema = z.object({ title: libraryTitleResponseSchema, copy: libraryCopyResponseSchema, loan: libraryLoanResponseSchema.optional() });
export const libraryReturnResponseSchema = z.object({ loan: libraryLoanResponseSchema, fine: libraryFineResponseSchema.optional() });
export const libraryOverdueResponseSchema = z.object({ today: z.string(), items: z.array(libraryLoanSummarySchema) });
export const libraryLoanListResponseSchema = z.object({ items: z.array(libraryLoanSummarySchema) });
export const libraryFineListResponseSchema = z.object({ items: z.array(libraryFineResponseSchema) });
export type LibraryReturnResponse = z.infer<typeof libraryReturnResponseSchema>;
