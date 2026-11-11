/**
 * Column planning for `LedgerTable`, kept apart from rendering so the rules
 * can be tested without a layout pass.
 *
 * Every non-text column gets a fixed width sized to its widest value, and all
 * money columns share the widest money width, so figures line up down the page
 * and across pages. Text columns split whatever is left.
 *
 * When the fixed columns would take more than `NUMERIC_BUDGET` of the width
 * (A5, or an invoice with every column switched on), the plan works down a
 * fixed sequence and stops at the first step that fits:
 *   1. optional columns with no value in any row are dropped;
 *   2. columns with `foldInto` move to the second line of their target column;
 *   3. the compact density is used.
 * A column that carries a value is never dropped: on a financial document,
 * hiding an amount to make a layout fit is not an option.
 */

import { textWidthPt } from '../core/measure';

export type LedgerColumnKind = 'text' | 'date' | 'money' | 'quantity' | 'percent';

export interface LedgerColumn {
  key: string;
  header: string;
  kind: LedgerColumnKind;
  /** Dropped when no row has a value for it. Columns without the flag always show. */
  optional?: boolean;
  /** Printed, muted, in a cell that has no value. Cells stay blank without it. */
  placeholder?: string;
  /** When the table is short of width, this column's value becomes the second line of the named column. */
  foldInto?: string;
}

export interface LedgerCell {
  primary: string;
  /** Smaller muted line under `primary`. */
  secondary?: string;
}

export type LedgerRow = Readonly<Record<string, LedgerCell | undefined>>;

export interface LedgerDensity {
  body: number;
  meta: number;
  header: number;
  padX: number;
  padY: number;
  minWidth: Record<Exclude<LedgerColumnKind, 'text'>, number>;
}

export const COMFORTABLE: LedgerDensity = {
  body: 10,
  meta: 8,
  header: 8.5,
  padX: 6,
  padY: 5,
  minWidth: { date: 66, money: 64, quantity: 32, percent: 40 },
};

export const COMPACT: LedgerDensity = {
  body: 9,
  meta: 7.5,
  header: 8,
  padX: 4,
  padY: 4,
  minWidth: { date: 58, money: 54, quantity: 26, percent: 34 },
};

/** Largest share of the width the fixed columns may take before the plan starts making room. */
export const NUMERIC_BUDGET = 0.6;

export const BODY_LINE_HEIGHT = 1.35;
export const META_LINE_HEIGHT = 1.3;

/**
 * Rows estimated taller than this may split across a page break. react-pdf
 * places an unsplittable node that is taller than the page on the page anyway
 * and clips it, so keeping a very tall row whole would lose text. 240 pt is
 * about a third of an A4 page, and leaves roughly 100 pt of slack on the
 * shortest supported page (A5 with letterhead margins, 340 pt of content) for
 * the repeated header and for the estimate running low.
 */
export const UNSPLIT_ROW_MAX_PT = 240;

/**
 * A last row estimated at most this tall is kept in one unsplittable block
 * with the table footer. Row plus totals then stays near 250 pt, which fits
 * the shortest supported page with room to spare.
 */
export const KEEP_WITH_FOOTER_ROW_MAX_PT = 120;

export interface PlannedColumn extends LedgerColumn {
  /** Points, padding included. Undefined for text columns, which share the remainder. */
  width?: number;
}

export interface LedgerPlan {
  columns: PlannedColumn[];
  rows: LedgerRow[];
  density: LedgerDensity;
  /** Width available to the text inside each text column's padding, in points. */
  textWidth: number;
}

export function hasValue(cell: LedgerCell | undefined): boolean {
  return !!cell && (cell.primary !== '' || !!cell.secondary);
}

