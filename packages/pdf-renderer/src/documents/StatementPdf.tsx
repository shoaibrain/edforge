/**
 * `<StatementPdf>` — statement of account.
 *
 * The document that answers "what does this family owe in total?". It shows a
 * previous balance, the period's activity, and a total due.
 *
 * **It restates; it never re-charges.** EdForge bills open-item: issuing an
 * invoice posts a ledger debit, payments are allocated to a named invoice, and
 * the duplicate guard is per (student, period, fee). Folding arrears into a new
 * *invoice* would debit the same rupees twice and leave two documents demanding
 * them. So the arrears appear here, on a document that reports — and the
 * `restatementNotice` says so in both languages, because a parent handed a
 * total has every reason to assume it is a new bill.
 *
 * **What it shares with `<InvoicePdf>`.** The activity table is the shared
 * `LedgerTable`, with date/charges/payments/running-balance columns, so it
 * wraps, aligns and paginates exactly like invoice and receipt line items.
 * The totals stay local: `TotalsBlock`'s entries are `subtotal/taxTotal/…`,
 * while a statement's are previous/charges/payments/due, and mapping one onto
 * the other would mean field names that lie.
 *
 * **One `<Page>` per page of rows.** A statement can run to hundreds of lines.
 * react-pdf paginates a single long flow by laying out the whole remainder
 * again at every page break, so one flow costs pages × rows: 587 lines took
 * 14 s and timed out behind the 29 s gateway on the 1-vCPU function. The rows
 * are chunked up front (`paginateLedger`) against generous estimates of what
 * the first page (letterhead, title, metadata) and the last page (totals,
 * notices, signature) carry besides the table, which keeps the cost linear.
 */

import * as React from 'react';
import { View, Text, StyleSheet } from '@react-pdf/renderer';
import { Document } from '../primitives/Document';
import { Page } from '../primitives/Page';
import { footerTextOf, letterheadOf, principalSignatureOf, schoolNameIn } from '../core/school-paper';
import { BrandedHeader, headerTextLines } from '../primitives/BrandedHeader';
import { BrandedFooter } from '../primitives/BrandedFooter';
import { CHECK_FOOTER_MARGIN_MM, CheckFooter, type PaperCheck } from '../components/PaperParts';
import { ContinuationLine } from '../primitives/ContinuationLine';
import { KeyValueTable, type KeyValueEntry } from '../components/KeyValueTable';
import { LedgerTable } from '../components/LedgerTable';
import {
  BODY_LINE_HEIGHT,
  paginateLedger,
  planLedger,
  type LedgerCell,
  type LedgerColumn,
  type LedgerRow,
} from '../components/ledger-layout';
import { SignatureLine } from '../components/SignatureLine';
import { resolveLabelLanguages, t, type Lang } from '../core/i18n';
import { formatDate, formatCurrency, formatNamedAmount, type DateFormat } from '../core/format';
import { contentHeightPt, contentWidthPt, textWidthPt } from '../core/measure';
import { pickFontFamily } from '../core/fonts';
import { DEFAULT_COLORS, DEFAULT_FONT_SIZE, DEFAULT_SPACING } from '../core/theme';
import type { DocumentComponentProps, PdfTemplateConfig } from '../descriptors/types';

export interface StatementTemplateConfig extends PdfTemplateConfig {
  columns: {
    /** Always rendered; present so the interface enumerates every column. */
    date: boolean;
    /** Always rendered — see `date`. */
    description: boolean;
    charges: boolean;
    payments: boolean;
    balance: boolean;
  };
  totalsSection: {
    showPreviousBalance: boolean;
    showPeriodCharges: boolean;
    showPeriodPayments: boolean;
  };
  /**
   * Print the "this is not an additional charge" disclaimer. On by default.
   * Turning it off is an operator decision, not a developer one.
   */
  showRestatementNotice: boolean;
  footer: PdfTemplateConfig['footer'] & {
    showSignatureLine: boolean;
  };
}

