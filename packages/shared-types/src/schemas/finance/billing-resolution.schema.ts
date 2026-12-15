/**
 * Billing resolution — what the server decides a student is billed.
 *
 * Response contracts for the endpoints that let a client show the server's
 * answer instead of recomputing it:
 *   - GET  /finance/schools/:schoolId/students/:studentId/billable-fees
 *   - POST /finance/schools/:schoolId/invoices/preview
 *   - GET  /finance/schools/:schoolId/invoices/bulk-preview?detail=lines
 *   - POST /finance/schools/:schoolId/invoices/bulk-generate (sync result)
 *
 * All three read paths run the same code as invoice generation, so a preview
 * is the bill. Every field is additive to the responses that existed before.
 */

import { z } from 'zod';
import { enrollmentTypeEnum, invoiceStatusEnum } from './common';

export const feeNotApplicableReasonEnum = z.enum(['grade', 'enrollment_type', 'not_assigned']);
export type FeeNotApplicableReason = z.infer<typeof feeNotApplicableReasonEnum>;

/** An invoice that already bills a fee, found by the generation guards. */
export const billedInvoiceRefSchema = z.object({
  invoiceId: z.string(),
  invoiceNumber: z.string(),
  billingPeriod: z.string().optional(),
  status: invoiceStatusEnum,
});
export type BilledInvoiceRef = z.infer<typeof billedInvoiceRefSchema>;

export const billableFeeSchema = z.object({
  feeStructureId: z.string(),
  /**
   * Grade and enrollment type both allow it (an unknown grade or type allows
   * it), and an opt-in fee has an assignment covering today.
   */
  applies: z.boolean(),
  notApplicableReason: feeNotApplicableReasonEnum.optional(),
  /**
   * Present when generation would refuse it as already billed: a one-time fee
   * on any invoice in the academic year (any status), an annual fee on an
   * active or paid invoice in the academic year (any billing period, none
   * needed in the request), or a fee on an active or paid invoice for the
   * requested billing period. A fee counts as billed under any of its ids:
   * identical active copies, copies retired by the dedupe script, and earlier
   * or later versions.
   */
  billed: billedInvoiceRefSchema.optional(),
  /** The fee is billed automatically when the student enrolls. */
  autoAppliedAtEnrollment: z.boolean(),
  /** The student's active agreement replaces this fee's type. */
  agreementCovered: z.object({ agreementId: z.string() }).optional(),
});
export type BillableFee = z.infer<typeof billableFeeSchema>;

export const billableFeesResponseSchema = z.object({
  /** The student's current grade; null when academics could not place them. */
  gradeLevel: z.string().nullable(),
  /**
   * The student's enrollment type for the academic year, in the fees'
   * vocabulary (academics' `new` is `new_admission`). Null when the student
   * has no enrollment that year, or when no fee is limited by enrollment type
   * (then it is not read).
   */
  enrollmentType: enrollmentTypeEnum.nullable(),
  /** Every active fee structure in the academic year. */
  fees: z.array(billableFeeSchema),
});
export type BillableFeesResponse = z.infer<typeof billableFeesResponseSchema>;

export const invoicePreviewLineSchema = z.object({
  /** Absent on agreement and one-off lines. */
  feeStructureId: z.string().optional(),
  kind: z.enum(['fee', 'agreement', 'one_off']),
  name: z.string(),
  /** Unit price; every line has quantity 1. */
  amount: z.number(),
  discount: z.number(),
  discountSource: z.enum(['manual', 'sibling_rule', 'concession_rule']).optional(),
  taxAmount: z.number(),
  total: z.number(),
  /**
   * The student's agreement replaces this fee, so it is not billed. The line
   * carries the catalog price for display and is left out of every total.
   */
  suppressed: z.boolean().optional(),
});
export type InvoicePreviewLine = z.infer<typeof invoicePreviewLineSchema>;

export const invoiceBlockerCodeEnum = z.enum([
  'DUPLICATE_PERIOD',
  'DUPLICATE_ONE_TIME',
  'AGREEMENT_ACTIVE',
  'NOT_APPLICABLE',
  'DISCOUNT_EXCEEDS_LINE',
  'FEE_PRICED_BY_AGREEMENT',
  'FEE_NOT_ASSIGNED',
]);
export type InvoiceBlockerCode = z.infer<typeof invoiceBlockerCodeEnum>;

/** A reason generation would refuse this invoice, as the preview reports it instead of throwing. */
export const invoiceBlockerSchema = z.object({
  code: invoiceBlockerCodeEnum,
  message: z.string(),
  invoiceId: z.string().optional(),
  invoiceNumber: z.string().optional(),
  feeStructureIds: z.array(z.string()).optional(),
});
export type InvoiceBlocker = z.infer<typeof invoiceBlockerSchema>;

/** Something the operator should know about the invoice that does not stop it. */
export const invoiceNoticeSchema = z.object({
  code: z.enum(['JOIN_DATE_UNVERIFIED', 'ALREADY_PRICED_BY_AGREEMENT']),
  message: z.string(),
  feeStructureIds: z.array(z.string()).optional(),
});
export type InvoiceNotice = z.infer<typeof invoiceNoticeSchema>;