export function planLedger(
  columns: readonly LedgerColumn[],
  rows: readonly LedgerRow[],
  contentWidth: number,
): LedgerPlan {
  let visible = columns.filter((c) => !c.optional || rows.some((r) => hasValue(r[c.key])));
  let planned: LedgerRow[] = [...rows];

  const overBudget = (d: LedgerDensity) =>
    sum(Object.values(fixedWidths(visible, planned, d))) > contentWidth * NUMERIC_BUDGET;

  if (overBudget(COMFORTABLE)) {
    const folding = visible.filter((c) => c.foldInto && visible.some((t) => t.key === c.foldInto));
    if (folding.length > 0) {
      visible = visible.filter((c) => !folding.includes(c));
      planned = planned.map((row) => foldRow(row, folding));
    }
  }

  const density = overBudget(COMFORTABLE) ? COMPACT : COMFORTABLE;
  const widths = fixedWidths(visible, planned, density);
  const textColumns = visible.filter((c) => c.kind === 'text').length;
  const remaining = contentWidth - sum(Object.values(widths));
  const textWidth = textColumns > 0 ? remaining / textColumns - density.padX * 2 : 0;

  return {
    columns: visible.map((c) => (c.kind === 'text' ? { ...c } : { ...c, width: widths[c.key] })),
    rows: planned,
    density,
    textWidth,
  };
}

/**
 * Estimate of a row's rendered height in points, from each cell's line count
 * at the generous width estimate. It is not exact — word wrapping wastes space
 * at line ends — which is why `UNSPLIT_ROW_MAX_PT` leaves slack below the
 * shortest page's content height rather than sitting at it.
 */
export function estimateRowHeight(plan: LedgerPlan, row: LedgerRow): number {
  const d = plan.density;
  const lines = (text: string, size: number, width: number) =>
    text
      .split('\n')
      .reduce((n, part) => n + Math.max(1, Math.ceil(textWidthPt(part, size) / Math.max(width, 1))), 0);
  const cellHeights = plan.columns.map((c) => {
    const cell = row[c.key];
    if (!cell) return 0;
    const width = c.width === undefined ? plan.textWidth : c.width - d.padX * 2;
    const primary = lines(cell.primary, d.body, width) * d.body * BODY_LINE_HEIGHT;
    const secondary = cell.secondary ? lines(cell.secondary, d.meta, width) * d.meta * META_LINE_HEIGHT + 1 : 0;
    return primary + secondary;
  });
  return Math.max(0, ...cellHeights) + d.padY * 2;
}

function foldRow(row: LedgerRow, folding: readonly LedgerColumn[]): LedgerRow {
  const next: Record<string, LedgerCell | undefined> = { ...row };
  for (const column of folding) {
    const folded = row[column.key];
    const target = column.foldInto as string;
    if (hasValue(folded)) {
      next[target] = { primary: row[target]?.primary ?? '', secondary: folded?.primary };
    }
    delete next[column.key];
  }
  return next;
}

function fixedWidths(
  columns: readonly LedgerColumn[],
  rows: readonly LedgerRow[],
  d: LedgerDensity,
): Record<string, number> {
  const widths: Record<string, number> = {};
  let money = d.minWidth.money;
  for (const c of columns) {
    if (c.kind === 'text') continue;
    const content = Math.max(
      longestHeaderWord(c.header, d.header),
      textWidthPt(c.placeholder ?? '', d.body),
      ...rows.map((r) =>
        Math.max(textWidthPt(r[c.key]?.primary ?? '', d.body), textWidthPt(r[c.key]?.secondary ?? '', d.meta)),
      ),
    );
    widths[c.key] = Math.ceil(Math.max(d.minWidth[c.kind], content + d.padX * 2 + 1));
    if (c.kind === 'money') money = Math.max(money, widths[c.key]);
  }
  for (const c of columns) if (c.kind === 'money') widths[c.key] = money;
  return widths;
}

/** Header labels are bold; bold Noto Sans runs about 5% wider than regular. */
function longestHeaderWord(header: string, size: number): number {
  return Math.max(0, ...header.split(/\s+/).map((w) => textWidthPt(w, size) * 1.05));
}

function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}
