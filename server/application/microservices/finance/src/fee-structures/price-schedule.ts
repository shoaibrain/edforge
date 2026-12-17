import { billedPeriodOf, termOfLabel, type ProRateYear } from '../common/services/pro-rate.service';
import type { TaxType } from '@aibrains/shared-types';

/**
 * #1512 — a price a fee takes from a date. Kept on the fee that is listed and
 * billed by id; the version row `feeStructureId` holds the change's reason and
 * history. Entries are in date order.
 */
export interface ScheduledPrice {
  feeStructureId: string;
  effectiveFrom: string;
  amount: number;
  taxRate: number;
  taxType: TaxType;
}

export interface PricedFee {
  amount: number;
  taxRate: number;
  taxType: TaxType;
  priceSchedule?: ScheduledPrice[];
}

/** The scheduled price in force on `date`, or undefined when the fee's own price is. */
export function scheduledPriceOn(fee: Pick<PricedFee, 'priceSchedule'>, date: string): ScheduledPrice | undefined {
  let inForce: ScheduledPrice | undefined;
  for (const entry of fee.priceSchedule ?? []) {
    if (entry.effectiveFrom <= date) inForce = entry;
  }
  return inForce;
}

/** The fee with the price in force on `date`; the same object when its own price is. */
export function withPriceOn<T extends PricedFee>(fee: T, date: string): T {
  const entry = scheduledPriceOn(fee, date);
  return entry ? { ...fee, amount: entry.amount, taxRate: entry.taxRate, taxType: entry.taxType } : fee;
}

/** A change whose date is still ahead of `today`. */
export function pendingPrice(fee: Pick<PricedFee, 'priceSchedule'>, today: string): ScheduledPrice | undefined {
  return (fee.priceSchedule ?? []).find((entry) => entry.effectiveFrom > today);
}

/**
 * The first day of the period a bill is for: the period's start when it names
 * a month or term of the year, the bill's date when it names none, and null
 * when it names something else.
 */
export function billDateOf(billingPeriod: string | undefined, billDate: string, year: ProRateYear | undefined): string | null {
  if (!billingPeriod?.trim()) return billDate.slice(0, 10);
  if (!year) return null;
  const term = year.terms?.length ? termOfLabel(billingPeriod, year.terms, year) : undefined;
  return term?.start ?? billedPeriodOf(billingPeriod, year)?.range.start ?? null;
}

/**
 * The last day of the period an invoice billed, to tell whether it priced the
 * fee on or after a change's date; null when its period names no month or term.
 */
export function billedThrough(billingPeriod: string | undefined, billDate: string, year: ProRateYear | undefined): string | null {
  if (!billingPeriod?.trim()) return billDate.slice(0, 10);
  if (!year) return null;
  const term = year.terms?.length ? termOfLabel(billingPeriod, year.terms, year) : undefined;
  return term?.end ?? billedPeriodOf(billingPeriod, year)?.range.end ?? null;
}
