import { BadRequestException } from '@nestjs/common';
import type { InvoiceEntity, InvoiceLineItemData } from '../common/entities/invoice.entity';
import { planCounterDiscount, reverseCounterDiscount } from './counter-discount';

const META = { paymentId: 'pay-1', userId: 'principal-1', at: '2026-11-21T10:00:00.000Z' };

function line(id: string, over: Partial<InvoiceLineItemData> = {}): InvoiceLineItemData {
  const amount = over.amount ?? 1000;
  const quantity = over.quantity ?? 1;
  const discount = over.discount ?? 0;
  const taxRate = over.taxRate ?? 0;
  const after = amount * quantity - discount;
  const taxAmount = Math.round(after * taxRate) / 100;
  return {
    id,
    feeStructureId: `fs-${id}`,
    description: `Fee ${id}`,
    amount,
    quantity,
    discount,
    taxRate,
    taxAmount,
    total: after + taxAmount,
    ...over,
  } as InvoiceLineItemData;
}

function invoice(lines: InvoiceLineItemData[], over: Partial<InvoiceEntity> = {}): InvoiceEntity {
  const grandTotal = lines.reduce((s, l) => s + l.total, 0);
  return {
    invoiceId: 'inv-1',
    invoiceNumber: 'INV-1',
    status: 'issued',
    lineItems: lines,
    subtotal: lines.reduce((s, l) => s + l.amount * l.quantity, 0),
    discountTotal: lines.reduce((s, l) => s + l.discount, 0),
    taxTotal: lines.reduce((s, l) => s + l.taxAmount, 0),
    grandTotal,
    amountPaid: 0,
    amountDue: grandTotal,
    ...over,
  } as InvoiceEntity;
}

function refusal(fn: () => unknown): { code?: string; params?: Record<string, unknown> } {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(BadRequestException);
    return (err as BadRequestException).getResponse() as { code?: string; params?: Record<string, unknown> };
  }
  throw new Error('expected a refusal');
}

describe('planCounterDiscount (#1484)', () => {
  it('takes an untaxed discount off the line and the header, appending the reason', () => {
    const inv = invoice([line('a', { discountReason: 'Sibling rule' }), line('b', { amount: 500 })]);
    const plan = planCounterDiscount(inv, [{ lineItemId: 'a', amount: 300 }], 'Hardship', META);

    expect(plan.reduction).toBe(300);
    expect(plan.lineItems[0]).toMatchObject({ discount: 300, taxAmount: 0, total: 700, discountReason: 'Sibling rule; Hardship' });
    expect(plan.lineItems[1]).toBe(inv.lineItems[1]);
    expect(plan).toMatchObject({ discountTotal: 300, taxTotal: 0, grandTotal: 1200 });
    expect(plan.entries).toEqual([
      { paymentId: 'pay-1', lineItemId: 'a', discount: 300, tax: 0, total: -300, reason: 'Hardship', grantedBy: 'principal-1', at: META.at, statusBefore: 'issued' },
    ]);
    expect(plan.paymentDiscounts).toEqual([
      { invoiceId: 'inv-1', lineItemId: 'a', description: 'Fee a', amount: 300, reduction: 300, reason: 'Hardship' },
    ]);
  });

  it('recomputes tax on what is left of a taxed line with quantity > 1', () => {
    // 2 × 1000 − 0 = 2000 at 13% → tax 260, total 2260; discount 500 → 1500, tax 195, total 1695.
    const inv = invoice([line('a', { amount: 1000, quantity: 2, taxRate: 13, taxType: 'vat' })], {
      taxSummary: [{ taxType: 'vat', taxableAmount: 2000, taxRate: 13, taxAmount: 260 }],
    });
    const plan = planCounterDiscount(inv, [{ lineItemId: 'a', amount: 500 }], 'Agreed at the counter', META);

    expect(plan.lineItems[0]).toMatchObject({ discount: 500, taxAmount: 195, total: 1695 });
    expect(plan.reduction).toBe(565);
    expect(plan).toMatchObject({ discountTotal: 500, taxTotal: 195, grandTotal: 1695 });
    expect(plan.taxSummary).toEqual([{ taxType: 'vat', taxableAmount: 1500, taxRate: 13, taxAmount: 195 }]);
    expect(plan.paymentDiscounts[0]).toMatchObject({ amount: 500, reduction: 565 });
  });

  it('moves a legacy header by the change only, without re-adding its lines', () => {
    const inv = invoice([line('a')], { grandTotal: 1010, amountDue: 1010 });
    const plan = planCounterDiscount(inv, [{ lineItemId: 'a', amount: 100 }], 'Legacy row', META);
    expect(plan.grandTotal).toBe(910);
    expect(plan.entries[0].headerDrift).toBe(10);
    expect(planCounterDiscount(invoice([line('a')]), [{ lineItemId: 'a', amount: 1 }], 'x x', META).entries[0].headerDrift).toBeUndefined();
  });

  it('allows a discount equal to what is left of the line', () => {
    const plan = planCounterDiscount(invoice([line('a', { discount: 200 })]), [{ lineItemId: 'a', amount: 800 }], 'Full waiver', META);
    expect(plan.lineItems[0]).toMatchObject({ discount: 1000, total: 0 });
  });

  it.each(['draft', 'paid', 'cancelled', 'written_off'])('refuses a %s invoice', (status) => {
    const r = refusal(() => planCounterDiscount(invoice([line('a')], { status: status as any }), [{ lineItemId: 'a', amount: 1 }], 'x x', META));
    expect(r.code).toBe('INVOICE_NOT_DISCOUNTABLE');
  });

  it('refuses a line the invoice does not have, naming it', () => {
    const r = refusal(() => planCounterDiscount(invoice([line('a')]), [{ lineItemId: 'zz', amount: 1 }], 'x x', META));
    expect(r).toMatchObject({ code: 'DISCOUNT_LINE_NOT_FOUND', params: { lineItemId: 'zz' } });
  });

  it.each([
    ['custom', { isCustom: true }],
    ['agreement', { agreementId: 'ag-1' }],
  ])('refuses a %s line', (_kind, over) => {
    const r = refusal(() => planCounterDiscount(invoice([line('a', over as Partial<InvoiceLineItemData>)]), [{ lineItemId: 'a', amount: 1 }], 'x x', META));
    expect(r).toMatchObject({ code: 'DISCOUNT_LINE_NOT_ELIGIBLE', params: { lineItemId: 'a' } });
  });

  it('refuses more than what is left of the line before tax', () => {
    const r = refusal(() => planCounterDiscount(invoice([line('a', { discount: 200, taxRate: 13 })]), [{ lineItemId: 'a', amount: 800.01 }], 'x x', META));
    expect(r).toMatchObject({ code: 'DISCOUNT_EXCEEDS_LINE', params: { lineItemId: 'a', max: 800 } });
  });

  it('refuses discounts that take off more than is due', () => {
    const inv = invoice([line('a')], { amountPaid: 900, amountDue: 100 });
    const r = refusal(() => planCounterDiscount(inv, [{ lineItemId: 'a', amount: 100.01 }], 'x x', META));
    expect(r).toMatchObject({ code: 'DISCOUNT_EXCEEDS_AMOUNT_DUE', params: { reduction: 100.01, amountDue: 100 } });
  });
});

