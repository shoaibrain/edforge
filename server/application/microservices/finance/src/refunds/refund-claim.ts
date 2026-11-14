import type { PaymentEntity, RefundData } from '../common/entities/payment.entity';
import { cmpMoney } from '../common/utils/money';

/**
 * FIN-7.2 review — a refund closes at most one refund request. A refund made
 * from a request carries its `refundRequestId`; one made directly is
 * "untagged" until `/complete` (or the legacy-close script, which uses the
 * same rule) claims it for a request.
 */
export function untaggedCompletedRefunds(payment: Pick<PaymentEntity, 'refunds'>): Array<{ refund: RefundData; index: number }> {
  return (payment.refunds ?? [])
    .map((refund, index) => ({ refund, index }))
    .filter(({ refund }) => refund.status === 'completed' && !refund.refundRequestId);
}

/** The smallest untagged completed refund that covers `amount`, or null. */
export function findClaimableRefund(
  payment: Pick<PaymentEntity, 'refunds'>,
  amount: number,
): { refund: RefundData; index: number } | null {
  const covering = untaggedCompletedRefunds(payment).filter(({ refund }) => cmpMoney(refund.amount, amount) >= 0);
  covering.sort((a, b) => cmpMoney(a.refund.amount, b.refund.amount) || a.index - b.index);
  return covering[0] ?? null;
}
