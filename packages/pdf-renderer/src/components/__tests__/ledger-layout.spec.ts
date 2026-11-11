import { contentWidthPt } from '../../core/measure';
import {
  BODY_LINE_HEIGHT,
  COMFORTABLE,
  COMPACT,
  META_LINE_HEIGHT,
  NUMERIC_BUDGET,
  UNSPLIT_ROW_MAX_PT,
  estimateRowHeight,
  planLedger,
  type LedgerColumn,
  type LedgerRow,
} from '../ledger-layout';

const A4 = contentWidthPt('A4', 'portrait', { left: 15, right: 15 });
const A5 = contentWidthPt('A5', 'portrait', { left: 12, right: 12 });

const STATEMENT_COLUMNS: LedgerColumn[] = [
  { key: 'date', header: 'Date', kind: 'date' },
  { key: 'description', header: 'Description', kind: 'text' },
  { key: 'charges', header: 'Charges', kind: 'money' },
  { key: 'payments', header: 'Payments', kind: 'money' },
  { key: 'balance', header: 'Balance', kind: 'money' },
];

const statementRow = (charges?: string, payments?: string, balance = '20,000.00'): LedgerRow => ({
  date: { primary: '2083-07-26', secondary: '2026-11-11' },
  description: { primary: 'Invoice INV-420-2606-0005 auto-issued on enrollment' },
  charges: charges ? { primary: charges } : undefined,
  payments: payments ? { primary: payments } : undefined,
  balance: { primary: balance },
});

const INVOICE_COLUMNS: LedgerColumn[] = [
  { key: 'description', header: 'Description', kind: 'text' },
  { key: 'quantity', header: 'Qty', kind: 'quantity', optional: true, placeholder: '–' },
  { key: 'amount', header: 'Amount', kind: 'money' },
  { key: 'discount', header: 'Discount', kind: 'money', optional: true, placeholder: '–' },
  { key: 'taxRate', header: 'Tax %', kind: 'percent', optional: true, placeholder: '–', foldInto: 'taxAmount' },
  { key: 'taxAmount', header: 'Tax', kind: 'money', optional: true, placeholder: '–' },
  { key: 'total', header: 'Total', kind: 'money' },
];

const invoiceRow = (overrides: Partial<Record<string, string>> = {}): LedgerRow => {
  const values: Record<string, string | undefined> = {
    description: 'Transport — Route 7',
    quantity: '1',
    amount: '3,200.50',
    discount: '100.00',
    taxRate: '13%',
    taxAmount: '403.07',
    total: '3,503.57',
    ...overrides,
  };
  return Object.fromEntries(
    Object.entries(values).map(([k, v]) => [k, v === undefined ? undefined : { primary: v }]),
  );
};

const widthOf = (plan: ReturnType<typeof planLedger>, key: string) =>
  plan.columns.find((c) => c.key === key)?.width;

describe('planLedger widths', () => {
  it('gives every money column the same width, sized to the widest amount', () => {
    const plan = planLedger(
      STATEMENT_COLUMNS,
      [statementRow('20,000.00'), statementRow(undefined, '1,25,000.00', '1,05,000.00')],
      A4,
    );
    const widths = ['charges', 'payments', 'balance'].map((k) => widthOf(plan, k));
    expect(new Set(widths).size).toBe(1);
    expect(widths[0]).toBeGreaterThan(COMFORTABLE.minWidth.money);
  });

  it('never goes below the floor for short values', () => {
    const plan = planLedger(STATEMENT_COLUMNS, [statementRow('1.00', undefined, '1.00')], A4);
    expect(widthOf(plan, 'charges')).toBe(COMFORTABLE.minWidth.money);
    expect(widthOf(plan, 'date')).toBe(COMFORTABLE.minWidth.date);
  });

  it('gives the text column everything else', () => {
    const plan = planLedger(STATEMENT_COLUMNS, [statementRow('20,000.00')], A4);
    const fixed = plan.columns.reduce((sum, c) => sum + (c.width ?? 0), 0);
    expect(widthOf(plan, 'description')).toBeUndefined();
    expect(plan.textWidth).toBeCloseTo(A4 - fixed - COMFORTABLE.padX * 2, 5);
    expect(plan.textWidth / A4).toBeGreaterThan(0.45);
  });

  it('keeps statement columns even when they are empty on every row', () => {
    const plan = planLedger(STATEMENT_COLUMNS, [statementRow('20,000.00')], A4);
    expect(plan.columns.map((c) => c.key)).toEqual(['date', 'description', 'charges', 'payments', 'balance']);
  });
});