describe('reverseCounterDiscount (#1484)', () => {
  it('restores the invoice exactly, reason included', () => {
    const inv = invoice([line('a', { amount: 1000, quantity: 2, taxRate: 13, taxType: 'vat', discountReason: 'Sibling rule' })], {
      taxSummary: [{ taxType: 'vat', taxableAmount: 2000, taxRate: 13, taxAmount: 260 }],
    });
    const plan = planCounterDiscount(inv, [{ lineItemId: 'a', amount: 500 }], 'Hardship', META);
    const discounted = { ...inv, ...plan, counterDiscounts: plan.entries } as InvoiceEntity;

    const back = reverseCounterDiscount(discounted, 'pay-1')!;
    expect(back.restored).toBe(565);
    expect(back.lineItems).toEqual(inv.lineItems);
    expect(back).toMatchObject({ discountTotal: 0, taxTotal: 260, grandTotal: 2260, taxSummary: inv.taxSummary, remaining: [] });
  });

  it('takes back only its own payment, leaving a later discount on the same line', () => {
    const inv = invoice([line('a')]);
    const first = planCounterDiscount(inv, [{ lineItemId: 'a', amount: 100 }], 'First', META);
    const afterFirst = { ...inv, ...first, amountDue: 900, counterDiscounts: first.entries } as InvoiceEntity;
    const second = planCounterDiscount(afterFirst, [{ lineItemId: 'a', amount: 50 }], 'Second', { ...META, paymentId: 'pay-2' });
    const afterBoth = { ...afterFirst, ...second, counterDiscounts: [...first.entries, ...second.entries] } as InvoiceEntity;

    const back = reverseCounterDiscount(afterBoth, 'pay-1')!;
    expect(back.lineItems[0]).toMatchObject({ discount: 50, total: 950, discountReason: 'Second' });
    expect(back.grandTotal).toBe(950);
    expect(back.remaining).toEqual(second.entries);
  });

  it('recomputes tax when an earlier discount is voided under a later one (no paisa drift)', () => {
    // 10.00 at 13%: tax 1.30. A takes 0.04 (tax 1.29), B takes 0.04 (tax still 1.29).
    const inv = invoice([line('a', { amount: 10, taxRate: 13, taxType: 'vat' })]);
    const a = planCounterDiscount(inv, [{ lineItemId: 'a', amount: 0.04 }], 'A', META);
    const afterA = { ...inv, ...a, amountDue: a.grandTotal, counterDiscounts: a.entries } as InvoiceEntity;
    const b = planCounterDiscount(afterA, [{ lineItemId: 'a', amount: 0.04 }], 'B', { ...META, paymentId: 'pay-2' });
    const afterBoth = { ...afterA, ...b, counterDiscounts: [...a.entries, ...b.entries] } as InvoiceEntity;

    const back = reverseCounterDiscount(afterBoth, 'pay-1')!;
    expect(back.lineItems[0]).toMatchObject({ discount: 0.04, taxAmount: 1.29, total: 11.25 });
    expect(back.grandTotal).toBe(11.25);
    expect(back.restored).toBe(0.04);
  });

  it('is null when the payment gave the invoice no discount', () => {
    expect(reverseCounterDiscount(invoice([line('a')]), 'pay-1')).toBeNull();
  });
});
