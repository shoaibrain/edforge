/**
 * What a receipt is drawn from — and the receipt content built from it.
 *
 * Every receipt path (JSON, PDF, bulk export) used to load
 * `payment.invoiceId!`. A payment with no top-level invoice and fewer than two
 * invoice applications — a previous-balance payment — therefore 404'd on all
 * three. These tests pin the shapes a payment can take.
 */
import { loadReceiptSources, previousBalanceLabel, receiptInvoiceLabel, type ReceiptSourceLoaders } from './receipt-sources';
import { buildReceiptDocumentData } from './receipt-pdf.renderer';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { PaymentEntity } from '../common/entities/payment.entity';

const invoice = (invoiceId: string, studentId: string, studentName: string) =>
  ({
    invoiceId,
    invoiceNumber: invoiceId.toUpperCase(),
    studentId,
    studentName,
    schoolName: 'Stored School Name',
    academicYear: '2083',
    lineItems: [{ description: 'Tuition', amount: 4100, taxAmount: 0, total: 4100 }],
    subtotal: 4100,
    taxTotal: 0,
    discountTotal: 0,
    grandTotal: 4100,
  }) as unknown as InvoiceEntity;

const INVOICES: Record<string, InvoiceEntity> = {
  'inv-a': invoice('inv-a', 'stu-1', 'Asha Thakur'),
  'inv-b': invoice('inv-b', 'stu-2', 'Bikash Thakur'),
};

function loaders(accountNames: Record<string, string | null> = {}): jest.Mocked<ReceiptSourceLoaders> {
  return {
    getInvoices: jest.fn(async (ids: string[]) => ids.map(id => INVOICES[id])),
    getAccountStudentName: jest.fn(async (studentId: string) => accountNames[studentId] ?? null),
  };
}

describe('loadReceiptSources', () => {
  it('a payment that went wholly to one invoice is a receipt for that invoice', async () => {
    const l = loaders();
    const sources = await loadReceiptSources(
      { invoiceId: 'inv-a', applications: [{ targetType: 'invoice', invoiceId: 'inv-a', amount: 2000 }] },
      l,
    );

    expect(sources).toMatchObject({ kind: 'invoice', studentIds: ['stu-1'] });
    expect(sources.invoice).toBe(INVOICES['inv-a']);
  });

  it('a payment written before applications existed is a receipt for its invoice', async () => {
    const sources = await loadReceiptSources({ invoiceId: 'inv-a' }, loaders());
    expect(sources.kind).toBe('invoice');
  });

  it('one invoice plus a previous balance is itemised: the invoice lines alone would hide the rest', async () => {
    const l = loaders();
    const sources = await loadReceiptSources(
      {
        invoiceId: 'inv-a',
        applications: [
          { targetType: 'invoice', invoiceId: 'inv-a', amount: 2000 },
          // No studentId on the leg: how the single-invoice path stores it.
          { targetType: 'opening_balance', amount: 1000 },
        ],
      },
      l,
    );

    expect(sources).toMatchObject({
      kind: 'allocation',
      invoiceRows: [{ invoiceId: 'inv-a', invoiceNumber: 'INV-A', studentName: 'Asha Thakur', amount: 2000 }],
      previousBalanceRows: [{ studentName: 'Asha Thakur', amount: 1000 }],
      studentIds: ['stu-1'],
    });
    // The leg's student is the invoice's, and is named as on that invoice.
    expect(l.getAccountStudentName.mock.calls).toEqual([['stu-1']]);
  });

  it('a previous-balance-only payment needs no invoice, and names the student from the account', async () => {
    const l = loaders({ 'stu-9': 'Chandra Rai' });
    const sources = await loadReceiptSources(
      { invoiceId: null, applications: [{ targetType: 'opening_balance', amount: 1000, studentId: 'stu-9' }] },
      l,
    );

    expect(l.getInvoices).not.toHaveBeenCalled();
    expect(sources).toEqual({
      kind: 'allocation',
      invoice: undefined,
      invoiceRows: [],
      previousBalanceRows: [{ studentName: 'Chandra Rai', amount: 1000 }],
      studentIds: ['stu-9'],
      studentNames: ['Chandra Rai'],
    });
  });

  it('lists invoices first, then each sibling’s previous balance, and every student for the ownership check', async () => {
    const l = loaders({ 'stu-3': 'Deepa Thakur' });
    const sources = await loadReceiptSources(
      {
        invoiceId: null,
        applications: [
          { targetType: 'invoice', invoiceId: 'inv-a', amount: 1000 },
          { targetType: 'invoice', invoiceId: 'inv-b', amount: 1500 },
          { targetType: 'opening_balance', amount: 500, studentId: 'stu-1' },
          { targetType: 'opening_balance', amount: 700, studentId: 'stu-3' },
        ],
      },
      l,
    );

    if (sources.kind !== 'allocation') throw new Error('expected an allocation');
    expect(sources.invoiceRows.map(r => [r.invoiceNumber, r.amount])).toEqual([['INV-A', 1000], ['INV-B', 1500]]);
    expect(sources.previousBalanceRows).toEqual([
      { studentName: 'Asha Thakur', amount: 500 },
      { studentName: 'Deepa Thakur', amount: 700 },
    ]);
    expect(sources.studentIds).toEqual(['stu-1', 'stu-2', 'stu-3']);
    // stu-1 is named as on their invoice even though their account is read too.
    expect(l.getAccountStudentName.mock.calls).toEqual([['stu-1'], ['stu-3']]);
  });

  it('still shows the amount when the student cannot be named', async () => {
    const sources = await loadReceiptSources(
      { invoiceId: null, applications: [{ targetType: 'opening_balance', amount: 1000, studentId: 'gone' }] },
      loaders(),
    );

    expect(sources).toMatchObject({ previousBalanceRows: [{ studentName: '', amount: 1000 }], studentNames: [] });
  });

  it('refuses a payment that records nothing it was applied to', async () => {
    await expect(loadReceiptSources({ invoiceId: null }, loaders())).rejects.toThrow(/nothing it was applied to/);
  });
});