export interface StatementLineItem {
  /** The day the entry was posted. */
  date: string;
  /** The day the amount belongs to when it is not `date`, e.g. a previous balance's as-of date. */
  effectiveDate?: string;
  /** The day a payment was received, when it was recorded on a later day (`date`). */
  receivedDate?: string;
  description: string;
  debit: number;
  credit: number;
  /** Running balance after this entry, recomputed server-side from the previous balance. */
  balance: number;
}

export interface StatementDocumentData {
  accountId: string;
  /** Printed in place of the account id, which means nothing to a family. */
  studentNumber?: string;
  studentName: string;
  gradeLevel?: string;
  periodFrom: string;
  periodTo: string;
  generatedAt: string;
  /** The school's day of generation (tenant timezone); `generatedAt` is a UTC instant. */
  statementDate?: string;
  previousBalance: number;
  lines: StatementLineItem[];
  periodCharges: number;
  periodPayments: number;
  closingBalance: number;
  /**
   * FIN-8.1 split of the period totals, signed as on the ledger. When present,
   * each total is printed under the lines that make it up.
   */
  breakdown?: StatementBreakdown;
  /** Unsettled portion of the pre-EdForge carry-forward, when the account has one. */
  openingBalanceRemaining?: number;
  /** Period activity exceeded the server's page ceiling; `lines` is incomplete. */
  truncated: boolean;
  currency: string;
  check?: PaperCheck;
}

export interface StatementBreakdown {
  grossCharges: number;
  adjustments: number;
  writeOffs: number;
  grossReceipts: number;
  /** A reduction on the credit side that is not a payment (pre-FIN-6.2 opening revisions). */
  creditAdjustments?: number;
  voids: number;
  refunds: number;
}

const styles = StyleSheet.create({
  metaBlock: {
    marginTop: DEFAULT_SPACING.md,
    marginBottom: DEFAULT_SPACING.md,
  },
  sectionTitle: {
    fontSize: DEFAULT_FONT_SIZE.md,
    fontWeight: 700,
    color: DEFAULT_COLORS.text,
    marginBottom: DEFAULT_SPACING.xs,
  },
  sectionTitleSecondary: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    color: DEFAULT_COLORS.textMuted,
    marginBottom: DEFAULT_SPACING.sm,
  },
  activityTitle: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    fontWeight: 700,
    color: DEFAULT_COLORS.text,
    marginBottom: DEFAULT_SPACING.xs,
  },
  emptyNotice: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    color: DEFAULT_COLORS.textMuted,
    paddingVertical: DEFAULT_SPACING.sm,
  },
  totals: {
    flexDirection: 'column',
    alignSelf: 'flex-end',
    width: '55%',
    marginBottom: DEFAULT_SPACING.md,
  },
  totalsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 2,
    borderBottomWidth: 0.5,
    borderBottomColor: DEFAULT_COLORS.border,
  },
  totalsRowDue: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 4,
    marginTop: DEFAULT_SPACING.xs,
    borderTopWidth: 1,
    borderTopColor: DEFAULT_COLORS.text,
    borderBottomWidth: 1,
    borderBottomColor: DEFAULT_COLORS.text,
  },
  // Labels take the space the value leaves (zero flex basis), so a long label
  // wraps instead of painting over the amount — see LedgerTable for why an
  // automatic basis lets react-pdf paint text wider than its box.
  totalsLabel: {
    flexGrow: 1,
    flexBasis: 0,
    paddingRight: DEFAULT_SPACING.sm,
    fontSize: DEFAULT_FONT_SIZE.sm,
    color: DEFAULT_COLORS.text,
  },
  totalsValue: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    color: DEFAULT_COLORS.text,
  },
  totalsLabelDetail: {
    flexGrow: 1,
    flexBasis: 0,
    paddingLeft: DEFAULT_SPACING.sm,
    paddingRight: DEFAULT_SPACING.sm,
    fontSize: DEFAULT_FONT_SIZE.sm * 0.9,
    color: DEFAULT_COLORS.textMuted,
  },
  totalsValueDetail: {
    fontSize: DEFAULT_FONT_SIZE.sm * 0.9,
    color: DEFAULT_COLORS.textMuted,
  },
  totalsLabelDue: {
    flexGrow: 1,
    flexBasis: 0,
    paddingRight: DEFAULT_SPACING.sm,
    fontSize: DEFAULT_FONT_SIZE.md,
    fontWeight: 700,
    color: DEFAULT_COLORS.text,
  },
  totalsValueDue: {
    fontSize: DEFAULT_FONT_SIZE.md,
    fontWeight: 700,
    color: DEFAULT_COLORS.text,
  },
  notice: {
    marginTop: DEFAULT_SPACING.sm,
    padding: DEFAULT_SPACING.sm,
    backgroundColor: '#F8F9FA',
    borderLeftWidth: 3,
    borderLeftColor: DEFAULT_COLORS.border,
  },
  noticeText: {
    fontSize: DEFAULT_FONT_SIZE.sm * 0.9,
    color: DEFAULT_COLORS.text,
  },
});

