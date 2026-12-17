import { BadRequestException } from '@nestjs/common';
import { FinanceErrors } from '../common/errors/finance-errors';

export type NotBillableReason = 'deleted' | 'inactive' | 'other_year';

interface BillableFields {
  feeStructureId: string;
  name: string;
  academicYear?: string;
  academicYearId?: string;
  isActive?: boolean;
  deletedAt?: string;
}

export const sameYear = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Why a fee structure cannot be billed for `academicYear`, or null when it
 * can. With the year's id, a fee that carries one is compared by id, so a
 * renamed year still bills the fees created under its old name; the label is
 * the fallback for fees without an id.
 */
export function notBillableReason(
  fee: BillableFields,
  academicYear: string | undefined,
  academicYearId?: string,
): NotBillableReason | null {
  if (fee.deletedAt) return 'deleted';
  // A financial edit deactivates the old version, so this also covers a superseded one.
  if (fee.isActive === false) return 'inactive';
  if (academicYear && fee.academicYear) {
    const otherYear = academicYearId && fee.academicYearId
      ? fee.academicYearId !== academicYearId
      : !sameYear(fee.academicYear, academicYear);
    if (otherYear) return 'other_year';
  }
  return null;
}

const REASON_TEXT: Record<NotBillableReason, string> = {
  deleted: 'has been deleted',
  inactive: 'is inactive or has been replaced by a newer version; bill the current version',
  other_year: 'belongs to another academic year',
};

/**
 * 400 FEE_STRUCTURE_NOT_BILLABLE naming every fee that cannot be billed for
 * `academicYear`, so an old version, a deleted fee or another year's fee is
 * never billed by id.
 */
export function assertFeesBillable(
  fees: readonly BillableFields[],
  academicYear: string | undefined,
  academicYearId?: string,
): void {
  const refused = fees
    .map((fee) => ({ fee, reason: notBillableReason(fee, academicYear, academicYearId) }))
    .filter((r): r is { fee: BillableFields; reason: NotBillableReason } => r.reason !== null);
  if (refused.length === 0) return;
  throw new BadRequestException({
    code: FinanceErrors.FEE_STRUCTURE_NOT_BILLABLE,
    message: refused
      .map(({ fee, reason }) =>
        reason === 'other_year'
          ? `${fee.name} ${REASON_TEXT[reason]} (${fee.academicYear}, not ${academicYear})`
          : `${fee.name} ${REASON_TEXT[reason]}`,
      )
      .join('; '),
    params: { fees: refused.map(({ fee, reason }) => ({ feeStructureId: fee.feeStructureId, reason })) },
  });
}

const PERIODIC = new Set(['monthly', 'quarterly', 'term']);

/**
 * F-10: a monthly, quarterly or termly fee billed with no billing period escapes the
 * period duplicate guard (it compares periods), so the same month could be
 * billed again. 400 BILLING_PERIOD_REQUIRED when such a fee has no period.
 */
export function assertPeriodForPeriodicFees(
  fees: ReadonlyArray<{ feeStructureId: string; name: string; frequency?: string }>,
  billingPeriod: string | undefined,
): void {
  if (billingPeriod && billingPeriod.trim()) return;
  const periodic = fees.filter((fee) => fee.frequency && PERIODIC.has(fee.frequency));
  if (periodic.length === 0) return;
  throw new BadRequestException({
    code: FinanceErrors.BILLING_PERIOD_REQUIRED,
    message: `${periodic.map((fee) => fee.name).join(', ')} ${periodic.length === 1 ? 'is' : 'are'} billed by period; choose the billing period`,
    params: { feeStructureIds: periodic.map((fee) => fee.feeStructureId) },
  });
}
