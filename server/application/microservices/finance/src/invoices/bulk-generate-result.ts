import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { BulkSkippedStudent, InvoiceStatus } from '@aibrains/shared-types';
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
  /** The status of that invoice, e.g. a draft the operator can still issue. */
  status: InvoiceStatus;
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

/**
 * The skip for a generation that refused the student with 404
 * STUDENT_NOT_IN_SCHOOL (academics places them at another school, F-19), or
 * null for any other error. The rest of the run goes on.
 */
export function studentNotInSchoolSkip(studentId: string, err: unknown): BulkSkippedStudent | null {
  if (!(err instanceof NotFoundException)) return null;
  const body = err.getResponse() as { code?: string } | string;
  if (typeof body !== 'object' || body?.code !== FinanceErrors.STUDENT_NOT_IN_SCHOOL) return null;
  return { studentId, reason: 'student_not_in_school' };
}

const PRO_RATE_REFUSALS: ReadonlySet<string> = new Set([
  FinanceErrors.BILLED_BEFORE_JOINING,
  FinanceErrors.JOIN_DATE_OUTSIDE_YEAR,
  FinanceErrors.BILLING_PERIOD_NOT_MAPPED,
]);

/**
 * The skip for a generation that pro-rating refused (a period before the
 * student joined, a join date outside the year, a period that names no month
 * or term), or null for any other error. The bulk preview reports the same
 * students as having no applicable fee, so the run matches it.
 */
export function proRateRefusalSkip(studentId: string, err: unknown): BulkSkippedStudent | null {
  if (!(err instanceof BadRequestException)) return null;
  const body = err.getResponse() as { code?: string } | string;
  if (typeof body !== 'object' || !body?.code || !PRO_RATE_REFUSALS.has(body.code)) return null;
  return { studentId, reason: 'no_applicable_fees' };
}

/**
 * The skip for a generation the period claim refused (another invoice for
 * the same student, fee and period committed first, review #4), or null for
 * any other error: the student is already billed, as a duplicate is.
 */
export function periodClaimSkip(studentId: string, err: unknown): BulkSkippedStudent | null {
  if (!(err instanceof ConflictException)) return null;
  const body = err.getResponse() as { code?: string } | string;
  if (typeof body !== 'object' || (body?.code !== 'DUPLICATE_PERIOD' && body?.code !== FinanceErrors.FEE_PRICED_BY_AGREEMENT)) return null;
  const invoiceId = (body as { invoiceId?: string }).invoiceId;
  return { studentId, reason: 'duplicate', ...(invoiceId ? { invoiceId } : {}) };
}

