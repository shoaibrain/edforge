import type { LedgerEntryType } from '@aibrains/shared-types';
import { addMoney, fromPaisa, toPaisa } from '../common/utils/money';

export interface StatementBreakdown {
  grossCharges: number;
  adjustments: number;
  writeOffs: number;
  grossReceipts: number;
  creditAdjustments: number;
  voids: number;
  refunds: number;
}

type ChargeBucket = 'grossCharges' | 'adjustments' | 'writeOffs';
type PaymentBucket = 'grossReceipts' | 'creditAdjustments' | 'voids' | 'refunds';

function chargeBucket(entryType: LedgerEntryType): ChargeBucket {
  if (entryType === 'invoice' || entryType === 'opening_balance') return 'grossCharges';
  if (entryType === 'write_off') return 'writeOffs';
  return 'adjustments';
}

/**
 * A void is written as a negative `adjustment` credit and a refund as a
 * negative `refund` credit. A positive `adjustment` credit is not money
 * received: it is a downward opening-balance revision written before FIN-6.2,
 * which wrote it as a credit instead of a negative debit.
 */
function paymentBucket(entryType: LedgerEntryType, credit: number): PaymentBucket {
  if (entryType === 'refund') return 'refunds';
  if (credit < 0) return 'voids';
  return entryType === 'adjustment' ? 'creditAdjustments' : 'grossReceipts';
}

/**
 * FIN-8.1: every entry's debit lands in exactly one charge bucket and its
 * credit in exactly one payment bucket, so the buckets add up to the period
 * totals by construction. Summed in paisa.
 */
export function statementBreakdown(
  entries: readonly { entryType: LedgerEntryType; debit: number; credit: number }[],
): StatementBreakdown & { periodCharges: number; periodPayments: number } {
  const paisa: Record<ChargeBucket | PaymentBucket, number> = {
    grossCharges: 0,
    adjustments: 0,
    writeOffs: 0,
    grossReceipts: 0,
    creditAdjustments: 0,
    voids: 0,
    refunds: 0,
  };
  for (const e of entries) {
    if (e.debit) paisa[chargeBucket(e.entryType)] += toPaisa(e.debit);
    if (e.credit) paisa[paymentBucket(e.entryType, e.credit)] += toPaisa(e.credit);
  }
  const breakdown: StatementBreakdown = {
    grossCharges: fromPaisa(paisa.grossCharges),
    adjustments: fromPaisa(paisa.adjustments),
    writeOffs: fromPaisa(paisa.writeOffs),
    grossReceipts: fromPaisa(paisa.grossReceipts),
    creditAdjustments: fromPaisa(paisa.creditAdjustments),
    voids: fromPaisa(paisa.voids),
    refunds: fromPaisa(paisa.refunds),
  };
  return {
    ...breakdown,
    periodCharges: addMoney(breakdown.grossCharges, breakdown.adjustments, breakdown.writeOffs),
    periodPayments: addMoney(
      breakdown.grossReceipts,
      breakdown.creditAdjustments,
      breakdown.voids,
      breakdown.refunds,
    ),
  };
}
