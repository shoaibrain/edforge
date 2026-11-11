/**
 * LedgerTable — the one table every financial document renders its rows with.
 *
 * Rules (see `ledger-layout.ts` for how widths are planned):
 *  - Numeric and date columns have fixed widths and never wrap, so a figure
 *    sits at the same x position on every row and every page.
 *  - Text columns take the remaining width and wrap between words. Words are
 *    never hyphenated; a token wider than the column is pre-wrapped at its own
 *    separators.
 *  - A row is not split across pages unless it is estimated taller than
 *    `UNSPLIT_ROW_MAX_PT` (react-pdf clips an unsplittable node taller than
 *    the page; a split row loses nothing). The header row repeats on every
 *    page the table spans.
 *  - `footer` (the totals) is never split. When the last row is short
 *    (`KEEP_WITH_FOOTER_ROW_MAX_PT`) it and the footer form one unsplittable
 *    block, so a total never appears without a row above it. A longer last
 *    row is laid out on its own: an unsplittable block must fit a page.
 *    `minPresenceAhead` is not used for this — under the repeating header
 *    react-pdf always judges that moving the row helps, and loops forever
 *    when row and footer cannot share any page.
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
  KEEP_WITH_FOOTER_ROW_MAX_PT,
  META_LINE_HEIGHT,
  UNSPLIT_ROW_MAX_PT,
  estimateRowHeight,
  planLedger,
  type LedgerColumn,
  type LedgerDensity,
  type LedgerRow,
  type PlannedColumn,
} from './ledger-layout';

export interface LedgerTableProps {
  columns: readonly LedgerColumn[];
  rows: readonly LedgerRow[];
  /** Width between the page margins, in points. See `contentWidthPt`. */
  contentWidth: number;
  /** Rendered after the last row and never split. Shares a page with the last row when that row is short. */
  footer?: React.ReactNode;
}

const styles = StyleSheet.create({
  table: {
    flexDirection: 'column',
    marginBottom: DEFAULT_SPACING.md,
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

function cellBox(c: PlannedColumn, d: LedgerDensity) {
  const padding = { paddingHorizontal: d.padX, paddingVertical: d.padY };
  return c.width === undefined
    ? { ...padding, flexGrow: 1, flexBasis: 0, minWidth: 0 }
    : { ...padding, width: c.width, minWidth: c.width, flexGrow: 0 };
}

export const LedgerTable: React.FC<LedgerTableProps> = ({ columns, rows, contentWidth, footer }) => {
  const plan = planLedger(columns, rows, contentWidth);
  const d = plan.density;

  const prepare = (c: PlannedColumn, text: string, size: number) => {
    const printable = toPrintable(text);
    return c.kind === 'text' ? wrapLongTokens(printable, plan.textWidth, size) : printable;
  };

  const renderRow = (row: LedgerRow, index: number) => (
    <View key={index} style={styles.row} wrap={estimateRowHeight(plan, row) > UNSPLIT_ROW_MAX_PT}>
      {plan.columns.map((c) => {
        const cell = row[c.key];
        const empty = !cell || cell.primary === '';
        const primary = cell && !empty ? prepare(c, cell.primary, d.body) : (c.placeholder ?? '');
        const align = isRightAligned(c) ? styles.right : {};
        return (
          <View key={c.key} style={cellBox(c, d)}>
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

  const last = plan.rows.length - 1;
  const groupLastRow =
    !!footer && last >= 0 && estimateRowHeight(plan, plan.rows[last]) <= KEEP_WITH_FOOTER_ROW_MAX_PT;

  return (
    <View style={styles.table}>
      <View style={styles.headerRow} fixed>
        {plan.columns.map((c) => (
          <View key={c.key} style={cellBox(c, d)}>
            <Text
              hyphenationCallback={keepWordsWhole}
              style={[
                styles.header,
                { fontSize: d.header, fontFamily: pickFontFamily(c.header) },
                isRightAligned(c) ? styles.right : {},
              ]}
            >
              {c.header}
            </Text>
          </View>
        ))}
      </View>
      {plan.rows.map((row, i) => (i === last && groupLastRow ? null : renderRow(row, i)))}
      {footer ? (
        <View wrap={false}>
          {groupLastRow ? renderRow(plan.rows[last], last) : null}
          <View style={styles.footer}>{footer}</View>
        </View>
      ) : null}
    </View>
  );
};
