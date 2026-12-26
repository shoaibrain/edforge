/**
 * `<InvoicePdf>` — Sprint C.1.1 first document component for the renderer.
 *
 * Composes the C.0 primitives (Document + Page + BrandedHeader + BrandedFooter
 * + Watermark) with the C.0 components (KeyValueTable + LineItemTable +
 * TotalsBlock + SignatureLine). Zero new primitives — this whole document is
 * a composition exercise.
 *
 * Dual-language label rendering: when `template.labelLanguages.length === 2`,
 * each label renders STACKED VERTICALLY (primary in regular size, secondary
 * at 80% size below). PABSON V1 default is `['en', 'ne']`. For single-language
 * templates the secondary line is omitted entirely.
 *
 * Devanagari font selection is automatic via `pickFontFamily(text)` inside the
 * primitive components — no work required by this document.
 */

import * as React from 'react';
import { View, Text, StyleSheet } from '@react-pdf/renderer';
import { Document } from '../primitives/Document';
import { Page } from '../primitives/Page';
import { footerTextOf, letterheadOf, principalSignatureOf, schoolNameIn } from '../core/school-paper';
import { BrandedHeader } from '../primitives/BrandedHeader';
import { BrandedFooter } from '../primitives/BrandedFooter';
import { Watermark } from '../primitives/Watermark';
import { ContinuationLine } from '../primitives/ContinuationLine';
import { KeyValueTable, type KeyValueEntry } from '../components/KeyValueTable';
import { LineItemTable, type LineItem } from '../components/LineItemTable';
import { TOTALS_FOOTER_HEIGHT_PT } from '../components/ledger-layout';
import { TotalsBlock } from '../components/TotalsBlock';
import { SignatureLine } from '../components/SignatureLine';
import { CHECK_FOOTER_MARGIN_MM, CheckFooter, FigureBox, PaperSubject, type FigureBoxProps, type PaperCheck } from '../components/PaperParts';
import { rupeesInWords } from '../core/words';
import { resolveLabelLanguages, t, type Lang } from '../core/i18n';
import { academicYearLabel, formatDate, formatCurrency } from '../core/format';
import { contentHeightPt, contentWidthPt } from '../core/measure';
import { pickFontFamily } from '../core/fonts';
import { keepWordsWhole, toPrintable } from '../core/text';
import { DEFAULT_COLORS, DEFAULT_FONT_SIZE, DEFAULT_SPACING } from '../core/theme';
import type {
  DocumentComponentProps,
  PdfTemplateConfig,
} from '../descriptors/types';

/**
 * Per-doc-type config for invoices. Extends the shared `PdfTemplateConfig`
 * with line-item column visibility + totals-block visibility — both editor-
 * configurable via `invoiceDescriptor.configurableFields`.
 */
export interface InvoiceTemplateConfig extends PdfTemplateConfig {
  lineItemColumns: {
    description: boolean;
    quantity: boolean;
    amount: boolean;
    discount: boolean;
    taxRate: boolean;
    taxAmount: boolean;
    total: boolean;
  };
  totalsSection: {
    showSubtotal: boolean;
    showTaxTotal: boolean;
    showDiscountTotal: boolean;
    showAmountPaid: boolean;
    showAmountDue: boolean;
  };
  footer: PdfTemplateConfig['footer'] & {
    showSignatureLine: boolean;
  };
}

/**
 * Invoice data shape the document component renders. This is the minimum
 * surface the renderer needs — the actual @aibrains/shared-types Invoice
 * has more fields (taxSummary, statusHistory, etc.) that the renderer
 * ignores. Endpoint callers can pass the full Invoice; structural typing
 * lets the extra fields through harmlessly.
 */
export interface InvoiceDocumentData {
  invoiceNumber: string;
  issuedDate: string;
  dueDate: string;
  academicYear?: string;
  billingPeriod?: string;
  studentName: string;
  studentId?: string;
  /** The school's own number for the student. `studentId` is internal and never printed. */
  studentNumber?: string;
  gradeLevel?: string;
  lineItems: LineItem[];
  subtotal: number;
  taxTotal: number;
  discountTotal: number;
  grandTotal: number;
  /** Charge adjustments and applied credit notes: lowered the charge, no money paid. */
  amountCredited?: number;
  amountPaid: number;
  amountDue: number;
  currency: string;
  status: 'draft' | 'issued' | 'partially_paid' | 'paid' | 'overdue' | 'cancelled' | 'written_off';
  notes?: string;
  /**
   * What the student's account owed before this invoice was issued, as
   * recorded at issue. A snapshot: it is not part of any total above.
   */
  balanceBroughtForward?: number;
  /** When that figure was read (ISO date or datetime); printed as a date. */
  balanceBroughtForwardAsOf?: string;
  check?: PaperCheck;
}

