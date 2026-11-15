/**
 * Column planning for `LedgerTable`, kept apart from rendering so the rules
 * can be tested without a layout pass.
 *
 * Every non-text column gets a fixed width sized to its widest value, and all
 * money columns share the widest money width, so figures line up down the page
 * and across pages. Text columns split whatever is left.
 *
 * Optional columns with no value in any row are always left out (a column of
 * dashes says nothing). Then, when the fixed columns would take more than
 * `NUMERIC_BUDGET` of the width (A5, or an invoice with every column carrying
 * a value), the plan works down a fixed sequence and stops at the first step
 * that fits:
 *   1. columns with `foldInto` move to the second line of their target column;
 *   2. the compact density is used;
 *   3. if the text column would still be narrower than `MIN_TEXT_WIDTH_PT`,
 *      the numeric columns are set in a smaller size.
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
 * How narrow the text column may become. Below `MIN_TEXT_WIDTH_PT` the numeric
 * columns are set smaller (down to `MIN_NUMERIC_SCALE`). If even that leaves
 * too little room — crore amounts in five money columns on A5 — they shrink
 * further (to `FLOOR_NUMERIC_SCALE`) until the text column has at least
 * `FLOOR_TEXT_WIDTH_PT` — or its own header word, if wider — so the
 * description never collapses to nothing and no column is pushed off the page.
 */
export const MIN_TEXT_WIDTH_PT = 90;
export const MIN_NUMERIC_SCALE = 0.65;
export const FLOOR_TEXT_WIDTH_PT = 40;
export const FLOOR_NUMERIC_SCALE = 0.45;

/** The A4 portrait content height at 15 mm margins — the production page. */
export const DEFAULT_CONTENT_HEIGHT_PT = 841.89 - 30 * (72 / 25.4);

/**
 * Page-break limits. react-pdf places an unsplittable node that is taller than
 * the page on the page anyway and clips it (or, below the page padding, pushes
 * it off every page), so every block the table keeps whole must fit the page
 * with room for the repeated header and for the row estimate running low.
 */
const UNSPLIT_ROW_MAX_PT = 240;
const KEEP_WITH_FOOTER_ROW_MAX_PT = 120;
/** Room reserved above a kept-whole row for the repeated header and slack. */
const PAGE_RESERVE_PT = 100;
/** Generous height of a totals block (six rows plus the grand-total rules). */
export const TOTALS_FOOTER_HEIGHT_PT = 170;

export interface PageBreakLimits {
  /** Rows estimated taller than this may split across pages. */
  unsplitRowMax: number;
  /** A last row estimated at most this tall is kept on one page with the footer. */
  keepWithFooterMax: number;
  /** Whether the footer itself is kept unsplit. */
  keepFooterWhole: boolean;
}

/** `footerHeight` is a generous estimate of the footer's height. */
export function pageBreakLimits(
  contentHeight: number,
  footerHeight: number = TOTALS_FOOTER_HEIGHT_PT,
): PageBreakLimits {
  const room = contentHeight - PAGE_RESERVE_PT;
  return {
    unsplitRowMax: Math.max(0, Math.min(UNSPLIT_ROW_MAX_PT, room)),
    keepWithFooterMax: Math.min(KEEP_WITH_FOOTER_ROW_MAX_PT, room - footerHeight),
    keepFooterWhole: room >= footerHeight,
  };
}

export interface PlannedColumn extends LedgerColumn {
  /** Points, padding included. Undefined for text columns, which share the remainder. */
  width?: number;
}

export interface LedgerPlan {
  columns: PlannedColumn[];
  rows: LedgerRow[];
  /** Density of text columns and of row padding. */
  density: LedgerDensity;
  /** Density of numeric and date columns: `density`, set smaller when the text column needs the room. */
  numericDensity: LedgerDensity;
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
  const textColumns = visible.filter((c) => c.kind === 'text').length;
  const fixedFor = (d: LedgerDensity) => sum(Object.values(fixedWidths(visible, planned, d)));
  const textRoom = (d: LedgerDensity) =>
    textColumns > 0 ? (contentWidth - fixedFor(d)) / textColumns - density.padX * 2 : Infinity;

  // Largest scale in [lowest, 1] that leaves the text column `target` points.
  const fitScale = (target: number, lowest: number) => {
    let low = lowest;
    let high = 1;
    for (let i = 0; i < 14; i += 1) {
      const mid = (low + high) / 2;
      if (textRoom(scaled(density, mid)) >= target) low = mid;
      else high = mid;
    }
    return low;
  };

  // A header word cannot break, so the text column is never narrower than its own.
  const headerFloor = Math.max(
    0,
    ...visible.filter((c) => c.kind === 'text').map((c) => longestHeaderWord(c.header, density.header)),
  );
  const target = Math.max(MIN_TEXT_WIDTH_PT, headerFloor);
  const floor = Math.max(FLOOR_TEXT_WIDTH_PT, headerFloor);

  let numericDensity = density;
  if (textRoom(density) < target) {
    const scale =
      textRoom(scaled(density, MIN_NUMERIC_SCALE)) >= target
        ? fitScale(target, MIN_NUMERIC_SCALE)
        : fitScale(floor, FLOOR_NUMERIC_SCALE);
    numericDensity = scaled(density, scale);
  }