/**
 * A statement date cell. With a Bikram Sambat calendar the B.S. date comes
 * first; in dual mode the A.D. date sits under it, muted. The "B.S." prefix the
 * metadata block prints is dropped here so the column stays narrow — a year
 * in the 2080s reads as B.S. on its own.
 */
function dateCell(isoDate: string, format: DateFormat, lang: Lang): LedgerCell {
  if (format === 'gregorian') return { primary: formatDate(isoDate, 'gregorian', lang) };
  const bs = formatDate(isoDate, 'bikram_sambat').replace(/^B\.S\. /, '');
  return format === 'dual' ? { primary: bs, secondary: formatDate(isoDate, 'gregorian') } : { primary: bs };
}

function primary(key: string, langs: readonly Lang[]): string {
  return t('statement', key, langs[0]);
}

function secondary(key: string, langs: readonly Lang[]): string | undefined {
  return langs.length >= 2 ? t('statement', key, langs[1]) : undefined;
}

/** Lines `text` wraps to at `size` in `width` points, erring high. */
function wrappedLines(text: string, size: number, width: number): number {
  return Math.max(1, Math.ceil((textWidthPt(text, size) * 1.1) / Math.max(width, 1)));
}

const lineHeight = (size: number) => size * BODY_LINE_HEIGHT;

/** Room kept on the last page so a short estimate does not push the totals onto a page of their own. */
const TRAILER_SLACK_PT = 24;

export const StatementPdf: React.FC<
  DocumentComponentProps<StatementDocumentData, StatementTemplateConfig>