export interface TotalDueSummary {
  thisInvoice: number;
  balanceBroughtForward: number;
  totalDue: number;
  asOf?: string;
}

/**
 * The "total due" block under the totals, or null when it must not print.
 *
 * It prints only while nothing has been paid on the invoice (`issued` or
 * `overdue`). The brought-forward figure is fixed at issue, so once this
 * invoice is part-paid, paid or closed, adding it to what remains would state
 * a total nobody computed.
 */
export function totalDueSummary(
  data: Pick<InvoiceDocumentData, 'status' | 'amountDue' | 'balanceBroughtForward' | 'balanceBroughtForwardAsOf'>,
): TotalDueSummary | null {
  if (data.status !== 'issued' && data.status !== 'overdue') return null;
  const broughtForward = data.balanceBroughtForward ?? 0;
  if (!(broughtForward > 0)) return null;
  return {
    thisInvoice: data.amountDue,
    balanceBroughtForward: broughtForward,
    totalDue: Math.round((data.amountDue + broughtForward) * 100) / 100,
    asOf: data.balanceBroughtForwardAsOf,
  };
}

function invoiceFigure(
  data: InvoiceDocumentData,
  totalDue: TotalDueSummary | null,
  langs: readonly Lang[],
  money: (v: number) => string,
  date: (v: string) => string,
): FigureBoxProps {
  const both = (key: string) => langs.slice(0, 2).map((lang) => t('invoice', key, lang));
  const word = (key: string) => t('invoice', key, langs[0]);
  const closed = {
    cancelled: 'statusCancelled',
    draft: 'statusDraft',
    written_off: 'statusWrittenOff',
  }[data.status as 'cancelled' | 'draft' | 'written_off'];
  if (closed) return { label: both('invoiceTotal'), figure: money(data.grandTotal), status: word(closed) };
  if (data.status === 'paid') return { label: both('amountReceived'), figure: money(data.amountPaid), status: word('statusPaid') };
  const owed = totalDue?.totalDue ?? data.amountDue;
  if (!(owed > 0)) return { label: both('amountToPay'), figure: money(0), status: word('statusNothingToPay') };
  return {
    label: both('amountToPay'),
    figure: money(owed),
    status: data.status === 'overdue' ? word('statusOverdue') : data.status === 'partially_paid' ? word('statusPartPaid') : undefined,
    sideLabel: both('payBy'),
    side: date(data.dueDate),
  };
}

const styles = StyleSheet.create({
  notesBlock: {
    marginTop: DEFAULT_SPACING.md,
    padding: DEFAULT_SPACING.sm,
    backgroundColor: '#F8F9FA',
    borderLeftWidth: 3,
    borderLeftColor: DEFAULT_COLORS.border,
  },
  notesLabel: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    fontWeight: 700,
    color: DEFAULT_COLORS.text,
    marginBottom: DEFAULT_SPACING.xs,
  },
  notesText: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    color: DEFAULT_COLORS.text,
  },
  closingRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  howToPay: {
    flexGrow: 1,
    flexBasis: 0,
    alignSelf: 'flex-end',
    paddingRight: DEFAULT_SPACING.md,
  },
  words: {
    fontSize: DEFAULT_FONT_SIZE.xs,
    color: DEFAULT_COLORS.textMuted,
    marginBottom: DEFAULT_SPACING.xs,
  },
  howToPayText: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    color: DEFAULT_COLORS.text,
  },
  totalDueBlock: {
    alignSelf: 'flex-end',
    width: '60%',
  },
  totalDueNoteBlock: {
    alignSelf: 'flex-end',
    width: '60%',
    marginBottom: DEFAULT_SPACING.md,
  },
  totalDueRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 2,
  },
  totalDueRowTotal: {
    paddingVertical: 4,
    borderTopWidth: 1,
    borderTopColor: DEFAULT_COLORS.text,
    borderBottomWidth: 1,
    borderBottomColor: DEFAULT_COLORS.text,
    marginTop: DEFAULT_SPACING.xs,
  },
  totalDueLabel: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    color: DEFAULT_COLORS.text,
  },
  totalDueStrong: {
    fontSize: DEFAULT_FONT_SIZE.md,
    fontWeight: 700,
    color: DEFAULT_COLORS.text,
  },
  // Same rule as TotalsBlock: the label takes what the figure leaves, so a
  // long amount on a narrow page wraps the label instead of painting past it.
  totalDueLabelCell: {
    flexGrow: 1,
    flexBasis: 0,
    paddingRight: DEFAULT_SPACING.sm,
  },
  totalDueNote: {
    marginTop: DEFAULT_SPACING.xs,
    fontSize: DEFAULT_FONT_SIZE.sm * 0.8,
    color: DEFAULT_COLORS.textMuted,
  },
});