  const widths = fixedWidths(visible, planned, numericDensity);
  const textWidth = textColumns > 0 ? textRoom(numericDensity) : 0;

  return {
    columns: visible.map((c) => (c.kind === 'text' ? { ...c } : { ...c, width: widths[c.key] })),
    rows: planned,
    density,
    numericDensity,
    textWidth,
  };
}

function scaled(d: LedgerDensity, factor: number): LedgerDensity {
  return {
    ...d,
    body: d.body * factor,
    meta: d.meta * factor,
    header: d.header * factor,
    minWidth: {
      date: d.minWidth.date * factor,
      money: d.minWidth.money * factor,
      quantity: d.minWidth.quantity * factor,
      percent: d.minWidth.percent * factor,
    },
  };
}

/**
 * Estimate of a row's rendered height in points, from each cell's line count
 * at the measured width. It is not exact — word wrapping wastes space at line
 * ends — which is why `pageBreakLimits` keeps a reserve below the page height.
 */
export function estimateRowHeight(plan: LedgerPlan, row: LedgerRow): number {
  const cellHeights = plan.columns.map((c) => {
    const cell = row[c.key];
    if (!cell) return 0;
    const d = c.width === undefined ? plan.density : plan.numericDensity;
    const width = innerWidth(plan, c);
    const primary = lineCount(cell.primary, d.body, width) * d.body * BODY_LINE_HEIGHT;
    const secondary = cell.secondary ? lineCount(cell.secondary, d.meta, width) * d.meta * META_LINE_HEIGHT + 1 : 0;
    return primary + secondary;
  });
  return Math.max(0, ...cellHeights) + plan.density.padY * 2;
}

/** Estimate of the column-header row's height, in points. Bold labels wrap between words. */
export function estimateHeaderHeight(plan: LedgerPlan): number {
  const cellHeights = plan.columns.map((c) => {
    const d = c.width === undefined ? plan.density : plan.numericDensity;
    return lineCount(c.header, d.header, innerWidth(plan, c), BOLD_WIDTH_FACTOR) * d.header * BODY_LINE_HEIGHT;
  });
  return Math.max(0, ...cellHeights) + plan.density.padY * 2 + 1;
}

/** The space a page leaves for its part of the table, in points. */
export interface LedgerPageRoom {
  /** Height the first page leaves for the table, its column header included. */
  firstPage: number;
  /** Height every later page leaves for the table. */
  otherPages: number;
  /** Generous height of what follows the last row on the last page: totals, notices, signature. */
  trailer: number;
}

/**
 * Room left unplanned on every page. Row estimates can run low by a line, and
 * a row that does not fit makes react-pdf spill it onto an extra page.
 */
const PAGE_SLACK_PT = 24;
/** The rule under every row, which `estimateRowHeight` leaves out. */
const ROW_RULE_PT = 0.5;

/**
 * Splits the planned rows into one chunk per page, so a document can give each
 * chunk its own `<Page>`. react-pdf paginates one long flow by laying out the
 * whole remainder again at every page break, which costs pages × rows; a page
 * per chunk costs rows. Every row lands in exactly one chunk, in order. When
 * an estimate runs low, the chunk's page spills onto one more page and nothing
 * is lost. When the totals do not fit under the last page's rows, the last
 * row moves to a page of its own with them, so the totals never stand alone.
 */
export function paginateLedger(plan: LedgerPlan, room: LedgerPageRoom): LedgerRow[][] {
  const header = estimateHeaderHeight(plan);
  const capacity = (page: number) => (page === 0 ? room.firstPage : room.otherPages) - header - PAGE_SLACK_PT;
  const heights = plan.rows.map((row) => estimateRowHeight(plan, row) + ROW_RULE_PT);

  const chunks: number[][] = [];
  let current: number[] = [];
  let used = 0;
  heights.forEach((h, i) => {
    if (current.length > 0 && used + h > capacity(chunks.length)) {
      chunks.push(current);
      current = [];
      used = 0;
    }
    current.push(i);
    used += h;
  });

  if (current.length > 1 && used + room.trailer > capacity(chunks.length)) {
    const lastRow = current.pop() as number;
    chunks.push(current);
    current = [lastRow];
  }
  if (current.length > 0) chunks.push(current);

  return chunks.map((chunk) => chunk.map((i) => plan.rows[i]));
}

function innerWidth(plan: LedgerPlan, c: PlannedColumn): number {
  const d = c.width === undefined ? plan.density : plan.numericDensity;
  return c.width === undefined ? plan.textWidth : c.width - d.padX * 2;
}

function lineCount(text: string, size: number, width: number, widthFactor = 1): number {
  return text
    .split('\n')
    .reduce(
      (n, part) => n + Math.max(1, Math.ceil((textWidthPt(part, size) * widthFactor) / Math.max(width, 1))),
      0,
    );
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

/**
 * Header labels are bold. No bold Noto Sans letter is more than 1.3 times its
 * regular width (`measure.spec.ts` checks this against the font files).
 */
export const BOLD_WIDTH_FACTOR = 1.3;

function longestHeaderWord(header: string, size: number): number {
  return Math.max(0, ...header.split(/\s+/).map((w) => textWidthPt(w, size) * BOLD_WIDTH_FACTOR));
}

function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}
