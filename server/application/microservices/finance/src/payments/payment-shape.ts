import type { PaymentApplication } from '../common/entities/payment.entity';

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
