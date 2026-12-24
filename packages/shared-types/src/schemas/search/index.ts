import { z } from 'zod';

/**
 * #2401 — one search across a school. Each service answers for its own kinds
 * (identity: staff; academics: students, contacts, sections; finance:
 * invoices, receipts) in this envelope, and the page asks all three at once.
 * Rows carry no phone number or email.
 */
export const globalSearchKindSchema = z.enum(['student', 'staff', 'contact', 'section', 'invoice', 'receipt']);
export type GlobalSearchKind = z.infer<typeof globalSearchKindSchema>;

export const globalSearchGroupKeySchema = z.enum(['students', 'staff', 'contacts', 'sections', 'invoices', 'receipts']);
export type GlobalSearchGroupKey = z.infer<typeof globalSearchGroupKeySchema>;

/** What the page needs to open the record a row names. */
export const globalSearchOpenSchema = z.object({
  studentId: z.string().optional(),
  staffId: z.string().optional(),
  guardianId: z.string().optional(),
  sectionId: z.string().optional(),
  invoiceId: z.string().optional(),
  paymentId: z.string().optional(),
});

/**
 * A student row's facts, so the page can write its second line in the
 * reader's language. `classSection` is the class letter for the year ("B" in
 * "Grade 8 B"), present only where class sections are on
 * (`acadStudentClassSection`) and the student has one.
 */
export const globalSearchStudentFactsSchema = z.object({
  gradeLevel: z.string().optional(),
  classSection: z.string().optional(),
  studentNumber: z.string().optional(),
});

/**
 * An invoice row's facts, so the page can write "$4,500 · 11 days late".
 * `isOverdue` and `daysLate` come from the school's own day (tenant time
 * zone), so the page never counts days with the device's clock.
 */
export const globalSearchInvoiceFactsSchema = z.object({
  studentName: z.string().optional(),
  billingPeriod: z.string().optional(),
  amountDue: z.number(),
  currency: z.string(),
  dueDate: z.string(),
  status: z.string(),
  isOverdue: z.boolean().optional(),
  /** Whole days past `dueDate`; present only while the invoice is overdue. */
  daysLate: z.number().int().min(1).optional(),
});

export const globalSearchRowSchema = z.object({
  id: z.string(),
  kind: globalSearchKindSchema,
  schoolId: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  open: globalSearchOpenSchema,
  student: globalSearchStudentFactsSchema.optional(),
  invoice: globalSearchInvoiceFactsSchema.optional(),
});
export type GlobalSearchRowDto = z.infer<typeof globalSearchRowSchema>;

export const globalSearchGroupSchema = z.object({
  items: z.array(globalSearchRowSchema),
  hasMore: z.boolean(),
  /** The group's read failed; the other groups are still answered. */
  unavailable: z.literal(true).optional(),
});
export type GlobalSearchGroupDto = z.infer<typeof globalSearchGroupSchema>;

/** A group the caller cannot open is absent from `groups`. */
export const globalSearchResponseSchema = z.object({
  schoolId: z.string(),
  q: z.string(),
  groups: z.record(globalSearchGroupKeySchema, globalSearchGroupSchema),
});
export type GlobalSearchResponseDto = z.infer<typeof globalSearchResponseSchema>;

export const GLOBAL_SEARCH_DEFAULT_LIMIT = 5;

export const globalSearchQuerySchema = z.object({
  q: z.string().trim().min(2).max(100),
  limit: z.coerce.number().int().min(1).max(20).default(GLOBAL_SEARCH_DEFAULT_LIMIT),
});
export type GlobalSearchQueryDto = z.infer<typeof globalSearchQuerySchema>;
