import type { PaymentEntity } from '../common/entities/payment.entity';
import type { MoneyPaper } from '../common/services/paper-check.service';
import type { ReceiptState } from './receipt-state';

/** What the public check holds about a receipt: a void or full refund withdraws it. */
export function receiptPaper(input: {
  payment: PaymentEntity;
  state: ReceiptState;
  schoolName?: string;
  studentName?: string;
}): MoneyPaper {
  const { payment, state } = input;
  const number = payment.receiptNumber ?? `RCP-${payment.paymentId.substring(0, 8)}`;
  const paidAt = payment.paidAt || payment.createdAt;
  return {
    kind: 'receipt',
    id: payment.paymentId,
    schoolName: input.schoolName ?? '',
    number,
    studentName: input.studentName,
    issuedOn: paidAt,
    content: { number, paidAt, amount: payment.amount, currency: payment.currency },
    withdrawn: state.status === 'cancelled' || state.status === 'refunded',
  };
}
