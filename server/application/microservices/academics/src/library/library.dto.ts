import { createZodDto } from 'nestjs-zod';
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

export class LibrarySchoolQueryDto extends createZodDto(librarySchoolQuerySchema) {}
export class LibraryTitleQueryDto extends createZodDto(libraryTitleQuerySchema) {}
export class LibraryLoansQueryDto extends createZodDto(libraryLoansQuerySchema) {}
export class LibraryFinesQueryDto extends createZodDto(libraryFinesQuerySchema) {}
export class LibrarySettingsDto extends createZodDto(librarySettingsSchema) {}
export class CreateLibraryTitleDto extends createZodDto(createLibraryTitleSchema) {}
export class UpdateLibraryTitleDto extends createZodDto(updateLibraryTitleSchema) {}
export class AddLibraryCopyDto extends createZodDto(addLibraryCopySchema) {}
export class SetLibraryCopyStatusDto extends createZodDto(setLibraryCopyStatusSchema) {}
export class IssueLibraryLoanDto extends createZodDto(issueLibraryLoanSchema) {}
export class ReturnLibraryLoanDto extends createZodDto(returnLibraryLoanSchema) {}
export class WaiveLibraryFineDto extends createZodDto(waiveLibraryFineSchema) {}
export class BillLibraryFineDto extends createZodDto(billLibraryFineSchema) {}
