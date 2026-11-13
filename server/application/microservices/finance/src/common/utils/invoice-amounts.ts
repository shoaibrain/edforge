import { cmpMoney, round2, subMoney } from './money';

/** FIN-5.4 — absent on rows written before `amountCredited` existed. */
export function invoiceAmountCredited(invoice: { amountCredited?: number }): number {
  return round2(invoice.amountCredited ?? 0);
}

/** `max(0, grandTotal − amountPaid − amountCredited)`, in paisa. */
export function invoiceAmountDue(grandTotal: number, amountPaid: number, amountCredited = 0): number {
  const due = subMoney(subMoney(grandTotal, amountPaid), amountCredited);
  return cmpMoney(due, 0) > 0 ? due : 0;
}

/**
 * The status an invoice's figures put it in after a payment, reversal or
 * adjustment. Nothing owed is `paid`, even when credit rather than money
 * closed it; something owed and something paid is `partially_paid`.
 */
export function settledStatus(amountPaid: number, amountDue: number): 'paid' | 'partially_paid' | 'issued' {
  if (cmpMoney(amountDue, 0) <= 0) return 'paid';
  return cmpMoney(amountPaid, 0) > 0 ? 'partially_paid' : 'issued';
}

