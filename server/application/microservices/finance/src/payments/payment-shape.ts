import type { PaymentApplication } from '../common/entities/payment.entity';
import { fromPaisa, toPaisa } from '../common/utils/money';

/**
 * A payment whose refund would not put the books back: it has no invoice of
 * its own, and either settled a previous balance (which refund does not
 * restore) or records fewer than two invoices (which refund cannot locate).
 * Such a payment is corrected by voiding it.
 */
export function refundWouldStrandMoney(payment: {
  invoiceId?: string | null;
  applications?: PaymentApplication[];
}): boolean {
  if (payment.invoiceId) return false;
  const applications = payment.applications ?? [];
  return (
    applications.some(a => a.targetType === 'opening_balance')
    || applications.filter(a => a.targetType === 'invoice').length < 2
  );
}

type RefundShape = { amount: number; status: string; legs?: Array<{ invoiceId: string; amount: number }> };
type PaymentShape = {
  invoiceId?: string | null;
  amount: number;
  applications?: PaymentApplication[];
  refunds?: RefundShape[];
};

/** #2363 — what the payment put on each invoice it paid. */
export function paidPerInvoice(payment: PaymentShape): Map<string, number> {
  const onInvoices = (payment.applications ?? []).filter(
    (a): a is Extract<PaymentApplication, { targetType: 'invoice' }> => a.targetType === 'invoice',
  );
  if (onInvoices.length > 0) return new Map(onInvoices.map(a => [a.invoiceId, a.amount]));
  return payment.invoiceId ? new Map([[payment.invoiceId, payment.amount]]) : new Map();
}

/**
 * #2363 — what completed refunds have already taken from one invoice. A refund
 * that names its bills counts them; one that does not took the single
 * invoice's amount, or, on a payment over several invoices, refunded the
 * payment in full.
 */
export function refundedFromInvoice(payment: PaymentShape, invoiceId: string): number {
  const paid = paidPerInvoice(payment);
  let cents = 0;
  for (const r of payment.refunds ?? []) {
    if (r.status !== 'completed') continue;
    if (r.legs) {
      for (const leg of r.legs) if (leg.invoiceId === invoiceId) cents += toPaisa(leg.amount);
    } else if (paid.size <= 1) {
      if (paid.has(invoiceId)) cents += toPaisa(r.amount);
    } else {
      cents += toPaisa(paid.get(invoiceId) ?? 0);
    }
  }
  return fromPaisa(cents);
}
