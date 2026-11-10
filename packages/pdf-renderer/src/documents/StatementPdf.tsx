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
 * **Why this document composes less than `<InvoicePdf>`.** The shared
 * `LineItemTable` is description/quantity/amount/tax-shaped and `TotalsBlock`'s
 * entries are `subtotal/taxTotal/discountTotal/…`. A statement's columns are
 * date/charges/payments/running-balance and its totals are previous/charges/
 * payments/due. Mapping one onto the other would mean field names that lie, so
 * the table and totals are local to this file — one caller each, no premature
 * abstraction. The header, footer, metadata table and signature line are the
 * shared primitives, exactly as the invoice uses them.
 */

import * as React from 'react';
import { View, Text, StyleSheet } from '@react-pdf/renderer';
import { Document } from '../primitives/Document';
import { Page } from '../primitives/Page';
import { BrandedHeader } from '../primitives/BrandedHeader';
import { BrandedFooter } from '../primitives/BrandedFooter';
import { KeyValueTable, type KeyValueEntry } from '../components/KeyValueTable';
import { SignatureLine } from '../components/SignatureLine';
import { t, type Lang } from '../core/i18n';
import { formatDate, formatCurrency } from '../core/format';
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
  date: string;
  description: string;
  debit: number;
  credit: number;
  /** Running balance after this entry, recomputed server-side from the previous balance. */
  balance: number;
}