/**
 * Build a one-line label per the template's labelLanguages. Returns the
 * primary translation; the caller renders the secondary (if present)
 * separately via `buildSecondary`.
 */
function buildPrimary(key: string, langs: readonly Lang[]): string {
  return t('invoice', key, langs[0]);
}

/**
 * Returns the secondary-language label when the template is dual-language,
 * else undefined. The caller renders it stacked below the primary at 80%
 * size with the same family.
 */
function buildSecondary(key: string, langs: readonly Lang[]): string | undefined {
  return langs.length >= 2 ? t('invoice', key, langs[1]) : undefined;
}

/**
 * Dual-language label for free-form labels (not for the table headers which
 * use a single string and are themselves bilingual via Devanagari font run).
 */
const dualLabelStyles = StyleSheet.create({
  primary: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    color: DEFAULT_COLORS.text,
  },
  secondary: {
    fontSize: DEFAULT_FONT_SIZE.sm * 0.8,
    color: DEFAULT_COLORS.textMuted,
  },
});

/** Stacked dual-language label primitive (small enough to inline here). */
const DualLabel: React.FC<{ primary: string; secondary?: string }> = ({ primary, secondary }) => (
  <View>
    <Text style={[dualLabelStyles.primary, { fontFamily: pickFontFamily(primary) }]}>{primary}</Text>
    {secondary && (
      <Text style={[dualLabelStyles.secondary, { fontFamily: pickFontFamily(secondary) }]}>
        {secondary}
      </Text>
    )}
  </View>
);

export interface TotalDueLabels {
  /** Each row's label lines, top to bottom: the first is the primary language. */
  thisInvoice: string[];
  balanceBroughtForward: string[];
  totalDue: string[];
  note: string[];
}

/**
 * The total-due block's labels in every language the template prints, like
 * the invoice title and notes. On an English-first bilingual template a
 * Nepali-reading parent must still be able to read what the figures are.
 * The as-of date sits under the brought-forward label, once, in the primary
 * language (it is a date, not a label).
 */
export function buildTotalDueLabels(langs: readonly Lang[], asOfDate?: string): TotalDueLabels {
  const both = (key: string) => {
    const lines = [t('invoice', key, langs[0])];
    if (langs.length >= 2) lines.push(t('invoice', key, langs[1]));
    return lines;
  };
  return {
    thisInvoice: both('thisInvoice'),
    balanceBroughtForward: [
      ...both('balanceBroughtForward'),
      ...(asOfDate ? [t('invoice', 'balanceAsOf', langs[0], { date: asOfDate })] : []),
    ],
    totalDue: both('totalDue'),
    note: both('balanceBroughtForwardNote'),
  };
}

/**
 * A generous height for the total-due figures, which ride in the line-item
 * table's footer with the totals so the table can keep them on one page.
 */
function totalDueFiguresHeightPt(labels: TotalDueLabels): number {
  const lines = labels.thisInvoice.length + labels.balanceBroughtForward.length + labels.totalDue.length;
  return lines * 16 + 30;
}

/** A generous height for what closes the invoice: the balance note, the notes and the signature. */
function closingHeightPt(balanceNote: boolean, notes: string | undefined, signature: boolean): number {
  const noteLines = notes ? Math.ceil(Math.min(notes.length, 500) / 80) + notes.split('\n').length : 0;
  return (balanceNote ? 70 : 0) + (noteLines ? noteLines * 14 + 50 : 0) + (signature ? 80 : 0);
}