describe('planLedger when the numbers need more room', () => {
  it('drops an optional column that has no value in any row', () => {
    const plan = planLedger(INVOICE_COLUMNS, [invoiceRow({ discount: undefined })], A4);
    expect(plan.columns.map((c) => c.key)).toEqual(['description', 'quantity', 'amount', 'taxRate', 'taxAmount', 'total']);
    expect(plan.density).toBe(COMFORTABLE);
  });

  it('folds Tax % under Tax when every column carries a value on A4', () => {
    const plan = planLedger(INVOICE_COLUMNS, [invoiceRow()], A4);
    expect(plan.columns.map((c) => c.key)).not.toContain('taxRate');
    expect(plan.rows[0].taxAmount).toEqual({ primary: '403.07', secondary: '13%' });
    expect(plan.density).toBe(COMFORTABLE);
  });

  it('folds and then switches to compact density on A5', () => {
    const plan = planLedger(INVOICE_COLUMNS, [invoiceRow()], A5);
    expect(plan.columns.map((c) => c.key)).not.toContain('taxRate');
    expect(plan.density).toBe(COMPACT);
  });

  it('never drops a column that carries a value, however narrow the page', () => {
    const plan = planLedger(INVOICE_COLUMNS, [invoiceRow()], 200);
    const keys = plan.columns.map((c) => c.key);
    for (const key of ['description', 'quantity', 'amount', 'discount', 'taxAmount', 'total']) {
      expect(keys).toContain(key);
    }
  });

  it('folds a rate into a tax cell that is otherwise empty', () => {
    const plan = planLedger(INVOICE_COLUMNS, [invoiceRow({ taxAmount: undefined }), invoiceRow()], A5);
    expect(plan.rows[0].taxAmount).toEqual({ primary: '', secondary: '13%' });
  });

  it('stays within budget where it can', () => {
    const plan = planLedger(INVOICE_COLUMNS, [invoiceRow({ discount: undefined })], A4);
    const fixed = plan.columns.reduce((sum, c) => sum + (c.width ?? 0), 0);
    expect(fixed).toBeLessThanOrEqual(A4 * NUMERIC_BUDGET);
  });
});

describe('estimateRowHeight', () => {
  it('sizes a one-line row at one line plus padding', () => {
    const plan = planLedger(STATEMENT_COLUMNS, [statementRow('20,000.00')], A4);
    const oneLine = planLedger(STATEMENT_COLUMNS, [{ ...statementRow('1.00'), description: { primary: 'Tuition' } }], A4);
    const h = estimateRowHeight(oneLine, oneLine.rows[0]);
    // The dual date's second line makes the date cell the tallest.
    expect(h).toBeCloseTo(COMFORTABLE.body * BODY_LINE_HEIGHT + COMFORTABLE.meta * META_LINE_HEIGHT + 1 + COMFORTABLE.padY * 2, 5);
    expect(estimateRowHeight(plan, plan.rows[0])).toBeGreaterThanOrEqual(h);
  });

  it('grows with the description and flags rows too tall to keep whole', () => {
    const long = { ...statementRow('1.00'), description: { primary: 'word '.repeat(2000) } };
    const plan = planLedger(STATEMENT_COLUMNS, [long], A4);
    expect(estimateRowHeight(plan, plan.rows[0])).toBeGreaterThan(UNSPLIT_ROW_MAX_PT);
  });

  it('keeps every row the finance service can write today well under the limit', () => {
    // Longest ledger text: a 500-character void reason inside its sentence.
    const voided = `Payment RCP-420-2611-0041 voided: ${'x'.repeat(10).concat(' ').repeat(46)}· invoice INV-420-2606-0005`;
    const plan = planLedger(STATEMENT_COLUMNS, [{ ...statementRow('1.00'), description: { primary: voided } }], A4);
    expect(estimateRowHeight(plan, plan.rows[0])).toBeLessThan(UNSPLIT_ROW_MAX_PT);
  });
});
