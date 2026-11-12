/**
 * Pro-Rate Service
 *
 * Calculates proportional amounts for mid-term enrollment.
 */

import { Injectable } from '@nestjs/common';
import type { FeeFrequency } from '@aibrains/shared-types';

export interface ProRateParams {
  fullAmount: number;
  termStartDate: string;
  termEndDate: string;
  enrollmentDate: string;
  frequency: FeeFrequency;
  proRateEnabled: boolean;
}

/**
 * Calculate pro-rated amount for mid-term enrollment.
 *
 * - one_time fees: always full amount
 * - monthly fees: full month amount (no partial months)
 * - quarterly/annual fees: proportional to remaining days
 * - If proRateEnabled is false, always return full amount
 */
export function calculateProRatedAmount(params: ProRateParams): number {
  const { fullAmount, termStartDate, termEndDate, enrollmentDate, frequency, proRateEnabled } = params;

  // No pro-rating for one-time fees or when disabled
  if (!proRateEnabled || frequency === 'one_time') {
    return fullAmount;
  }

  // Monthly: charge full month (no partial month pro-rating)
  if (frequency === 'monthly') {
    return fullAmount;
  }

  // Quarterly/Annual: pro-rate based on remaining days
  const start = new Date(termStartDate);
  const end = new Date(termEndDate);
  const enrollment = new Date(enrollmentDate);

  // Validate date boundaries
  if (end <= start) {
    return fullAmount;
  }

  // If enrolled on or before start, full amount
  if (enrollment <= start) {
    return fullAmount;
  }

  // If enrolled after end, no charge (edge case)
  if (enrollment >= end) {
    return 0;
  }

  const totalDays = Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
  const remainingDays = Math.ceil((end.getTime() - enrollment.getTime()) / (1000 * 60 * 60 * 24));

  if (totalDays <= 0) return fullAmount;

  // Pro-rate and round to nearest integer (NPR has no decimals)
  const proRated = Math.round(fullAmount * (remainingDays / totalDays));

  // Minimum 1-day charge
  return Math.max(proRated, Math.round(fullAmount / totalDays));
}

/** When a student joined, against the term a fee is priced for. */
export interface ProRateWindow {
  termStartDate: string;
  termEndDate: string;
  enrollmentDate: string;
}

/** The part of a fee a mid-term joiner is not billed for. */
export interface ProRateDiscount {
  feeStructureId: string;
  amount: number;
  reason: string;
}

/**
 * The pro-rate discount for each fee with `proRateOnMidTermEntry`, given when
 * the student joined. Fees billed in full (not pro-rated, one-time, monthly,
 * or joined on or before the term start) get no entry.
 */
export function proRateDiscounts(
  fees: ReadonlyArray<{ feeStructureId: string; amount: number; frequency?: FeeFrequency; proRateOnMidTermEntry?: boolean }>,
  window: ProRateWindow,
): ProRateDiscount[] {
  const out: ProRateDiscount[] = [];
  for (const fee of fees) {
    if (!fee.proRateOnMidTermEntry || !fee.frequency) continue;
    const proRated = calculateProRatedAmount({
      fullAmount: fee.amount,
      termStartDate: window.termStartDate,
      termEndDate: window.termEndDate,
      enrollmentDate: window.enrollmentDate,
      frequency: fee.frequency,
      proRateEnabled: true,
    });
    const amount = fee.amount - proRated;
    if (amount > 0) {
      out.push({
        feeStructureId: fee.feeStructureId,
        amount,
        reason: `Pro-rated for mid-term enrollment (${window.enrollmentDate})`,
      });
    }
  }
  return out;
}

@Injectable()
export class ProRateService {
  calculateProRatedAmount(params: ProRateParams): number {
    return calculateProRatedAmount(params);
  }
}
