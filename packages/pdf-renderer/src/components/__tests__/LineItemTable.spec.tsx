/**
 * Unit specs for LineItemTable — the column contract it hands to LedgerTable.
 *
 * The render-smoke specs cover end-to-end PDF emission and
 * `ledger-overflow.spec.tsx` covers geometry; these specs assert which columns
 * appear, in what order, and what each cell says, without bringing up the
 * whole renderer.
 */

import * as React from 'react';
import * as renderer from 'react-test-renderer';
import { Text } from '@react-pdf/renderer';
import { LineItemTable, type LineItem, type LineItemColumns } from '../LineItemTable';
import { formatCurrency } from '../../core/format';
import { contentWidthPt } from '../../core/measure';

const A4_CONTENT_WIDTH = contentWidthPt('A4', 'portrait', { left: 15, right: 15 });
const A5_CONTENT_WIDTH = contentWidthPt('A5', 'portrait', { left: 12, right: 12 });
/** Wide enough that all seven columns fit without folding. */
const A4_LANDSCAPE_WIDTH = contentWidthPt('A4', 'landscape', { left: 15, right: 15 });
const renderMoney = (v: number): string => formatCurrency(v, 'NPR', { showSymbol: false });

const HEADERS = {
  description: 'Description',
  quantity: 'Qty',
  amount: 'Amount',
  discount: 'Discount',
  taxRate: 'Tax %',
  taxAmount: 'Tax',
  total: 'Total',
};

const ALL_ON: LineItemColumns = {
  description: true,
  quantity: true,
  amount: true,
  discount: true,
  taxRate: true,
  taxAmount: true,
  total: true,
};

const FULL_ITEM: LineItem = {
  description: 'Transport — Route 7',
  quantity: 1,
  amount: 3200.5,
  discount: 100,
  taxRate: 13,
  taxAmount: 403.07,
  total: 3503.57,
};

const PLAIN_ITEM: LineItem = {
  description: 'Tuition',
  quantity: 1,
  amount: 1000,
  discount: 0,
  taxRate: 0,
  taxAmount: 0,
  total: 1000,
};

function render(
  items: LineItem[],
  columns: LineItemColumns = ALL_ON,
  contentWidth = A4_CONTENT_WIDTH,
): renderer.ReactTestRenderer {
  return renderer.create(
    <LineItemTable
      items={items}
      columns={columns}
      headers={HEADERS}
      renderMoney={renderMoney}
      contentWidth={contentWidth}
    />,
  );
}

function textsIn(node: renderer.ReactTestInstance): string[] {
  return node
    .findAllByType(Text as unknown as React.ComponentType)
    .map((t) => t.children.filter((c): c is string => typeof c === 'string').join(''));
}

/** The header row is the only row marked `fixed`. */
function headerTexts(tree: renderer.ReactTestRenderer): string[] {
  const headerRow = tree.root.find(
    (n) => typeof n.type === 'string' && n.props.fixed === true,
  );
  return textsIn(headerRow);
}

describe('LineItemTable columns', () => {
  it('renders every toggled-on column, in canonical order, when each has a value', () => {
    expect(headerTexts(render([FULL_ITEM], ALL_ON, A4_LANDSCAPE_WIDTH))).toEqual([
      'Description',
      'Qty',
      'Amount',
      'Discount',
      'Tax %',
      'Tax',
      'Total',
    ]);
  });

  it('omits optional columns whose toggle is false', () => {
    const minimal: LineItemColumns = {
      ...ALL_ON,
      quantity: false,
      discount: false,
      taxRate: false,
      taxAmount: false,
    };
    expect(headerTexts(render([FULL_ITEM], minimal))).toEqual(['Description', 'Amount', 'Total']);
  });

  it('FORCES description/amount/total to render even when toggles are false', () => {
    // Required columns must NEVER disappear, regardless of what the caller
    // passes for their toggle.
    const malformed: LineItemColumns = {
      description: false,
      quantity: false,
      amount: false,
      discount: false,
      taxRate: false,
      taxAmount: false,
      total: false,
    };
    expect(headerTexts(render([PLAIN_ITEM], malformed))).toEqual(['Description', 'Amount', 'Total']);
  });

  it('keeps canonical order regardless of LineItemColumns key insertion order', () => {
    const shuffled = {
      taxAmount: true,
      discount: true,
      description: true,
      total: true,
      quantity: true,
      taxRate: true,
      amount: true,
    } as unknown as LineItemColumns;
    expect(headerTexts(render([FULL_ITEM], shuffled, A4_LANDSCAPE_WIDTH))).toEqual([
      'Description',
      'Qty',
      'Amount',
      'Discount',
      'Tax %',
      'Tax',
      'Total',
    ]);
  });

  it('leaves out a toggled-on optional column that is zero on every row', () => {
    expect(headerTexts(render([PLAIN_ITEM, { ...PLAIN_ITEM, description: 'Library' }]))).toEqual([
      'Description',
      'Qty',
      'Amount',
      'Total',
    ]);
  });

  it('keeps an optional column when any row has a value, with a dash for the rest', () => {
    const tree = render([FULL_ITEM, PLAIN_ITEM]);
    expect(headerTexts(tree)).toContain('Discount');
    expect(textsIn(tree.root)).toContain('–');
  });

  it('keeps required columns at zero', () => {
    const tree = render([{ ...PLAIN_ITEM, amount: 0, total: 0 }]);
    expect(headerTexts(tree)).toEqual(['Description', 'Qty', 'Amount', 'Total']);
    expect(textsIn(tree.root).filter((t) => t === '0.00')).toHaveLength(2);
  });
});

describe('LineItemTable cells', () => {
  it('prints amounts with paisa, matching the totals formatter', () => {
    const texts = textsIn(render([FULL_ITEM]).root);
    expect(texts).toContain('3,200.50');
    expect(texts).toContain('403.07');
    expect(texts).toContain('3,503.57');
  });

  it('prints the optional detail line under the description', () => {
    const texts = textsIn(render([{ ...PLAIN_ITEM, detail: 'Summer set — 2 shirts, 1 tie' }]).root);
    expect(texts).toContain('Tuition');
    expect(texts).toContain('Summer set — 2 shirts, 1 tie');
  });

  it('replaces characters the bundled fonts cannot draw', () => {
    const texts = textsIn(render([{ ...PLAIN_ITEM, description: 'Baneshwor ⇄ Koteshwor' }]).root);
    expect(texts).toContain('Baneshwor – Koteshwor');
  });

  it.each([
    ['A4 with all seven columns', A4_CONTENT_WIDTH],
    ['A5', A5_CONTENT_WIDTH],
  ])('on %s, moves Tax %% under the tax amount instead of dropping a column', (_page, width) => {
    const tree = render([FULL_ITEM], ALL_ON, width);
    expect(headerTexts(tree)).toEqual(['Description', 'Qty', 'Amount', 'Discount', 'Tax', 'Total']);
    const texts = textsIn(tree.root);
    expect(texts).toContain('403.07');
    expect(texts).toContain('13%');
  });
});
