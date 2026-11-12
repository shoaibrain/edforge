import { ConflictException } from '@nestjs/common';
import { FinanceErrors } from '../common/errors/finance-errors';

export type BulkSkipReason =
  | 'duplicate'
  | 'zero_total'
  | 'agreement_blocked'
  | 'no_applicable_fees';

/** A student a bulk run passed over, and why. Shared by the sync response and the job result. */
export interface BulkSkippedStudent {
  studentId: string;
  reason: BulkSkipReason;
  /** The invoice behind the skip: the existing one for `duplicate`, the agreement's for `agreement_blocked` when known. */
  invoiceId?: string;
}

/** What a bulk run produced: every draft it created, and every student it passed over. */
export interface BulkGenerateResult {
  invoiceIds: string[];
  skippedStudents: BulkSkippedStudent[];
}

/** Response of a synchronous `POST /invoices/bulk-generate` (at or under the sync threshold). */
export interface BulkGenerateSyncResult extends BulkGenerateResult {
  generated: number;
  skipped: number;
  errors: string[];
  resolvedStudentCount?: number;
}

/** A student `bulk-preview` found already billed for the period with the requested fees. */
export interface BulkPreviewDuplicate {
  studentId: string;
  invoiceId: string;
  invoiceNumber: string;
}

/**
 * The skip for a generation that refused the student with 409
 * AGREEMENT_ACTIVE, or null for any other error. That refusal means the
 * student's agreement already priced this term, which `bulk-preview` reports
 * as not eligible, so a bulk run records it as a skip rather than a failure.
 */
export function agreementBlockedSkip(studentId: string, err: unknown): BulkSkippedStudent | null {
  if (!(err instanceof ConflictException)) return null;
  const body = err.getResponse() as { code?: string; existingInvoiceId?: string } | string;
  if (typeof body !== 'object' || body?.code !== FinanceErrors.AGREEMENT_ACTIVE) return null;
  return {
    studentId,
    reason: 'agreement_blocked',
    ...(body.existingInvoiceId ? { invoiceId: body.existingInvoiceId } : {}),
  };
}
