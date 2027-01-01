/**
 * LedgerTable — the one table every financial document renders its rows with.
 *
 * Rules (see `ledger-layout.ts` for how widths are planned):
 *  - Numeric and date columns have fixed widths and never wrap, so a figure
 *    sits at the same x position on every row and every page.
 *  - Text columns take the remaining width and wrap between words. Words are
 *    never hyphenated; a token wider than the column is pre-wrapped at its own
 *    separators.
 *  - A row is not split across pages unless it is estimated too tall to keep
 *    whole on this page size (`pageBreakLimits`): react-pdf clips an
 *    unsplittable node taller than the page, while a split row loses nothing.
 *    The header row repeats on every page the table spans.
 *  - A long table is split by the document into one `<Page>` per chunk
 *    (`paginateLedger`), each rendering its rows with the shared `plan`.
 *  - `footer` (the totals) is not split, and when the last row is short it and
 *    the footer form one unsplittable block, so a total never appears without
 *    a row above it. A longer last row is laid out on its own, and on a page
 *    too short to hold a totals block the footer may split: an unsplittable
 *    block must always fit the page.
 *
 * Why the table has bottom padding and no bottom margin, and rows carry no
 * `minPresenceAhead`: react-pdf moves a node to the next page when it fits
 * but its bottom margin (or `minPresenceAhead`) crosses the page end and more
 * content follows. Its guard against doing that to a node already at the top
 * of a page never holds below page padding or a repeating header, so a node
 * that still cannot satisfy the rule on a fresh page is moved forever and the
 * render never returns. A table remainder ending in the last few points of a
 * page did exactly that: about 1 multi-page statement in 60.
 *
 * Why the text column is `flexGrow: 1, flexBasis: 0`: with an automatic basis,
 * react-pdf measures the text at the whole row width on the first layout pass
 * and caches those lines. When Yoga then shrinks the box, the cached lines are
 * not laid out again and the text paints across the neighbouring columns. A
 * zero basis means the text is only ever measured at its final width.
 * Fixed columns also set `minWidth`, because react-pdf turns `flexShrink: 0`
 * into 1 and would otherwise shrink them.
 */

import * as React from 'react';
import { View, Text, StyleSheet } from '@react-pdf/renderer';
import { DEFAULT_COLORS, DEFAULT_SPACING } from '../core/theme';
import { pickFontFamily } from '../core/fonts';
import { keepWordsWhole, toPrintable, wrapLongTokens } from '../core/text';
import {
  BODY_LINE_HEIGHT,
  DEFAULT_CONTENT_HEIGHT_PT,
  META_LINE_HEIGHT,
  estimateRowHeight,
  pageBreakLimits,
  planLedger,
  type LedgerColumn,
  type LedgerDensity,
  type LedgerPlan,
  type LedgerRow,
  type PlannedColumn,
} from './ledger-layout';

export interface LedgerTableProps {
  columns: readonly LedgerColumn[];
  rows: readonly LedgerRow[];
  /** Width between the page margins, in points. See `contentWidthPt`. */
  contentWidth: number;
  /**
   * Height between the page margins, in points (`contentHeightPt`). Sets how
   * tall a block the table may keep unsplit. Defaults to A4 portrait at 15 mm.
   */
  contentHeight?: number;
  /** Rendered after the last row and never split. Shares a page with the last row when that row is short. */
  footer?: React.ReactNode;
  /** Generous estimate of the footer's height, in points, when it is taller than a totals block. */
  footerHeight?: number;
  /**
   * The plan of the whole table, when this renders one page of it
   * (`paginateLedger`). `rows` are then that page's planned rows, and every
   * page keeps the same column widths.
   */
  plan?: LedgerPlan;
}

