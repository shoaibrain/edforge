import { contentHeightPt, contentWidthPt } from '../../core/measure';
import {
  BODY_LINE_HEIGHT,
  COMFORTABLE,
  COMPACT,
  META_LINE_HEIGHT,
  DEFAULT_CONTENT_HEIGHT_PT,
  FLOOR_TEXT_WIDTH_PT,
  MIN_TEXT_WIDTH_PT,
  NUMERIC_BUDGET,
  estimateHeaderHeight,
  estimateRowHeight,
  pageBreakLimits,
  paginateLedger,
  planLedger,
  type LedgerColumn,
  type LedgerRow,
} from '../ledger-layout';

const A4 = contentWidthPt('A4', 'portrait', { left: 15, right: 15 });
const A5 = contentWidthPt('A5', 'portrait', { left: 12, right: 12 });
const UNSPLIT_ROW_MAX_PT = pageBreakLimits(DEFAULT_CONTENT_HEIGHT_PT).unsplitRowMax;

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
    // The bold "Payments" header needs a point or two more than the floor.
    expect(widthOf(plan, 'charges')).toBeGreaterThanOrEqual(COMFORTABLE.minWidth.money);
    expect(widthOf(plan, 'charges')).toBeLessThanOrEqual(COMFORTABLE.minWidth.money + 2);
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

  const fitsOnPage = (plan: ReturnType<typeof planLedger>, width: number) => {
    const fixed = plan.columns.reduce((sum, c) => sum + (c.width ?? 0), 0);
    return fixed + plan.textWidth + plan.density.padX * 2 <= width + 0.01;
  };

  it('sets the numbers smaller rather than squeeze the description below its minimum', () => {
    const lakhs = invoiceRow({ amount: '1,23,45,678.00', total: '1,23,45,678.00', discount: '1,00,000.00' });
    const width = contentWidthPt('A5', 'portrait', { left: 15, right: 15 });
    const plan = planLedger(INVOICE_COLUMNS, [lakhs], width);
    expect(plan.textWidth).toBeGreaterThanOrEqual(MIN_TEXT_WIDTH_PT);
    expect(plan.numericDensity.body).toBeLessThan(plan.density.body);
    expect(fitsOnPage(plan, width)).toBe(true);
  });

  it('keeps every column on the page even when the minimum cannot be met', () => {
    const crore = invoiceRow({
      amount: '1,23,45,67,890.00',
      discount: '12,34,56,789.00',
      taxAmount: '16,04,93,826.00',
      total: '1,27,16,04,927.00',
    });
    const width = contentWidthPt('A5', 'portrait', { left: 25, right: 25 });
    const plan = planLedger(INVOICE_COLUMNS, [crore], width);
    expect(plan.textWidth).toBeGreaterThanOrEqual(FLOOR_TEXT_WIDTH_PT);
    expect(fitsOnPage(plan, width)).toBe(true);
  });

  it('leaves the numbers at full size when the description has room', () => {
    const plan = planLedger(STATEMENT_COLUMNS, [statementRow('20,000.00')], A4);
    expect(plan.numericDensity).toBe(plan.density);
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

describe('pageBreakLimits', () => {
  it('uses the full limits on the production A4 page', () => {
    expect(pageBreakLimits(DEFAULT_CONTENT_HEIGHT_PT)).toEqual({
      unsplitRowMax: 240,
      keepWithFooterMax: 120,
      keepFooterWhole: true,
    });
  });

  it('keeps a shorter last row with the totals on A5 with letterhead margins', () => {
    const height = contentHeightPt('A5', 'portrait', { top: 55, bottom: 35 });
    const limits = pageBreakLimits(height);
    expect(limits.unsplitRowMax).toBe(240);
    expect(limits.keepWithFooterMax).toBeGreaterThan(40);
    expect(limits.keepWithFooterMax).toBeLessThan(120);
    expect(limits.keepFooterWhole).toBe(true);
  });

  it('makes room for a footer taller than a totals block', () => {
    const tall = pageBreakLimits(DEFAULT_CONTENT_HEIGHT_PT, 310);
    expect(tall.keepFooterWhole).toBe(true);
    expect(tall.keepWithFooterMax).toBe(120);
    const a5 = pageBreakLimits(contentHeightPt('A5', 'portrait', { top: 55, bottom: 35 }), 310);
    expect(a5.keepFooterWhole).toBe(false);
    expect(a5.keepWithFooterMax).toBeLessThan(0);
  });

  it('keeps nothing whole that a short page could not hold', () => {
    const height = contentHeightPt('A5', 'landscape', { top: 55, bottom: 35 });
    const limits = pageBreakLimits(height);
    expect(limits.unsplitRowMax).toBeLessThan(height - 60);
    expect(limits.keepWithFooterMax).toBeLessThan(0);
    expect(limits.keepFooterWhole).toBe(false);
  });
});

describe('paginateLedger', () => {
  const HEIGHT = contentHeightPt('A4', 'portrait', { top: 15, bottom: 15 });
  const rowsOf = (n: number): LedgerRow[] =>
    Array.from({ length: n }, (_, i) => ({
      ...statementRow('1,500.00', undefined, `${i}.00`),
      description: { primary: i % 4 === 0 ? `Tuition ${'and laboratory charges '.repeat(4)}${i}` : `Invoice ${i}` },
    }));
  const room = { firstPage: HEIGHT - 260, otherPages: HEIGHT, trailer: 300 };

  it('puts every row on exactly one page, in order', () => {
    const plan = planLedger(STATEMENT_COLUMNS, rowsOf(500), A4);
    const pages = paginateLedger(plan, room);
    expect(pages.length).toBeGreaterThan(10);
    expect(pages.flat()).toEqual(plan.rows);
    expect(pages.every((p) => p.length > 0)).toBe(true);
  });

  it('fills each page with no more rows than its estimated room', () => {
    const plan = planLedger(STATEMENT_COLUMNS, rowsOf(500), A4);
    const pages = paginateLedger(plan, room);
    const header = estimateHeaderHeight(plan);
    pages.forEach((p, i) => {
      const used = p.reduce((h, row) => h + estimateRowHeight(plan, row) + 0.5, 0);
      expect(used).toBeLessThanOrEqual((i === 0 ? room.firstPage : room.otherPages) - header);
    });
  });

  it('leaves the last page room for the totals, with at least one row above them', () => {
    for (let n = 1; n <= 120; n += 1) {
      const plan = planLedger(STATEMENT_COLUMNS, rowsOf(n), A4);
      const pages = paginateLedger(plan, room);
      const last = pages[pages.length - 1];
      const used = last.reduce((h, row) => h + estimateRowHeight(plan, row) + 0.5, 0);
      expect(last.length).toBeGreaterThan(0);
      const pageRoom = pages.length === 1 ? room.firstPage : room.otherPages;
      if (last.length > 1) expect(used + room.trailer).toBeLessThanOrEqual(pageRoom - estimateHeaderHeight(plan));
      expect(pages.flat()).toEqual(plan.rows);
    }
  });

  it('moves only the last row to the totals page, so the page before stays full', () => {
    const plan = planLedger(STATEMENT_COLUMNS, rowsOf(40), A4);
    const pages = paginateLedger(plan, { firstPage: HEIGHT, otherPages: HEIGHT, trailer: HEIGHT - 120 });
    expect(pages[pages.length - 1]).toHaveLength(1);
  });

  it('keeps a short table on one page, and the first page never empty', () => {
    const plan = planLedger(STATEMENT_COLUMNS, rowsOf(3), A4);
    expect(paginateLedger(plan, room)).toEqual([plan.rows]);
    const crowded = paginateLedger(plan, { ...room, trailer: HEIGHT });
    expect(crowded[0].length).toBeGreaterThan(0);
    expect(crowded.flat()).toEqual(plan.rows);
  });

  it('gives a row taller than a page a page of its own rather than dropping it', () => {
    const tall: LedgerRow = { ...statementRow('1.00'), description: { primary: 'word '.repeat(3000) } };
    const plan = planLedger(STATEMENT_COLUMNS, [...rowsOf(2), tall, ...rowsOf(2)], A4);
    const pages = paginateLedger(plan, room);
    expect(pages.flat()).toEqual(plan.rows);
    expect(pages.some((p) => p.length === 1 && p[0] === plan.rows[2])).toBe(true);
  });
});
