import { BadRequestException } from '@nestjs/common';
import { FinanceErrors } from '../common/errors/finance-errors';
import { sumMoney } from '../common/utils/money';

/** What a receipt says about the payment after it was taken: voided, refunded, or neither. */
export interface ReceiptState {
  status: 'completed' | 'cancelled' | 'refunded' | 'partially_refunded';
  /** When the payment was voided (status `cancelled`). */
  voidedAt?: string;
  voidReason?: string;
  /** Sum of the refunds that did not fail (status `refunded` / `partially_refunded`). */
  refundedAmount?: number;
  /** The latest of those refunds. */
  refundedAt?: string;
  /** A cheque the bank has not cleared yet. Absent once it clears. */
  clearance?: 'pending';
}

interface PaymentForState {
  status: string;
  receiptNumber?: string | null;
  updatedAt: string;
  metadata?: Record<string, unknown> | null;
  clearance?: string | null;
  refunds?: Array<{ amount: number; status: string; refundedAt?: string | null; createdAt: string }> | null;
}

/**
 * The receipt state of a payment that has a receipt: one that completed,
 * including one later voided (`cancelled` with a receipt number) or refunded.
 * A payment that never completed (pending, processing, failed, or a gateway
 * session cancelled before payment) has no receipt: 400.
 */
export function receiptState(payment: PaymentForState): ReceiptState {
  const state = lifecycleState(payment);
  return payment.clearance === 'pending' && state.status !== 'cancelled' ? { ...state, clearance: 'pending' } : state;
}

function lifecycleState(payment: PaymentForState): ReceiptState {
  switch (payment.status) {
    case 'completed':
      return { status: 'completed' };
    case 'cancelled': {
      if (!payment.receiptNumber) break;
      const meta = payment.metadata ?? {};
      return {
        status: 'cancelled',
        voidedAt: typeof meta.voidedAt === 'string' ? meta.voidedAt : payment.updatedAt,
        ...(typeof meta.voidReason === 'string' ? { voidReason: meta.voidReason } : {}),
      };
    }
    case 'refunded':
    case 'partially_refunded': {
      const refunds = (payment.refunds ?? []).filter(r => r.status !== 'failed');
      const refundedAt = refunds.map(r => r.refundedAt ?? r.createdAt).sort().pop();
      return {
        status: payment.status,
        refundedAmount: sumMoney(refunds, r => r.amount),
        ...(refundedAt ? { refundedAt } : {}),
      };
    }
  }
  throw new BadRequestException({
    code: FinanceErrors.RECEIPT_NOT_AVAILABLE,
    message: `A receipt exists only for a payment that completed (current status: ${payment.status})`,
  });
}

/** One line for the receipt PDF's notes saying the payment was voided or refunded. */
export function receiptStateNote(
  state: ReceiptState,
  formatAmount: (n: number) => string,
  formatDay: (at: string) => string = (at) => at.slice(0, 10),
): string | undefined {
  const notes = [
    lifecycleNote(state, formatAmount, formatDay),
    state.clearance === 'pending' ? 'Cheque not cleared yet.' : undefined,
  ].filter(Boolean);
  return notes.join('\n') || undefined;
}

function lifecycleNote(state: ReceiptState, formatAmount: (n: number) => string, formatDay: (at: string) => string): string | undefined {
  const day = (iso?: string) => (iso ? formatDay(iso) : undefined);
  if (state.status === 'cancelled') {
    return ['Voided', day(state.voidedAt) && `on ${day(state.voidedAt)}`, state.voidReason && `— ${state.voidReason}`]
      .filter(Boolean).join(' ');
  }
  if (state.status === 'refunded' || state.status === 'partially_refunded') {
    const label = state.status === 'refunded' ? 'Refunded' : 'Partially refunded';
    return [label, formatAmount(state.refundedAmount ?? 0), day(state.refundedAt) && `on ${day(state.refundedAt)}`]
      .filter(Boolean).join(' ');
  }
  return undefined;
}