const styles = StyleSheet.create({
  tableWithFooter: { paddingBottom: 0 },
  table: {
    flexDirection: 'column',
    paddingBottom: DEFAULT_SPACING.md,
  },
  headerRow: {
    flexDirection: 'row',
    backgroundColor: DEFAULT_COLORS.surfaceMuted,
    borderBottomWidth: 0.75,
    borderBottomColor: DEFAULT_COLORS.borderStrong,
  },
  row: {
    flexDirection: 'row',
    borderBottomWidth: 0.5,
    borderBottomColor: DEFAULT_COLORS.border,
  },
  header: {
    fontWeight: 700,
    color: DEFAULT_COLORS.text,
    letterSpacing: 0.2,
  },
  body: {
    color: DEFAULT_COLORS.text,
    lineHeight: BODY_LINE_HEIGHT,
  },
  meta: {
    color: DEFAULT_COLORS.textMuted,
    lineHeight: META_LINE_HEIGHT,
    marginTop: 1,
  },
  muted: {
    color: DEFAULT_COLORS.textMuted,
  },
  right: {
    textAlign: 'right',
  },
  footer: {
    marginTop: DEFAULT_SPACING.sm,
  },
});

const isRightAligned = (c: PlannedColumn) => c.kind !== 'text' && c.kind !== 'date';

function cellBox(c: PlannedColumn, d: LedgerDensity, padY: number) {
  const padding = { paddingHorizontal: d.padX, paddingVertical: padY };
  return c.width === undefined
    ? { ...padding, flexGrow: 1, flexBasis: 0, minWidth: 0 }
    : { ...padding, width: c.width, minWidth: c.width, flexGrow: 0 };
}

export const LedgerTable: React.FC<LedgerTableProps> = ({
  columns,
  rows,
  contentWidth,
  contentHeight = DEFAULT_CONTENT_HEIGHT_PT,
  footer,
  footerHeight,
  plan: wholePlan,
}) => {
  const plan = wholePlan ?? planLedger(columns, rows, contentWidth);
  const tableRows = wholePlan ? rows : plan.rows;
  const limits = pageBreakLimits(contentHeight, footerHeight);
  const densityOf = (c: PlannedColumn) => (c.width === undefined ? plan.density : plan.numericDensity);

  const prepare = (c: PlannedColumn, text: string, size: number) => {
    const printable = toPrintable(text);
    return c.kind === 'text' ? wrapLongTokens(printable, plan.textWidth, size) : printable;
  };

  const renderRow = (row: LedgerRow, index: number) => (
    <View key={index} style={styles.row} wrap={estimateRowHeight(plan, row) > limits.unsplitRowMax}>
      {plan.columns.map((c) => {
        const d = densityOf(c);
        const cell = row[c.key];
        const empty = !cell || cell.primary === '';
        const primary = cell && !empty ? prepare(c, cell.primary, d.body) : (c.placeholder ?? '');
        const align = isRightAligned(c) ? styles.right : {};
        return (
          <View key={c.key} style={cellBox(c, d, plan.density.padY)}>
            <Text
              hyphenationCallback={keepWordsWhole}
              style={[
                styles.body,
                { fontSize: d.body, fontFamily: pickFontFamily(primary) },
                align,
                empty ? styles.muted : {},
              ]}
            >
              {primary}
            </Text>
            {cell?.secondary ? (
              <Text
                hyphenationCallback={keepWordsWhole}
                style={[
                  styles.meta,
                  { fontSize: d.meta, fontFamily: pickFontFamily(cell.secondary) },
                  align,
                ]}
              >
                {prepare(c, cell.secondary, d.meta)}
              </Text>
            ) : null}
          </View>
        );
      })}
    </View>
  );

  const last = tableRows.length - 1;
  const groupLastRow =
    !!footer && last >= 0 && estimateRowHeight(plan, tableRows[last]) <= limits.keepWithFooterMax;

  return (
    <View style={footer ? [styles.table, styles.tableWithFooter] : styles.table}>
      <View style={styles.headerRow} fixed>
        {plan.columns.map((c) => (
          <View key={c.key} style={cellBox(c, densityOf(c), plan.density.padY)}>
            <Text
              hyphenationCallback={keepWordsWhole}
              style={[
                styles.header,
                { fontSize: densityOf(c).header, fontFamily: pickFontFamily(c.header) },
                isRightAligned(c) ? styles.right : {},
              ]}
            >
              {c.header}
            </Text>
          </View>
        ))}
      </View>
      {tableRows.map((row, i) => (i === last && groupLastRow ? null : renderRow(row, i)))}
      {footer ? (
        <View wrap={!limits.keepFooterWhole}>
          {groupLastRow ? renderRow(tableRows[last], last) : null}
          <View style={styles.footer}>{footer}</View>
        </View>
      ) : null}
    </View>
  );
};