/** A label whose first line is the primary language; the rest sit beneath it, smaller. */
const StackedLabel: React.FC<{ lines: string[]; strong?: boolean }> = ({ lines, strong }) => (
  <View style={styles.totalDueLabelCell}>
    {lines.map((line, index) => (
      <Text
        key={line}
        style={[
          index === 0
            ? strong
              ? styles.totalDueStrong
              : styles.totalDueLabel
            : dualLabelStyles.secondary,
          { fontFamily: pickFontFamily(line) },
        ]}
      >
        {line}
      </Text>
    ))}
  </View>
);

export const InvoicePdf: React.FC<DocumentComponentProps<InvoiceDocumentData, InvoiceTemplateConfig>> = ({
  data,
  template,
  branding,
  settings,
}) => {
  const langs = resolveLabelLanguages(template.labelLanguages);
  // Currency display: shared-types `formatCurrency` exposes `showSymbol` only;
  // map V1 `'symbol'` → showSymbol:true and `'iso-code'`/`'name'` → false (the
  // ISO code prefix is added by the shared-types implementation as the
  // fallback shape). When showSymbol is true the symbol/native symbol is used.
  const renderCurrency = (v: number): string =>
    formatCurrency(v, data.currency, {
      locale: settings.defaultLocale,
      showSymbol: template.currencyDisplay === 'symbol',
    });
  // Rows use the totals' formatter without the symbol, so they add up to the
  // subtotal printed under them (and carry paisa, which formatNumber drops).
  const renderMoney = (v: number): string =>
    formatCurrency(v, data.currency, { locale: settings.defaultLocale, showSymbol: false });

  // Header label resolution — uses BrandedHeader's own config shape
  const { branding: headerBranding, config: headerConfig } = letterheadOf(branding, template);

  // Watermark on draft / cancelled invoices
  const watermarkLabel =
    data.status === 'draft'
      ? t('invoice', 'watermarkDraft', langs[0])
      : data.status === 'cancelled'
        ? t('invoice', 'watermarkCancelled', langs[0])
        : undefined;

  // KeyValueTable expects pre-formatted strings; build them with dual-lang
  // labels rendered ABOVE each value would require a custom row primitive,
  // so V1 uses primary-language labels in the metadata table and emits
  // a small bilingual title above it. Acceptable trade-off; the table
  // itself stays in C.0's existing API.
  const year = academicYearLabel(data.academicYear, template.dateFormat !== 'gregorian');
  const facts: KeyValueEntry[] = [
    { label: buildPrimary('issuedDate', langs), value: formatDate(data.issuedDate, template.dateFormat) },
    { label: buildPrimary('billingPeriod', langs), value: data.billingPeriod },
    { label: buildPrimary('academicYear', langs), value: year },
  ];
  const taxLine = [
    branding.panNumber && `${buildPrimary('panNumber', langs)} ${branding.panNumber}`,
    branding.vatNumber && `${buildPrimary('vatNumber', langs)} ${branding.vatNumber}`,
  ].filter(Boolean).join(' · ');
  const number = `${buildPrimary('invoiceNumber', langs)} ${data.invoiceNumber}`;
  const titles = langs.slice(0, 2).map((lang) => t('invoice', 'title', lang));

  // Sprint C.1.9 — when a letterhead is provided, the letterhead IS the
  // document's branding chrome (header + footer + watermark). The renderer
  // must NOT add its own BrandedHeader/BrandedFooter on top of it; doing so
  // produces the two-headers-overlapping bug surfaced by the 2026-05-27
  // dev-pabson-primary test (operator-uploaded letterhead carries its own
  // school name + tagline + address; the renderer painted the EdForge
  // school name + tagline + address from `branding.formalName` on top,
  // creating visual collision). When a letterhead is present:
  //   - skip <BrandedHeader> + <BrandedFooter>
  //   - bump margins so content clears the letterhead's typical header
  //     + footer bands (+40mm top safe area, +20mm bottom safe area on
  //     top of the operator's configured base margins). Operator-configured
  //     base margins are preserved as the floor — they cannot be made
  //     smaller by the letterhead path.
  //   - keep <Watermark> (DRAFT/CANCELLED is a *semantic* legal-status
  //     overlay, distinct from any decorative center artwork in the
  //     letterhead image)
  const totalDue = totalDueSummary(data);
  const totalDueLabels = totalDue
    ? buildTotalDueLabels(
        langs,
        totalDue.asOf ? formatDate(totalDue.asOf, template.dateFormat) : undefined,
      )
    : null;

  // With nothing paid or credited, "Paid 0.00", "Due" and "This invoice" all repeat
  // the grand total, and "Due" reads as a second answer beside "Total due".
  const restatesGrandTotal =
    !!totalDue &&
    !(data.amountPaid > 0) &&
    !(data.amountCredited && data.amountCredited > 0) &&
    data.amountDue === data.grandTotal;

  const owing = data.status === 'issued' || data.status === 'partially_paid' || data.status === 'overdue';
  const howToPay =
    owing && data.amountDue > 0
      ? langs.slice(0, 2).map((lang) => t('invoice', 'howToPay', lang, { number: data.invoiceNumber }))
      : [];

  const hasLetterhead = !!branding.letterheadBackgroundSrc;
  const margins = {
    top: template.margins.top + (hasLetterhead ? 40 : 0),
    right: template.margins.right,
    bottom: template.margins.bottom + (hasLetterhead ? 20 : 0) + (data.check ? CHECK_FOOTER_MARGIN_MM : 0),
    left: template.margins.left,
  };
  const words = rupeesInWords(totalDue?.totalDue ?? data.amountDue, data.currency);

  return (
    <Document title={`Invoice ${data.invoiceNumber}`} subject="Invoice">
      <Page
        size={template.pageSize}
        orientation={template.orientation}
        margins={margins}
        letterheadBackgroundSrc={branding.letterheadBackgroundSrc}
        typeface={branding.typeface}
      >
        {watermarkLabel && <Watermark text={watermarkLabel} />}
        <ContinuationLine
          school={schoolNameIn(branding, langs[0])}
          parts={[`${buildPrimary('invoiceNumber', langs)} ${data.invoiceNumber}`]}
          margins={margins}
          lang={langs[0]}
        />

        {!hasLetterhead && (
          <BrandedHeader
            branding={headerBranding}
            config={headerConfig}
            taxLine={taxLine}
            title={{ names: titles, number }}
          />
        )}

        {hasLetterhead && !!taxLine && <Text style={{ fontSize: DEFAULT_FONT_SIZE.sm, fontFamily: pickFontFamily(taxLine) }}>{taxLine}</Text>}
        {hasLetterhead && <Text style={{ fontWeight: 700, fontFamily: pickFontFamily(titles[0]) }}>{`${titles.join(' · ')} · ${number}`}</Text>}

        <PaperSubject
          label={buildPrimary('studentName', langs)}
          name={data.studentName}
          stacked={contentWidthPt(template.pageSize, template.orientation, margins) < 450}
          details={[
            [
              data.gradeLevel && t('invoice', 'gradeLine', langs[0], { grade: data.gradeLevel }),
              data.studentNumber && t('invoice', 'studentNumberLine', langs[0], { number: data.studentNumber }),
            ].filter(Boolean).join(' · '),
          ]}
        >
          <KeyValueTable entries={facts} columnRatios={[1, 1.8]} />
        </PaperSubject>

        <FigureBox
          {...invoiceFigure(data, totalDue, langs, (v) => (template.currencyDisplay === 'symbol' ? renderCurrency(v) : `${data.currency} ${renderMoney(v)}`), (v) => formatDate(v, template.dateFormat))}
          stacked={contentWidthPt(template.pageSize, template.orientation, margins) < 400}
        />

        {/* Line items — table headers use primary-language labels. Devanagari
            shaping kicks in automatically via pickFontFamily inside the table. */}
        <LineItemTable
          items={data.lineItems}
          columns={template.lineItemColumns}
          headers={{
            description: buildPrimary('description', langs),
            quantity: buildPrimary('quantity', langs),
            amount: buildPrimary('amount', langs),
            discount: buildPrimary('discount', langs),
            taxRate: buildPrimary('taxRate', langs),
            taxAmount: buildPrimary('taxAmount', langs),
            total: buildPrimary('total', langs),
          }}
          renderMoney={renderMoney}
          contentWidth={contentWidthPt(template.pageSize, template.orientation, margins)}
          contentHeight={contentHeightPt(template.pageSize, template.orientation, margins)}
          footer={
            <>
              <TotalsBlock
                entries={{
                  subtotal: data.subtotal,
                  taxTotal: data.taxTotal,
                  discountTotal: data.discountTotal,
                  grandTotal: data.grandTotal,
                  amountCredited: data.amountCredited,
                  amountPaid: data.amountPaid,
                  amountDue: data.amountDue,
                }}
                visibility={{
                  showSubtotal: template.totalsSection.showSubtotal && data.subtotal !== data.grandTotal,
                  showTaxTotal: template.totalsSection.showTaxTotal,
                  showDiscountTotal: template.totalsSection.showDiscountTotal,
                  showAmountPaid: template.totalsSection.showAmountPaid && !restatesGrandTotal,
                  showAmountDue: template.totalsSection.showAmountDue && !restatesGrandTotal,
                }}
                labels={{
                  subtotal: buildPrimary('subtotal', langs),
                  taxTotal: buildPrimary('totalTax', langs),
                  discountTotal: buildPrimary('totalDiscount', langs),
                  grandTotal: buildPrimary('grandTotal', langs),
                  amountCredited: buildPrimary('amountCredited', langs),
                  amountPaid: buildPrimary('amountPaid', langs),
                  amountDue: buildPrimary('amountDue', langs),
                }}
                renderCurrency={renderCurrency}
              />
              {totalDue && totalDueLabels && (
                <View style={styles.totalDueBlock} wrap={false}>
                  {!restatesGrandTotal && (
                    <View style={styles.totalDueRow}>
                      <StackedLabel lines={totalDueLabels.thisInvoice} />
                      <Text style={styles.totalDueLabel}>{renderCurrency(totalDue.thisInvoice)}</Text>
                    </View>
                  )}
                  <View style={styles.totalDueRow}>
                    <StackedLabel lines={totalDueLabels.balanceBroughtForward} />
                    <Text style={styles.totalDueLabel}>{renderCurrency(totalDue.balanceBroughtForward)}</Text>
                  </View>
                  <View style={[styles.totalDueRow, styles.totalDueRowTotal]}>
                    <StackedLabel lines={totalDueLabels.totalDue} strong />
                    <Text style={styles.totalDueStrong}>{renderCurrency(totalDue.totalDue)}</Text>
                  </View>
                </View>
              )}
              {/* In the table's footer, so a page break never parts the signature from the totals. */}
              <View wrap={false}>
                {totalDue && totalDueLabels && (
                  <View style={styles.totalDueNoteBlock} wrap={false}>
                    {totalDueLabels.note.map((line) => (
                      <Text
                        key={line}
                        hyphenationCallback={keepWordsWhole}
                        style={[styles.totalDueNote, { fontFamily: pickFontFamily(line) }]}
                      >
                        {line}
                      </Text>
                    ))}
                  </View>
                )}

                {data.notes && (
                  <View style={styles.notesBlock} wrap={false}>
                    <DualLabel
                      primary={buildPrimary('notes', langs)}
                      secondary={buildSecondary('notes', langs)}
                    />
                    <Text
                      style={[styles.notesText, { fontFamily: pickFontFamily(data.notes) }]}
                    >
                      {toPrintable(data.notes.length > 500 ? `${data.notes.slice(0, 500)}…` : data.notes)}
                    </Text>
                  </View>
                )}

                {/* Side by side, so telling the parent how to pay adds no height. */}
                <View style={styles.closingRow}>
                  <View style={styles.howToPay}>
                    {words && owing && data.amountDue > 0 && (
                      <Text style={styles.words}>{t('invoice', 'inWords', 'en', { words })}</Text>
                    )}
                    {howToPay.map((line) => (
                      <Text
                        key={line}
                        hyphenationCallback={keepWordsWhole}
                        style={[styles.howToPayText, { fontFamily: pickFontFamily(line) }]}
                      >
                        {line}
                      </Text>
                    ))}
                  </View>
                  {template.footer.showSignatureLine && (
                    <SignatureLine
                      caption={schoolNameIn(branding, langs[0])}
                      signatureSrc={principalSignatureOf(branding)}
                      align="right"
                    />
                  )}
                </View>
              </View>
            </>
          }
          footerHeight={
            TOTALS_FOOTER_HEIGHT_PT +
            (totalDueLabels ? totalDueFiguresHeightPt(totalDueLabels) : 0) +
            (template.footer.showSignatureLine ? 0 : howToPay.length * 16) +
            closingHeightPt(!!totalDue, data.notes, template.footer.showSignatureLine)
          }
        />

        {data.check && <CheckFooter check={data.check} number={data.invoiceNumber} langs={langs} />}

        {!hasLetterhead && (
          <BrandedFooter
            text={footerTextOf(branding, template)}
            showPageNumbers={template.footer.showPageNumbers}
            lang={langs[0]}
          />
        )}
      </Page>
    </Document>
  );
};
