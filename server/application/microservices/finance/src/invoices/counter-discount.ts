import { BadRequestException } from '@nestjs/common';
import type { CounterDiscountInput, PaymentDiscount } from '@aibrains/shared-types';
import type { CounterDiscountEntry, InvoiceEntity, InvoiceLineItemData, TaxSummaryItem } from '../common/entities/invoice.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import { addMoney, cmpMoney, round2 as roundMoney, subMoney, sumMoney } from '../common/utils/money';

/** #1484 — the invoice figures a counter discount (or its reversal) leaves. */
export interface InvoiceFigures {
  lineItems: InvoiceLineItemData[];
  discountTotal: number;
  taxTotal: number;
  grandTotal: number;
  taxSummary?: TaxSummaryItem[];
}

export interface CounterDiscountPlan extends InvoiceFigures {
  invoiceId: string;
  /** What came off the invoice's total, tax included. */
  reduction: number;
  entries: CounterDiscountEntry[];
  paymentDiscounts: PaymentDiscount[];
}

export interface CounterDiscountReversal extends InvoiceFigures {
  /** What goes back on the invoice's total, tax included. */
  restored: number;
  /** The invoice's status before the payment's first discount on it. */
  statusBefore?: string;
  remaining: CounterDiscountEntry[];
}

const DISCOUNTABLE_STATUSES = new Set(['issued', 'partially_paid', 'overdue']);

/** Tax on what is left of a line after its discount, as `buildInvoiceLines` computes it. */
function lineTax(afterDiscount: number, taxRate: number): number {
  return afterDiscount > 0 ? roundMoney((afterDiscount * taxRate) / 100) : 0;
}

function withDeltas(
  invoice: Pick<InvoiceEntity, 'lineItems' | 'discountTotal' | 'taxTotal' | 'grandTotal' | 'taxSummary'>,
  deltas: ReadonlyArray<{ lineItemId: string; discount: number; tax: number; total: number }>,
  reasonFor: (line: InvoiceLineItemData, lineDeltas: number) => string | undefined,
): InvoiceFigures {
  const byLine = new Map<string, { discount: number; tax: number; total: number; count: number }>();
  for (const d of deltas) {
    const sum = byLine.get(d.lineItemId) ?? { discount: 0, tax: 0, total: 0, count: 0 };
    byLine.set(d.lineItemId, {
      discount: addMoney(sum.discount, d.discount),
      tax: addMoney(sum.tax, d.tax),
      total: addMoney(sum.total, d.total),
      count: sum.count + 1,
    });
  }
  const taxByType = new Map<string, { taxable: number; tax: number }>();
  const lineItems = invoice.lineItems.map((line) => {
    const d = byLine.get(line.id);
    if (!d) return line;
    const key = line.taxType || 'none';
    const t = taxByType.get(key) ?? { taxable: 0, tax: 0 };
    taxByType.set(key, { taxable: subMoney(t.taxable, d.discount), tax: addMoney(t.tax, d.tax) });
    const discountReason = reasonFor(line, d.count);
    const next: InvoiceLineItemData = {
      ...line,
      discount: addMoney(line.discount, d.discount),
      taxAmount: addMoney(line.taxAmount, d.tax),
      total: addMoney(line.total, d.total),
    };
    if (discountReason === undefined) delete next.discountReason;
    else next.discountReason = discountReason;
    return next;
  });
  const discountDelta = sumMoney(deltas, (d) => d.discount);
  const taxDelta = sumMoney(deltas, (d) => d.tax);
  const totalDelta = sumMoney(deltas, (d) => d.total);
  return {
    lineItems,
    discountTotal: addMoney(invoice.discountTotal, discountDelta),
    taxTotal: addMoney(invoice.taxTotal, taxDelta),
    grandTotal: addMoney(invoice.grandTotal, totalDelta),
    ...(invoice.taxSummary
      ? {
          taxSummary: invoice.taxSummary.map((group) => {
            const t = taxByType.get(group.taxType);
            if (!t) return group;
            return {
              ...group,
              taxableAmount: addMoney(group.taxableAmount, t.taxable),
              taxAmount: addMoney(group.taxAmount, t.tax),
            };
          }),
        }
      : {}),
  };
}

function appendReason(existing: string | undefined, reason: string): string {
  return existing ? `${existing}; ${reason}` : reason;
}

/** Takes one appended `reason` back off a line's reason, as `appendReason` put it there. */
function removeReason(existing: string | undefined, reason: string): string | undefined {
  if (!existing) return existing;
  if (existing === reason) return undefined;
  const suffix = `; ${reason}`;
  if (existing.endsWith(suffix)) return existing.slice(0, -suffix.length);
  const parts = existing.split('; ');
  const at = parts.lastIndexOf(reason);
  if (at === -1) return existing;
  parts.splice(at, 1);
  return parts.join('; ') || undefined;
}

/**
 * #1484 — the effect of discounting fee lines of `invoice` while a payment is
 * taken. Pre-tax, as at generation: a line's discount is at most its
 * `amount × quantity − discount`, and its tax is recomputed on what is left.
 * The figures move by the change on each line, so a row whose header does
 * not add up to its lines is not rewritten. Refuses with the line it is about.
 */
