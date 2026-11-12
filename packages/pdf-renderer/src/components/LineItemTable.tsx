/**
 * LineItemTable — invoice and receipt line items, rendered by `LedgerTable`.
 *
 * The columns visible in any render are driven by template config. The full
 * set: description / quantity / amount / discount / taxRate / taxAmount / total.
 * Description, amount, and total are always shown (per design § 2.1 invariant);
 * the rest toggle. A toggled-on optional column that has no value in any row
 * is left out, and when the page is short of width Tax % moves under the tax
 * amount (see `ledger-layout.ts`).
 */

import * as React from 'react';
import { LedgerTable } from './LedgerTable';
import type { LedgerColumn, LedgerColumnKind, LedgerRow } from './ledger-layout';

export interface LineItem {
  description: string;
  /** Optional second line under the description, printed smaller and muted. */
  detail?: string;
  quantity?: number;
  amount: number;
  discount?: number;
  taxRate?: number;
  taxAmount?: number;
  total: number;
}

export interface LineItemColumns {
  /**
   * Required column. The runtime always includes description regardless of this
   * field's value — kept in the type only so the interface enumerates every column.
   */
  description: boolean;
  quantity: boolean;
  /** Required column — see `description`. */
  amount: boolean;
  discount: boolean;
  taxRate: boolean;
  taxAmount: boolean;
  /** Required column — see `description`. */
  total: boolean;
}

/**
 * Render order is fixed by this array, not by `Object.keys(columns)`. Required
 * columns (`description`, `amount`, `total`) are always emitted; optional
 * columns appear iff `columns[key]` is truthy.
 */
const COLUMN_RENDER_ORDER: (keyof LineItemColumns)[] = [
  'description',
  'quantity',
  'amount',
  'discount',
  'taxRate',
  'taxAmount',
  'total',
];

const REQUIRED_COLUMNS = new Set<keyof LineItemColumns>(['description', 'amount', 'total']);

const COLUMN_KIND: Record<keyof LineItemColumns, LedgerColumnKind> = {
  description: 'text',
  quantity: 'quantity',
  amount: 'money',
  discount: 'money',
  taxRate: 'percent',
  taxAmount: 'money',
  total: 'money',
};

export interface LineItemTableProps {
  items: LineItem[];
  columns: LineItemColumns;
  /** Map of header-label keys to display strings. Caller passes localized values. */
  headers: {
    description: string;
    quantity: string;
    amount: string;
    discount: string;
    taxRate: string;
    taxAmount: string;
    total: string;
  };
  /**
   * Formats every money column. Pass the formatter the totals use (without the
   * currency symbol) so the rows add up to the totals printed under them.
   */
  renderMoney: (value: number) => string;
  /** Width between the page margins, in points. See `contentWidthPt`. */
  contentWidth: number;
  /** Height between the page margins, in points. See `LedgerTable`. */
  contentHeight?: number;
  /** Rendered after the last row and kept on the same page as it — the totals block. */
  footer?: React.ReactNode;
  /** See `LedgerTable`. */
  footerHeight?: number;
}

export const LineItemTable: React.FC<LineItemTableProps> = ({
  items,
  columns,
  headers,
  renderMoney,
  contentWidth,
  contentHeight,
  footer,
  footerHeight,
}) => {
  const ledgerColumns: LedgerColumn[] = COLUMN_RENDER_ORDER.filter(
    (k) => REQUIRED_COLUMNS.has(k) || columns[k],
  ).map((key) => ({
    key,
    header: headers[key],
    kind: COLUMN_KIND[key],
    optional: !REQUIRED_COLUMNS.has(key),
    placeholder: REQUIRED_COLUMNS.has(key) ? undefined : '–',
    foldInto: key === 'taxRate' ? 'taxAmount' : undefined,
  }));

  const money = (v: number | undefined) => (v ? { primary: renderMoney(v) } : undefined);

  const rows: LedgerRow[] = items.map((item) => ({
    description: { primary: item.description, secondary: item.detail },
    quantity: item.quantity === undefined ? undefined : { primary: String(item.quantity) },
    amount: { primary: renderMoney(item.amount) },
    discount: money(item.discount),
    taxRate: item.taxRate ? { primary: `${item.taxRate}%` } : undefined,
    taxAmount: money(item.taxAmount),
    total: { primary: renderMoney(item.total) },
  }));

  return (
    <LedgerTable
      columns={ledgerColumns}
      rows={rows}
      contentWidth={contentWidth}
      contentHeight={contentHeight}
      footer={footer}
      footerHeight={footerHeight}
    />
  );
};