> = ({ data, template, branding, settings }) => {
  const langs = resolveLabelLanguages(template.labelLanguages);
  const isDualLang = langs.length >= 2;

  const renderCurrency = (v: number): string =>
    formatNamedAmount(v, data.currency, template.currencyDisplay, settings.defaultLocale);
  const renderMoney = (v: number): string =>
    formatCurrency(v, data.currency, { locale: settings.defaultLocale, showSymbol: false });

  const { branding: headerBranding, config: headerConfig } = letterheadOf(branding, template);

  const fmt = (d: string) => formatDate(d, template.dateFormat, langs[0]);

  const reference = data.studentNumber
    ? { label: primary('studentId', langs), value: data.studentNumber }
    : { label: primary('accountNumber', langs), value: data.accountId };

  const metadataEntries: KeyValueEntry[] = [
    reference,
    { label: primary('studentName', langs), value: data.studentName },
    { label: primary('gradeLevel', langs), value: data.gradeLevel },
    {
      label: primary('period', langs),
      value: `${fmt(data.periodFrom)} — ${fmt(data.periodTo)}`,
    },
    {
      label: primary('statementDate', langs),
      value: fmt(data.statementDate ?? data.generatedAt.slice(0, 10)),
    },
  ];

  // Same letterhead rule as the invoice: an operator letterhead already carries
  // the school's header/footer chrome, so the renderer must not paint its own
  // on top of it.
  const hasLetterhead = !!branding.letterheadBackgroundSrc;
  const margins = {
    top: template.margins.top + (hasLetterhead ? 40 : 0),
    right: template.margins.right,
    bottom: template.margins.bottom + (hasLetterhead ? 20 : 0) + (data.check ? CHECK_FOOTER_MARGIN_MM : 0),
    left: template.margins.left,
  };

  const columns: LedgerColumn[] = [
    {
      key: 'date',
      // The cells drop the "B.S." prefix to stay narrow, so the header carries it.
      header: template.dateFormat === 'gregorian' ? primary('date', langs) : `${primary('date', langs)} (B.S.)`,
      kind: 'date',
    },
    { key: 'description', header: primary('description', langs), kind: 'text' },
  ];
  for (const key of ['charges', 'payments', 'balance'] as const) {
    if (template.columns[key]) columns.push({ key, header: primary(key, langs), kind: 'money' });
  }

  // A ledger row is one-sided: the unused Charges or Payments cell stays blank.
  const rows: LedgerRow[] = data.lines.map((line) => ({
    date: dateCell(line.date, template.dateFormat, langs[0]),
    description: {
      primary: line.description,
      ...(line.effectiveDate && line.effectiveDate !== line.date
        ? { secondary: t('statement', 'effectiveAsOf', langs[0], { date: fmt(line.effectiveDate) }) }
        : line.receivedDate
          ? { secondary: t('statement', 'receivedRecorded', langs[0], { received: fmt(line.receivedDate), recorded: fmt(line.date) }) }
          : {}),
    },
    charges: line.debit ? { primary: renderMoney(line.debit) } : undefined,
    payments: line.credit ? { primary: renderMoney(line.credit) } : undefined,
    balance: { primary: renderMoney(line.balance) },
  }));

  const totalsRow = (key: string, value: number, detail = false) => (
    <View key={key} style={styles.totalsRow}>
      <Text
        style={[
          detail ? styles.totalsLabelDetail : styles.totalsLabel,
          { fontFamily: pickFontFamily(primary(key, langs)) },
        ]}
      >
        {primary(key, langs)}
      </Text>
      <Text style={detail ? styles.totalsValueDetail : styles.totalsValue}>
        {renderCurrency(value)}
      </Text>
    </View>
  );

  // Gross lines always print; a detail line prints only when it moved money.
  const detailRow = (key: string, value: number | undefined) =>
    value ? totalsRow(key, value, true) : null;
  const b = data.breakdown;
  // D-11: money the school holds for the family is a credit, not a negative due.
  const closingKey = data.closingBalance < 0 ? 'credit' : 'totalDue';
  const totals = (
    <View style={styles.totals}>
      {template.totalsSection.showPreviousBalance && totalsRow('previousBalance', data.previousBalance)}
      {template.totalsSection.showPeriodCharges && b && [
        totalsRow('grossCharges', b.grossCharges, true),
        detailRow('adjustments', b.adjustments),
        detailRow('writeOffs', b.writeOffs),
      ]}
      {template.totalsSection.showPeriodCharges && totalsRow('periodCharges', data.periodCharges)}
      {template.totalsSection.showPeriodPayments && b && [
        totalsRow('grossReceipts', b.grossReceipts, true),
        detailRow('creditAdjustments', b.creditAdjustments),
        detailRow('voids', b.voids),
        detailRow('refunds', b.refunds),
      ]}
      {template.totalsSection.showPeriodPayments && totalsRow('periodPayments', data.periodPayments)}
      <View style={styles.totalsRowDue}>
        <Text
          style={[
            styles.totalsLabelDue,
            { fontFamily: pickFontFamily(primary(closingKey, langs)) },
          ]}
        >
          {primary(closingKey, langs)}
        </Text>
        <Text style={styles.totalsValueDue}>{renderCurrency(Math.abs(data.closingBalance))}</Text>
      </View>
      {data.openingBalanceRemaining != null &&
        data.openingBalanceRemaining > 0 &&
        totalsRow('openingBalanceRemaining', data.openingBalanceRemaining)}
    </View>
  );

  const contentWidth = contentWidthPt(template.pageSize, template.orientation, margins);
  const contentHeight = contentHeightPt(template.pageSize, template.orientation, margins);

  const visibleMetadata = metadataEntries.filter((e) => e.value != null && String(e.value).trim() !== '');
  const brandedHeaderHeight = (() => {
    if (hasLetterhead) return 0;
    const lines = headerTextLines(headerBranding, headerConfig.script);
    const text =
      (headerConfig.showSchoolName !== false ? lines.names.length * (lineHeight(DEFAULT_FONT_SIZE.lg) + 2) : 0) +
      (headerConfig.tagline ? lineHeight(DEFAULT_FONT_SIZE.xs) + 4 : 0) +
      lines.extraLines.length * DEFAULT_FONT_SIZE.xs * 1.3 +
      (headerConfig.showSchoolAddress !== false ? lines.address.length * DEFAULT_FONT_SIZE.xs * 1.3 : 0) +
      (headerConfig.showContact !== false && (headerBranding.phone || headerBranding.email) ? 2 * DEFAULT_FONT_SIZE.xs * 1.3 : 0);
    const logo = headerConfig.showLogo !== false && headerBranding.logoSrc ? 64 : 0;
    return Math.max(logo, text) + DEFAULT_SPACING.md + 1 + DEFAULT_SPACING.lg;
  })();
  const metadataHeight =
    DEFAULT_SPACING.md * 3 +
    lineHeight(DEFAULT_FONT_SIZE.md) +
    DEFAULT_SPACING.xs +
    (isDualLang ? lineHeight(DEFAULT_FONT_SIZE.sm) + DEFAULT_SPACING.sm : 0) +
    visibleMetadata.reduce(
      (h, e) => h + 4 + wrappedLines(String(e.value), DEFAULT_FONT_SIZE.sm, (contentWidth * 2) / 3) * lineHeight(DEFAULT_FONT_SIZE.sm),
      0,
    );
  const activityTitleHeight = lineHeight(DEFAULT_FONT_SIZE.sm) + DEFAULT_SPACING.xs;

  const totalsRowCount =
    (template.totalsSection.showPreviousBalance ? 1 : 0) +
    (template.totalsSection.showPeriodCharges ? 1 + (b ? 1 + (b.adjustments ? 1 : 0) + (b.writeOffs ? 1 : 0) : 0) : 0) +
    (template.totalsSection.showPeriodPayments
      ? 1 + (b ? 1 + (b.creditAdjustments ? 1 : 0) + (b.voids ? 1 : 0) + (b.refunds ? 1 : 0) : 0)
      : 0) +
    (data.openingBalanceRemaining != null && data.openingBalanceRemaining > 0 ? 1 : 0);
  const totalsHeight =
    DEFAULT_SPACING.sm + totalsRowCount * (lineHeight(DEFAULT_FONT_SIZE.sm) + 5) + lineHeight(DEFAULT_FONT_SIZE.md) + 14 + DEFAULT_SPACING.md * 2;
  const noticeHeight = (texts: string[]) =>
    DEFAULT_SPACING.sm * 3 +
    texts.reduce(
      (h, text) => h + wrappedLines(text, DEFAULT_FONT_SIZE.sm * 0.9, contentWidth - DEFAULT_SPACING.sm * 2 - 3) * lineHeight(DEFAULT_FONT_SIZE.sm * 0.9),
      0,
    );
  const trailerHeight =
    totalsHeight +
    (data.truncated ? noticeHeight([primary('truncatedNotice', langs)]) : 0) +
    (template.showRestatementNotice
      ? noticeHeight([primary('restatementNotice', langs), ...(isDualLang ? [secondary('restatementNotice', langs) ?? ''] : [])])
      : 0) +
    (template.footer.showSignatureLine ? DEFAULT_SPACING.lg + (principalSignatureOf(branding) ? 34 : 0) + 26 + lineHeight(DEFAULT_FONT_SIZE.xs) : 0) +
    TRAILER_SLACK_PT;

  const plan = planLedger(columns, rows, contentWidth);
  const pages: LedgerRow[][] =
    data.lines.length === 0
      ? [[]]
      : paginateLedger(plan, {
          firstPage: contentHeight - brandedHeaderHeight - metadataHeight - activityTitleHeight,
          otherPages: contentHeight,
          trailer: trailerHeight,
        });
  const lastPage = pages.length - 1;

  const notices = (
    <>
      {data.truncated && (
        <View style={styles.notice} wrap={false}>
          <Text
            style={[
              styles.noticeText,
              { fontFamily: pickFontFamily(primary('truncatedNotice', langs)) },
            ]}
          >
            {primary('truncatedNotice', langs)}
          </Text>
        </View>
      )}

      {template.showRestatementNotice && (
        <View style={styles.notice} wrap={false}>
          <Text
            style={[
              styles.noticeText,
              { fontFamily: pickFontFamily(primary('restatementNotice', langs)) },
            ]}
          >
            {primary('restatementNotice', langs)}
          </Text>
          {isDualLang && (
            <Text
              style={[
                styles.noticeText,
                { fontFamily: pickFontFamily(secondary('restatementNotice', langs) ?? '') },
              ]}
            >
              {secondary('restatementNotice', langs)}
            </Text>
          )}
        </View>
      )}

      {template.footer.showSignatureLine && (
        <SignatureLine
          caption={schoolNameIn(branding, langs[0])}
          signatureSrc={principalSignatureOf(branding)}
          align="right"
        />
      )}
    </>
  );

  return (
    <Document title={`Statement ${reference.value}`} subject="Statement of Account">
      {pages.map((pageRows, pageIndex) => (
        <Page
          key={pageIndex}
          size={template.pageSize}
          orientation={template.orientation}
          margins={margins}
          letterheadBackgroundSrc={branding.letterheadBackgroundSrc}
          typeface={branding.typeface}
        >
          <ContinuationLine
            school={schoolNameIn(branding, langs[0])}
            parts={[`${reference.label} ${reference.value}`]}
            margins={margins}
            lang={langs[0]}
          />
          {pageIndex === 0 && (
            <>
              {!hasLetterhead && <BrandedHeader branding={headerBranding} config={headerConfig} />}

              <View style={styles.metaBlock}>
                <Text
                  style={[styles.sectionTitle, { fontFamily: pickFontFamily(primary('title', langs)) }]}
                >
                  {primary('title', langs)}
                </Text>
                {isDualLang && (
                  <Text
                    style={[
                      styles.sectionTitleSecondary,
                      { fontFamily: pickFontFamily(secondary('title', langs) ?? '') },
                    ]}
                  >
                    {secondary('title', langs)}
                  </Text>
                )}
                <KeyValueTable entries={metadataEntries} />
              </View>

              <Text
                minPresenceAhead={60}
                style={[styles.activityTitle, { fontFamily: pickFontFamily(primary('activity', langs)) }]}
              >
                {primary('activity', langs)}
              </Text>
            </>
          )}

          {data.lines.length === 0 ? (
            <>
              <Text
                style={[
                  styles.emptyNotice,
                  { fontFamily: pickFontFamily(primary('noActivity', langs)) },
                ]}
              >
                {primary('noActivity', langs)}
              </Text>
              {totals}
            </>
          ) : (
            <LedgerTable
              columns={columns}
              rows={pageRows}
              plan={plan}
              contentWidth={contentWidth}
              contentHeight={contentHeight}
              footer={pageIndex === lastPage ? totals : undefined}
            />
          )}

          {pageIndex === lastPage && notices}

          {data.check && <CheckFooter check={data.check} langs={langs} />}
          {!hasLetterhead && (
            <BrandedFooter
              text={footerTextOf(branding, template)}
              showPageNumbers={template.footer.showPageNumbers}
              lang={langs[0]}
            />
          )}
        </Page>
      ))}
    </Document>
  );
};