export function planCounterDiscount(
  invoice: InvoiceEntity,
  discounts: ReadonlyArray<CounterDiscountInput>,
  reason: string,
  meta: { paymentId: string; userId: string; at: string },
): CounterDiscountPlan {
  if (!DISCOUNTABLE_STATUSES.has(invoice.status)) {
    throw new BadRequestException({
      code: FinanceErrors.INVOICE_NOT_DISCOUNTABLE,
      message: `Invoice ${invoice.invoiceNumber} is ${invoice.status}; only an issued, partially paid or overdue invoice takes a discount.`,
      params: { invoiceId: invoice.invoiceId, status: invoice.status },
    });
  }

  const lineById = new Map(invoice.lineItems.map((line) => [line.id, line]));
  const headerDrift = subMoney(invoice.grandTotal, sumMoney(invoice.lineItems, (line) => line.total));
  const deltas: CounterDiscountEntry[] = [];
  const paymentDiscounts: PaymentDiscount[] = [];
  for (const d of discounts) {
    const line = lineById.get(d.lineItemId);
    if (!line) {
      throw new BadRequestException({
        code: FinanceErrors.DISCOUNT_LINE_NOT_FOUND,
        message: `Invoice ${invoice.invoiceNumber} has no fee line ${d.lineItemId}.`,
        params: { invoiceId: invoice.invoiceId, lineItemId: d.lineItemId },
      });
    }
    if (line.isCustom || line.agreementId || !line.feeStructureId) {
      throw new BadRequestException({
        code: FinanceErrors.DISCOUNT_LINE_NOT_ELIGIBLE,
        message: `${line.description} is ${line.isCustom ? 'a custom line' : 'priced by a family agreement'}; only fee lines take a discount here.`,
        params: { invoiceId: invoice.invoiceId, lineItemId: d.lineItemId },
      });
    }
    const gross = roundMoney(line.amount * line.quantity);
    const discountable = subMoney(gross, line.discount);
    if (cmpMoney(d.amount, discountable) > 0) {
      throw new BadRequestException({
        code: FinanceErrors.DISCOUNT_EXCEEDS_LINE,
        message: `A discount of ${d.amount} is more than what is left of ${line.description} (${discountable}).`,
        params: { invoiceId: invoice.invoiceId, lineItemId: d.lineItemId, max: discountable },
      });
    }
    const before = discountable;
    const after = subMoney(before, d.amount);
    const taxBefore = lineTax(before, line.taxRate);
    const taxAfter = lineTax(after, line.taxRate);
    const tax = subMoney(taxAfter, taxBefore);
    const total = subMoney(addMoney(after, taxAfter), addMoney(before, taxBefore));
    deltas.push({
      paymentId: meta.paymentId,
      lineItemId: line.id,
      discount: d.amount,
      tax,
      total,
      reason,
      grantedBy: meta.userId,
      at: meta.at,
      ...(cmpMoney(headerDrift, 0) !== 0 ? { headerDrift } : {}),
      statusBefore: invoice.status,
    });
    paymentDiscounts.push({
      invoiceId: invoice.invoiceId,
      studentId: invoice.studentId,
      lineItemId: line.id,
      description: line.description,
      amount: d.amount,
      reduction: -total,
      reason,
    });
  }

  const reduction = -sumMoney(deltas, (d) => d.total);
  if (cmpMoney(reduction, invoice.amountDue) > 0) {
    throw new BadRequestException({
      code: FinanceErrors.DISCOUNT_EXCEEDS_AMOUNT_DUE,
      message: `The discounts take ${reduction} off invoice ${invoice.invoiceNumber}, which has ${invoice.amountDue} due.`,
      params: { invoiceId: invoice.invoiceId, reduction, amountDue: invoice.amountDue },
    });
  }

  const figures = withDeltas(invoice, deltas, (line, count) => {
    let r = line.discountReason;
    for (let i = 0; i < count; i++) r = appendReason(r, reason);
    return r;
  });
  return { invoiceId: invoice.invoiceId, reduction, entries: deltas, paymentDiscounts, ...figures };
}

/**
 * #1484 — the invoice with `paymentId`'s counter discounts taken back off, for
 * a void. Null when the payment gave this invoice none.
 */
export function reverseCounterDiscount(invoice: InvoiceEntity, paymentId: string): CounterDiscountReversal | null {
  const all = invoice.counterDiscounts ?? [];
  const mine = all.filter((e) => e.paymentId === paymentId);
  if (mine.length === 0) return null;
  const reasonsByLine = new Map<string, string[]>();
  const removedByLine = new Map<string, number>();
  for (const e of mine) {
    reasonsByLine.set(e.lineItemId, [...(reasonsByLine.get(e.lineItemId) ?? []), e.reason]);
    removedByLine.set(e.lineItemId, addMoney(removedByLine.get(e.lineItemId) ?? 0, e.discount));
  }
  // Tax is recomputed on the line as it will stand, not taken back by the
  // stored change: rounding is not linear, so voiding an earlier discount
  // under a later one would otherwise leave the line a paisa off.
  const deltas = invoice.lineItems.flatMap((line) => {
    const removed = removedByLine.get(line.id);
    if (removed === undefined) return [];
    const gross = roundMoney(line.amount * line.quantity);
    const before = subMoney(gross, line.discount);
    const after = addMoney(before, removed);
    const taxBefore = lineTax(before, line.taxRate);
    const taxAfter = lineTax(after, line.taxRate);
    return [{
      lineItemId: line.id,
      discount: -removed,
      tax: subMoney(taxAfter, taxBefore),
      total: subMoney(addMoney(after, taxAfter), addMoney(before, taxBefore)),
    }];
  });
  const figures = withDeltas(
    invoice,
    deltas,
    (line) => (reasonsByLine.get(line.id) ?? []).reduce<string | undefined>((r, reason) => removeReason(r, reason), line.discountReason),
  );
  return {
    ...figures,
    restored: sumMoney(deltas, (d) => d.total),
    statusBefore: mine[0].statusBefore,
    remaining: all.filter((e) => e.paymentId !== paymentId),
  };
}