export interface StatementDocumentData {
  accountId: string;
  studentName: string;
  gradeLevel?: string;
  periodFrom: string;
  periodTo: string;
  generatedAt: string;
  previousBalance: number;
  lines: StatementLineItem[];
  periodCharges: number;
  periodPayments: number;
  closingBalance: number;
  /** Unsettled portion of the pre-EdForge carry-forward, when the account has one. */
  openingBalanceRemaining?: number;
  /** Period activity exceeded the server's page ceiling; `lines` is incomplete. */
  truncated: boolean;
  currency: string;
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
  table: {
    flexDirection: 'column',
    marginBottom: DEFAULT_SPACING.md,
  },
  headerRow: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    borderBottomColor: DEFAULT_COLORS.text,
    paddingBottom: 3,
  },
  row: {
    flexDirection: 'row',
    borderBottomWidth: 0.5,
    borderBottomColor: DEFAULT_COLORS.border,
    paddingVertical: 3,
  },
  cell: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    color: DEFAULT_COLORS.text,
  },
  cellHeader: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    fontWeight: 700,
    color: DEFAULT_COLORS.text,
  },
  colDate: { width: '18%' },
  colDescription: { flexGrow: 1 },
  colAmount: { width: '18%', textAlign: 'right' },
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
  totalsLabel: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    color: DEFAULT_COLORS.text,
  },
  totalsValue: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    color: DEFAULT_COLORS.text,
  },
  totalsLabelDue: {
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

function primary(key: string, langs: readonly Lang[]): string {
  return t('statement', key, langs[0]);
}

function secondary(key: string, langs: readonly Lang[]): string | undefined {
  return langs.length >= 2 ? t('statement', key, langs[1]) : undefined;
}

export const StatementPdf: React.FC<
  DocumentComponentProps<StatementDocumentData, StatementTemplateConfig>
> = ({ data, template, branding, settings }) => {
  const langs = template.labelLanguages;
  const isDualLang = langs.length >= 2;

  const renderCurrency = (v: number): string =>
    formatCurrency(v, data.currency, {
      locale: settings.defaultLocale,
      showSymbol: template.currencyDisplay === 'symbol',
    });

  const headerConfig = {
    showLogo: template.header.showLogo,
    showSchoolName: template.header.showSchoolName,
    showSchoolAddress: template.header.showSchoolAddress,
    showContact: template.header.showContact,
    tagline: template.header.tagline,
    primaryColor: template.brandingOverrides?.primaryColor,
  };
  const headerBranding = {
    logoSrc: template.brandingOverrides?.logoSrc ?? branding.logoSrc,
    schoolName: branding.schoolName,
    addressLines: template.brandingOverrides?.addressLines ?? branding.addressLines,
    phone: branding.phone,
    email: branding.email,
  };

  const fmt = (d: string) => formatDate(d, template.dateFormat);

  const metadataEntries: KeyValueEntry[] = [
    { label: primary('accountNumber', langs), value: data.accountId },
    { label: primary('studentName', langs), value: data.studentName },
    { label: primary('gradeLevel', langs), value: data.gradeLevel },
    {
      label: primary('period', langs),
      value: `${fmt(data.periodFrom)} — ${fmt(data.periodTo)}`,
    },
    { label: primary('statementDate', langs), value: fmt(data.generatedAt.slice(0, 10)) },
  ];

  // Same letterhead rule as the invoice: an operator letterhead already carries
  // the school's header/footer chrome, so the renderer must not paint its own
  // on top of it.
  const hasLetterhead = !!branding.letterheadBackgroundSrc;
  const margins = hasLetterhead
    ? {
        top: template.margins.top + 40,
        right: template.margins.right,
        bottom: template.margins.bottom + 20,
        left: template.margins.left,
      }
    : template.margins;

  return (
    <Document title={`Statement ${data.accountId}`} subject="Statement of Account">
      <Page
        size={template.pageSize}
        orientation={template.orientation}
        margins={margins}
        letterheadBackgroundSrc={branding.letterheadBackgroundSrc}
      >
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
          style={[styles.activityTitle, { fontFamily: pickFontFamily(primary('activity', langs)) }]}
        >
          {primary('activity', langs)}
        </Text>

        {data.lines.length === 0 ? (
          <Text
            style={[
              styles.emptyNotice,
              { fontFamily: pickFontFamily(primary('noActivity', langs)) },
            ]}
          >
            {primary('noActivity', langs)}
          </Text>
        ) : (
          <View style={styles.table}>
            <View style={styles.headerRow}>
              <Text style={[styles.cellHeader, styles.colDate]}>{primary('date', langs)}</Text>
              <Text style={[styles.cellHeader, styles.colDescription]}>
                {primary('description', langs)}
              </Text>
              {template.columns.charges && (
                <Text style={[styles.cellHeader, styles.colAmount]}>
                  {primary('charges', langs)}
                </Text>
              )}
              {template.columns.payments && (
                <Text style={[styles.cellHeader, styles.colAmount]}>
                  {primary('payments', langs)}
                </Text>
              )}
              {template.columns.balance && (
                <Text style={[styles.cellHeader, styles.colAmount]}>
                  {primary('balance', langs)}
                </Text>
              )}
            </View>

            {data.lines.map((line, i) => (
              <View key={`${line.date}-${i}`} style={styles.row}>
                <Text style={[styles.cell, styles.colDate]}>{fmt(line.date)}</Text>
                <Text
                  style={[
                    styles.cell,
                    styles.colDescription,
                    { fontFamily: pickFontFamily(line.description) },
                  ]}
                >
                  {line.description}
                </Text>
                {template.columns.charges && (
                  <Text style={[styles.cell, styles.colAmount]}>
                    {line.debit ? renderCurrency(line.debit) : ''}
                  </Text>
                )}
                {template.columns.payments && (
                  <Text style={[styles.cell, styles.colAmount]}>
                    {line.credit ? renderCurrency(line.credit) : ''}
                  </Text>
                )}
                {template.columns.balance && (
                  <Text style={[styles.cell, styles.colAmount]}>
                    {renderCurrency(line.balance)}
                  </Text>
                )}
              </View>
            ))}
          </View>
        )}

        <View style={styles.totals}>
          {template.totalsSection.showPreviousBalance && (
            <View style={styles.totalsRow}>
              <Text
                style={[
                  styles.totalsLabel,
                  { fontFamily: pickFontFamily(primary('previousBalance', langs)) },
                ]}
              >
                {primary('previousBalance', langs)}
              </Text>
              <Text style={styles.totalsValue}>{renderCurrency(data.previousBalance)}</Text>
            </View>
          )}
          {template.totalsSection.showPeriodCharges && (
            <View style={styles.totalsRow}>
              <Text
                style={[
                  styles.totalsLabel,
                  { fontFamily: pickFontFamily(primary('periodCharges', langs)) },
                ]}
              >
                {primary('periodCharges', langs)}
              </Text>
              <Text style={styles.totalsValue}>{renderCurrency(data.periodCharges)}</Text>
            </View>
          )}
          {template.totalsSection.showPeriodPayments && (
            <View style={styles.totalsRow}>
              <Text
                style={[
                  styles.totalsLabel,
                  { fontFamily: pickFontFamily(primary('periodPayments', langs)) },
                ]}
              >
                {primary('periodPayments', langs)}
              </Text>
              <Text style={styles.totalsValue}>{renderCurrency(data.periodPayments)}</Text>
            </View>
          )}
          <View style={styles.totalsRowDue}>
            <Text
              style={[
                styles.totalsLabelDue,
                { fontFamily: pickFontFamily(primary('totalDue', langs)) },
              ]}
            >
              {primary('totalDue', langs)}
            </Text>
            <Text style={styles.totalsValueDue}>{renderCurrency(data.closingBalance)}</Text>
          </View>
          {data.openingBalanceRemaining != null && data.openingBalanceRemaining > 0 && (
            <View style={styles.totalsRow}>
              <Text
                style={[
                  styles.totalsLabel,
                  { fontFamily: pickFontFamily(primary('openingBalanceRemaining', langs)) },
                ]}
              >
                {primary('openingBalanceRemaining', langs)}
              </Text>
              <Text style={styles.totalsValue}>
                {renderCurrency(data.openingBalanceRemaining)}
              </Text>
            </View>
          )}
        </View>

        {data.truncated && (
          <View style={styles.notice}>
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
          <View style={styles.notice}>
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
            caption={branding.formalName ?? branding.schoolName ?? ''}
            signatureSrc={branding.principalSignatureSrc}
            align="right"
          />
        )}

        {!hasLetterhead && (
          <BrandedFooter
            text={template.footer.text}
            showPageNumbers={template.footer.showPageNumbers}
            lang={langs[0]}
          />
        )}
      </Page>
    </Document>
  );
};