export const invoicePreviewResponseSchema = z.object({
  lines: z.array(invoicePreviewLineSchema),
  subtotal: z.number(),
  discountTotal: z.number(),
  taxTotal: z.number(),
  total: z.number(),
  /**
   * The account balance the invoice would state as brought forward if issued
   * now. Absent when there is none or `includeBalanceBroughtForward` is false.
   */
  balanceBroughtForward: z.number().optional(),
  /** Empty when generation would succeed. */
  blockers: z.array(invoiceBlockerSchema),
  /** Absent when there is nothing to say. */
  notices: z.array(invoiceNoticeSchema).optional(),
});
export type InvoicePreviewResponse = z.infer<typeof invoicePreviewResponseSchema>;

export const bulkPreviewStudentStatusEnum = z.enum([
  'billable',
  'duplicate',
  'agreement_blocked',
  'no_applicable_fees',
  'zero_total',
  /** This student's preview could not be computed; see `error`. Not in the totals. */
  'unavailable',
]);
export type BulkPreviewStudentStatus = z.infer<typeof bulkPreviewStudentStatusEnum>;

/** One row of `bulk-preview?detail=lines` `students[]`. */
export const bulkPreviewStudentDetailSchema = z.object({
  studentId: z.string(),
  /** From the school's student roster; absent when the roster does not name the student. */
  studentName: z.string().optional(),
  studentNumber: z.string().optional(),
  billingSource: z.enum(['standard', 'agreement', 'mixed']),
  coveredFeeTypes: z.array(z.string()).optional(),
  suppressedFeeStructureIds: z.array(z.string()).optional(),
  agreementAmount: z.number().optional(),
  agreementBlocked: z.boolean().optional(),
  status: bulkPreviewStudentStatusEnum.optional(),
  gradeLevel: z.string().nullable().optional(),
  enrollmentType: enrollmentTypeEnum.nullable().optional(),
  /** The invoice that already bills the student; `status` is that invoice's status. */
  duplicateInvoice: z.object({
    invoiceId: z.string(),
    invoiceNumber: z.string(),
    status: invoiceStatusEnum.optional(),
  }).optional(),
  /** What the student's invoice would carry. Empty unless `status` is billable or agreement_blocked. */
  lines: z.array(invoicePreviewLineSchema).optional(),
  /** The invoice total; 0 unless `status` is billable. */
  total: z.number().optional(),
  error: z.string().optional(),
  /** Set once the student was priced: the one-student preview's blockers (e.g. FEE_PRICED_BY_AGREEMENT). */
  blockers: z.array(invoiceBlockerSchema).optional(),
  /** e.g. ALREADY_PRICED_BY_AGREEMENT; absent when there is nothing to say. */
  notices: z.array(invoiceNoticeSchema).optional(),
});
export type BulkPreviewStudentDetail = z.infer<typeof bulkPreviewStudentDetailSchema>;

/**
 * #554 — Under `detail=lines`, `bulkPreview` excludes `unavailable` rows from
 * `eligibleCount` (in addition to `duplicate`, `agreement_blocked`, and
 * `no_applicable_fees`; `zero_total` remains eligible) and reports their count
 * in top-level `unpriceableCount`.
 */
export const bulkPreviewTotalsSchema = z.object({
  /** Invoices the run would create: students with status billable. */
  invoices: z.number(),
  /** Students the selection resolved to. */
  students: z.number(),
  /** Sum of the billable students' totals. */
  total: z.number(),
});
export type BulkPreviewTotals = z.infer<typeof bulkPreviewTotalsSchema>;

export const bulkSkipReasonEnum = z.enum([
  'duplicate',
  'zero_total',
  'agreement_blocked',
  'no_applicable_fees',
  /** The student belongs to another school (F-19). */
  'student_not_in_school',
]);
export type BulkSkipReason = z.infer<typeof bulkSkipReasonEnum>;

export const bulkSkippedStudentSchema = z.object({
  studentId: z.string(),
  reason: bulkSkipReasonEnum,
  /** The invoice that already bills the student (duplicate, agreement_blocked). */
  invoiceId: z.string().optional(),
});
export type BulkSkippedStudent = z.infer<typeof bulkSkippedStudentSchema>;

export const bulkGenerateErrorSchema = z.object({
  studentId: z.string(),
  reason: z.string(),
});
export type BulkGenerateError = z.infer<typeof bulkGenerateErrorSchema>;

/** The synchronous `bulk-generate` response (≤ the sync threshold). */
export const bulkGenerateSyncResultSchema = z.object({
  generated: z.number(),
  skipped: z.number(),
  /** One entry per student whose invoice failed. Was `string[]` before. */
  errors: z.array(bulkGenerateErrorSchema),
  resolvedStudentCount: z.number().optional(),
  invoiceIds: z.array(z.string()),
  skippedStudents: z.array(bulkSkippedStudentSchema),
});
export type BulkGenerateSyncResult = z.infer<typeof bulkGenerateSyncResultSchema>;
