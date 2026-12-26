import { sumMoney } from '../common/utils/money';

interface InvoiceForCredits {
  adjustments?: Array<{ amount: number; createdAt: string }> | null;
}

interface PaymentForCredits {
  createdAt: string;
  paidAt?: string | null;
  gatewaySessionId?: string | null;
}

/**
 * What credits and charge adjustments had taken off the bill when the receipt
 * was issued. Later ones are left out so an issued receipt never changes.
 */
export function creditedAtReceipt(invoice: InvoiceForCredits, payment: PaymentForCredits): number {
  // A gateway payment gets its receipt when it completes, not when it was started.
  const issuedAt = (payment.gatewaySessionId && payment.paidAt) || payment.createdAt;
  return sumMoney((invoice.adjustments ?? []).filter(a => a.createdAt <= issuedAt), a => a.amount);
}
