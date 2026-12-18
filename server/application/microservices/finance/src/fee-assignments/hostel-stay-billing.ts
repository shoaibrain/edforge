/**
 * #1947 — settles a student's hostel stays against one billing period: which
 * of the requested hostel fees the stays touch, and the part of each fee the
 * stays do not use (a pro-rate discount, as the bill already knows them).
 *
 * Only a fee the school bills monthly, quarterly or per term is settled this
 * way, and only for stays academics wrote (an assignment an operator made by
 * hand keeps billing by date). The arithmetic is `hostel-stay-share`.
 */
import { fromPaisa, toPaisa } from '../common/utils/money';
import type { ProRateDiscount } from '../common/services/pro-rate.service';
import { feeAssignmentChainId } from '../common/entities/student-fee-assignment.entity';
import { hostelStayShare, type DayRange, type StayWindow } from './hostel-stay-share';

/** A student's stay windows by fee chain id (the id assignments are stored under). */
export type StayWindowsByChain = ReadonlyMap<string, readonly StayWindow[]>;
/** Student id → that student's stay windows. */
export type StayWindowMemo = ReadonlyMap<string, StayWindowsByChain>;

export interface StayFee {
  feeStructureId: string;
  versionParentId?: string;
  name?: string;
  feeType?: string;
  assignmentMode?: string;
  frequency?: string;
  amount: number;
}

const PRORATED_FREQUENCIES: ReadonlySet<string> = new Set(['monthly', 'quarterly', 'term']);

export function isStayProRatedFee(fee: Pick<StayFee, 'feeType' | 'assignmentMode' | 'frequency'>): boolean {
  return fee.feeType === 'hostel' && fee.assignmentMode === 'opt_in' && !!fee.frequency && PRORATED_FREQUENCIES.has(fee.frequency);
}

export interface StaySettlement {
  /** Fee ids the stays touch: bill them. */
  touched: Set<string>;
  /** Fee ids with stays that miss the period: do not bill them. */
  missed: Set<string>;
  discounts: ProRateDiscount[];
}

export function settleStays(fees: readonly StayFee[], windows: StayWindowsByChain, period: DayRange): StaySettlement {
  const out: StaySettlement = { touched: new Set(), missed: new Set(), discounts: [] };
  for (const fee of fees) {
    if (!isStayProRatedFee(fee)) continue;
    const stays = windows.get(feeAssignmentChainId(fee));
    if (!stays) continue;
    const share = hostelStayShare(toPaisa(fee.amount), period, stays);
    if (!share) {
      out.missed.add(fee.feeStructureId);
      continue;
    }
    out.touched.add(fee.feeStructureId);
    if (share.discountPaisa > 0) {
      out.discounts.push({
        feeStructureId: fee.feeStructureId,
        amount: fromPaisa(share.discountPaisa),
        reason: `Hostel stay: ${share.coveredDays} of ${share.periodDays} days`,
      });
    }
  }
  return out;
}
