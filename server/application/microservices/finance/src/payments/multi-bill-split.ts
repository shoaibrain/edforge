/**
 * #2366 — the split of one online payment over several bills.
 *
 * Each bill takes exactly the amount the payer chose for it: no waterfall, no
 * rounding spread. Everything is compared in whole paisa, so the parts sum to
 * the payment to the paisa and no bill is ever given more than it owes.
 *
 * A bill that owes less than its chosen amount (paid or changed since the
 * payer looked) is refused, at start and again on the gateway's confirmation.
 * EdForge holds no credit on account, so money with no bill to take it is
 * never written anywhere.
 */

import { BadRequestException, ConflictException } from '@nestjs/common';
import { FinanceErrors } from '../common/errors/finance-errors';
import { fromPaisa, isWholePaisa, toPaisa } from '../common/utils/money';
import { MAX_PAYMENT_TARGETS } from './payment-allocation.planner';

export interface SplitBill {
  invoiceId: string;
  invoiceNumber: string;
  status: string;
  amountDue: number;
  dueDate: string;
}

export interface SplitApplication {
  targetType: 'invoice';
  invoiceId: string;
  amount: number;
}

const PAYABLE = new Set(['issued', 'partially_paid', 'overdue']);

function assertOpen(bill: SplitBill): void {
  if (bill.status === 'paid') {
    throw new BadRequestException({
      code: FinanceErrors.INVOICE_ALREADY_PAID,
      message: `Invoice ${bill.invoiceNumber} is already fully paid`,
      params: { invoiceId: bill.invoiceId },
    });
  }
  if (!PAYABLE.has(bill.status)) {
    throw new BadRequestException({
      code: FinanceErrors.INVOICE_CANCELLED,
      message: `Cannot pay a ${bill.status} invoice (${bill.invoiceNumber})`,
      params: { invoiceId: bill.invoiceId },
    });
  }
}

function exceedsDue(bill: SplitBill, amount: number): ConflictException {
  return new ConflictException({
    code: FinanceErrors.PAYMENT_APPLICATION_EXCEEDS_DUE,
    message:
      `Amount (${amount}) for invoice ${bill.invoiceNumber} exceeds what it owes now (${bill.amountDue}). `
      + 'The bill changed since it was loaded; refresh and retry.',
    params: { invoiceId: bill.invoiceId, invoiceNumber: bill.invoiceNumber, allocated: amount, amountDue: bill.amountDue },
  });
}

/**
 * Validate the payer's choice against the bills as they are now and return
 * the split, oldest due date first (then bill number).
 */
export function planMultiBillSplit(
  amount: number,
  bills: readonly SplitBill[],
  chosen: ReadonlyArray<{ invoiceId: string; amount: number }>,
): SplitApplication[] {
  if (chosen.length < 2 || chosen.length > MAX_PAYMENT_TARGETS) {
    throw new BadRequestException({
      code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS,
      message: `Choose between 2 and ${MAX_PAYMENT_TARGETS} bills; got ${chosen.length}.`,
    });
  }
  const byId = new Map(bills.map((b) => [b.invoiceId, b]));
  const seen = new Set<string>();
  let totalPaisa = 0;
  for (const c of chosen) {
    if (seen.has(c.invoiceId)) {
      throw new BadRequestException({ code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS, message: 'Each bill may appear once.' });
    }
    seen.add(c.invoiceId);
    const bill = byId.get(c.invoiceId);
    if (!bill) {
      throw new BadRequestException({ code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS, message: `Bill ${c.invoiceId} was not loaded.` });
    }
    if (!isWholePaisa(c.amount) || toPaisa(c.amount) <= 0) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS,
        message: `The amount for invoice ${bill.invoiceNumber} must be above 0 in whole paisa.`,
        params: { invoiceId: bill.invoiceId },
      });
    }
    assertOpen(bill);
    if (toPaisa(c.amount) > toPaisa(bill.amountDue)) throw exceedsDue(bill, c.amount);
    totalPaisa += toPaisa(c.amount);
  }
  if (!isWholePaisa(amount) || totalPaisa !== toPaisa(amount)) {
    throw new BadRequestException({
      code: FinanceErrors.PAYMENT_EXCEEDS_ALLOCATABLE,
      message: `Payment amount (${amount}) must equal the total of the bill amounts (${fromPaisa(totalPaisa)}).`,
      params: { amount, allocatable: fromPaisa(totalPaisa) },
    });
  }
  return chosen
    .map((c) => ({ c, bill: byId.get(c.invoiceId)! }))
    .sort((a, b) =>
      a.bill.dueDate === b.bill.dueDate
        ? a.bill.invoiceNumber.localeCompare(b.bill.invoiceNumber)
        : a.bill.dueDate.localeCompare(b.bill.dueDate),
    )
    .map(({ c }) => ({ targetType: 'invoice' as const, invoiceId: c.invoiceId, amount: fromPaisa(toPaisa(c.amount)) }));
}

/**
 * On the gateway's confirmation: every bill must still be open and owe at
 * least what it takes. Throws otherwise, so nothing is applied.
 */
export function assertSplitStillFits(
  applications: readonly SplitApplication[],
  bills: readonly SplitBill[],
): void {
  const byId = new Map(bills.map((b) => [b.invoiceId, b]));
  for (const app of applications) {
    const bill = byId.get(app.invoiceId);
    if (!bill) {
      throw new ConflictException({
        code: FinanceErrors.INVOICE_NOT_FOUND,
        message: `Invoice ${app.invoiceId} of this payment was not found.`,
        params: { invoiceId: app.invoiceId },
      });
    }
    if (!PAYABLE.has(bill.status) || toPaisa(app.amount) > toPaisa(bill.amountDue)) throw exceedsDue(bill, app.amount);
  }
}
