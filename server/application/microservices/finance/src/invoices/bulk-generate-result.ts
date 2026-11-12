import { ConflictException } from '@nestjs/common';
import type { BulkSkippedStudent } from '@aibrains/shared-types';
import { FinanceErrors } from '../common/errors/finance-errors';

/** What a bulk run produced: every draft it created, and every student it passed over (the job result). */
export interface BulkGenerateResult {
  invoiceIds: string[];
  skippedStudents: BulkSkippedStudent[];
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