describe('receiptInvoiceLabel', () => {
  const row = (n: string) => ({ invoiceId: n, invoiceNumber: n.toUpperCase(), studentName: 'x', amount: 1 });
  it('is the one invoice, "N invoices", or the previous-balance label in the receipt language', () => {
    expect(receiptInvoiceLabel([row('inv-a')], 'en')).toBe('INV-A');
    expect(receiptInvoiceLabel([row('inv-a'), row('inv-b')], 'en')).toBe('2 invoices');
    expect(receiptInvoiceLabel([], 'en')).toBe('Previous balance');
    expect(receiptInvoiceLabel([], 'ne-NP')).toBe(previousBalanceLabel('ne-NP'));
  });
});

describe('buildReceiptDocumentData', () => {
  const payment = (over: Partial<PaymentEntity>) =>
    ({
      paymentId: 'pay-12345678',
      invoiceId: null,
      amount: 0,
      currency: 'NPR',
      gateway: 'cash',
      paidAt: '2026-11-11T05:00:00Z',
      paidBy: 'Front Desk',
      receiptNumber: 'RCP-0042',
      ...over,
    }) as PaymentEntity;
  const base = { branding: null, urls: undefined, templateConfig: {} as any };

  it('a previous-balance-only receipt has one line, no invoice, and no repeated note', () => {
    const data = buildReceiptDocumentData({
      ...base,
      locale: 'en-US',
      payment: payment({
        amount: 1000,
        applications: [{ targetType: 'opening_balance', amount: 1000, studentId: 'stu-9' }],
      }),
      schoolName: 'Saraswati School',
      previousBalanceBreakdown: [{ studentName: 'Chandra Rai', amount: 1000 }],
    });

    expect(data.invoiceNumber).toBe('Previous balance');
    expect(data.lineItems).toEqual([
      { description: 'Previous balance — Chandra Rai', amount: 1000, taxAmount: 0, total: 1000 },
    ]);
    expect(data).toMatchObject({ studentName: 'Chandra Rai', subtotal: 1000, grandTotal: 1000, paidAmount: 1000, taxTotal: 0 });
    expect(data.notes).toBeUndefined();
  });

  it('itemises invoices and previous balances together, in Nepali when that is the receipt’s language', () => {
    const data = buildReceiptDocumentData({
      ...base,
      locale: 'ne-NP',
      payment: payment({
        amount: 3200,
        applications: [
          { targetType: 'invoice', invoiceId: 'inv-a', amount: 1000 },
          { targetType: 'invoice', invoiceId: 'inv-b', amount: 1500 },
          { targetType: 'opening_balance', amount: 700, studentId: 'stu-1' },
        ],
      }),
      invoice: INVOICES['inv-a'],
      multiTargetBreakdown: [
        { invoiceId: 'inv-a', invoiceNumber: 'INV-A', studentName: 'Asha Thakur', amount: 1000 },
        { invoiceId: 'inv-b', invoiceNumber: 'INV-B', studentName: 'Bikash Thakur', amount: 1500 },
      ],
      previousBalanceBreakdown: [{ studentName: 'Asha Thakur', amount: 700 }],
    });

    expect(data.lineItems.map(l => [l.description, l.total])).toEqual([
      ['Invoice INV-A — Asha Thakur', 1000],
      ['Invoice INV-B — Bikash Thakur', 1500],
      [`${previousBalanceLabel('ne-NP')} — Asha Thakur`, 700],
    ]);
    expect(data).toMatchObject({ invoiceNumber: '2 invoices', subtotal: 3200, paidAmount: 3200 });
    expect(data.studentName).toBe('Asha Thakur, Bikash Thakur');
  });

  it('an invoice plus a previous balance names the invoice, as the receipt JSON does (not "1 invoices")', () => {
    const data = buildReceiptDocumentData({
      ...base,
      locale: 'en-US',
      payment: payment({
        invoiceId: 'inv-a',
        amount: 3000,
        applications: [
          { targetType: 'invoice', invoiceId: 'inv-a', amount: 2000 },
          { targetType: 'opening_balance', amount: 1000 },
        ],
      }),
      invoice: INVOICES['inv-a'],
      multiTargetBreakdown: [{ invoiceId: 'inv-a', invoiceNumber: 'INV-A', studentName: 'Asha Thakur', amount: 2000 }],
      previousBalanceBreakdown: [{ studentName: 'Asha Thakur', amount: 1000 }],
    });

    expect(data.invoiceNumber).toBe('INV-A');
    expect(data.invoiceNumber).toBe(receiptInvoiceLabel([{ invoiceId: 'inv-a', invoiceNumber: 'INV-A', studentName: 'Asha Thakur', amount: 2000 }], 'en'));
    expect(data.lineItems.map(l => l.description)).toEqual(['Invoice INV-A — Asha Thakur', 'Previous balance — Asha Thakur']);
  });

  it('still refuses a breakdown that omits an invoice the payment was applied to', () => {
    expect(() =>
      buildReceiptDocumentData({
        ...base,
        locale: 'en-US',
        payment: payment({
          amount: 3200,
          applications: [
            { targetType: 'invoice', invoiceId: 'inv-a', amount: 1000 },
            { targetType: 'invoice', invoiceId: 'inv-b', amount: 1500 },
            { targetType: 'opening_balance', amount: 700, studentId: 'stu-1' },
          ],
        }),
        invoice: INVOICES['inv-a'],
        multiTargetBreakdown: [{ invoiceId: 'inv-a', invoiceNumber: 'INV-A', studentName: 'Asha Thakur', amount: 1000 }],
        previousBalanceBreakdown: [{ studentName: 'Asha Thakur', amount: 700 }],
      }),
    ).toThrow(/integrity check failed/);
  });

  it('a single-invoice payment that also settled a previous balance keeps the invoice’s lines and says so in a note', () => {
    const data = buildReceiptDocumentData({
      ...base,
      locale: 'en-US',
      payment: payment({
        invoiceId: 'inv-a',
        amount: 5100,
        applications: [
          { targetType: 'invoice', invoiceId: 'inv-a', amount: 4100 },
          { targetType: 'opening_balance', amount: 1000 },
        ],
      }),
      invoice: INVOICES['inv-a'],
    });

    expect(data.invoiceNumber).toBe('INV-A');
    expect(data.lineItems.map(l => l.description)).toEqual(['Tuition']);
    expect(data.notes).toMatch(/previous balance/);
  });

  it('refuses to draw a receipt from neither an invoice nor a breakdown', () => {
    expect(() =>
      buildReceiptDocumentData({ ...base, locale: 'en-US', payment: payment({ amount: 1000 }) }),
    ).toThrow(/neither an invoice nor a breakdown/);
  });
});
