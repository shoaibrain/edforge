import { BadRequestException } from '@nestjs/common';
import { normaliseBillingPeriod } from './billing-period';
import { FinanceErrors } from '../errors/finance-errors';

interface PricedFee {
  feeStructureId: string;
  name: string;
  frequency?: string;
  amount: number;
  amountVaries?: boolean;
}

/**
 * Billed once a year whatever the period: annual and one-time fees. A fee
 * with no set price is one-time in name only (a second field trip is a second
 * bill), so it is guarded by its billing period like a recurring fee.
 */
export function billedOnce(fee: { frequency?: string; amountVaries?: boolean }): boolean {
  return fee.frequency === 'annual' || (fee.frequency === 'one_time' && !fee.amountVaries);
}

const refuse = (code: string, message: string) => new BadRequestException({ code, message });

/**
 * The requested fees at what this bill charges: a fee with no set price takes
 * the amount sent for it, and is never billed without one.
 */
export function priceVaryingFees<T extends PricedFee>(
  fees: T[],
  request: { feeAmounts?: ReadonlyArray<{ feeStructureId: string; amount: number }>; billingPeriod?: string },
  switchOn: boolean,
): T[] {
  const amounts = new Map((request.feeAmounts ?? []).map((a) => [a.feeStructureId, a.amount]));
  const varying = fees.filter((fee) => fee.amountVaries);
  const stray = [...amounts.keys()].filter((id) => !varying.some((fee) => fee.feeStructureId === id));
  if (stray.length > 0) {
    throw refuse(FinanceErrors.FEE_AMOUNT_NOT_ALLOWED, 'An amount can be typed only for a fee with no set price on this bill.');
  }
  if (varying.length === 0) return fees;
  const names = varying.map((fee) => fee.name).join(', ');
  if (!switchOn) throw refuse(FinanceErrors.VARYING_FEE_INVALID, `Fees with no set price are switched off, so ${names} cannot be billed.`);
  if (varying.length !== fees.length) {
    throw refuse(FinanceErrors.VARYING_FEE_OWN_BILL, `Bill ${names} on its own bill, not with fees that have a set price.`);
  }
  const period = normaliseBillingPeriod(request.billingPeriod ?? '');
  if (!period || period === 'enrollment') {
    throw refuse(FinanceErrors.VARYING_FEE_PERIOD_REQUIRED, `Name what ${names} is for, such as "Museum trip".`);
  }
  return fees.map((fee) => {
    const amount = amounts.get(fee.feeStructureId);
    if (!amount) throw refuse(FinanceErrors.FEE_AMOUNT_REQUIRED, `Enter the amount for ${fee.name}.`);
    return { ...fee, amount };
  });
}

/**
 * A bulk run's amounts for the fees one student is billed: the run names one
 * amount per fee, and a student may not take every fee in it.
 */
export function amountsFor(
  feeAmounts: ReadonlyArray<{ feeStructureId: string; amount: number }> | undefined,
  feeStructureIds: readonly string[],
): Array<{ feeStructureId: string; amount: number }> | undefined {
  const own = feeAmounts?.filter((a) => feeStructureIds.includes(a.feeStructureId));
  return own?.length ? own : undefined;
}
