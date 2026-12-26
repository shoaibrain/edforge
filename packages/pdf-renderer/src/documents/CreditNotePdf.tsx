/**
 * `<CreditNotePdf>`: what was taken off a family's account, why, from which
 * bills, and who approved it.
 */

import * as React from 'react';
import { View, Text, StyleSheet, renderToBuffer } from '@react-pdf/renderer';
import { Document } from '../primitives/Document';
import { Page } from '../primitives/Page';
import { BrandedHeader } from '../primitives/BrandedHeader';
import { BrandedFooter } from '../primitives/BrandedFooter';
import { ContinuationLine } from '../primitives/ContinuationLine';
import { Watermark } from '../primitives/Watermark';
import { KeyValueTable } from '../components/KeyValueTable';
import { LedgerTable } from '../components/LedgerTable';
import { SignatureLine } from '../components/SignatureLine';
import { footerTextOf, letterheadOf, principalSignatureOf, schoolNameIn } from '../core/school-paper';
import { resolveLabelLanguages, t } from '../core/i18n';
import { academicYearLabel, formatCurrency, formatDate } from '../core/format';
import { contentHeightPt, contentWidthPt } from '../core/measure';
import { pickFontFamily } from '../core/fonts';
import { toPrintable } from '../core/text';
import { DEFAULT_COLORS, DEFAULT_FONT_SIZE, DEFAULT_SPACING } from '../core/theme';
import type { DocumentComponentProps, PdfTemplateConfig } from '../descriptors/types';

export interface CreditNoteDocumentData {
  reference: string;
  /** YYYY-MM-DD */
  date: string;
  studentName: string;
  studentNumber?: string;
  gradeLevel?: string;
  academicYear?: string;
  reason: 'scholarship' | 'grant' | 'refund' | 'adjustment' | 'fee_waiver' | 'sibling_discount' | 'charged_in_error';
  description?: string;
  amount: number;
  remainingAmount: number;
  applications: Array<{ invoiceNumber: string; date: string; amount: number }>;
  approvedBy?: string;
  currency: string;
  cancelled?: boolean;
}

const styles = StyleSheet.create({
  titleSecondary: { fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.textMuted, marginBottom: DEFAULT_SPACING.sm },
  title: { fontSize: DEFAULT_FONT_SIZE.lg, fontWeight: 'bold', color: DEFAULT_COLORS.text, marginTop: DEFAULT_SPACING.md, marginBottom: 2 },
  columns: { flexDirection: 'row', justifyContent: 'space-between' },
  column: { width: '48%' },
  amountRow: { flexDirection: 'row', justifyContent: 'space-between', borderTopWidth: 1, borderBottomWidth: 1, borderColor: DEFAULT_COLORS.borderStrong, paddingVertical: 6, marginVertical: DEFAULT_SPACING.md },
  amount: { fontSize: DEFAULT_FONT_SIZE.lg, fontWeight: 'bold', color: DEFAULT_COLORS.text },
  section: { fontSize: DEFAULT_FONT_SIZE.sm, fontWeight: 'bold', color: DEFAULT_COLORS.text, marginBottom: 4 },
  text: { fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.text },
  row: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 4 },
  signatures: { flexDirection: 'row', justifyContent: 'space-between', marginTop: DEFAULT_SPACING.lg },
  signature: { width: '40%' },
});

export const CreditNotePdf: React.FC<DocumentComponentProps<CreditNoteDocumentData, PdfTemplateConfig>> = ({
  data,
  template,
  branding,
  settings,
}) => {
  const [lang, secondLang] = resolveLabelLanguages(template.labelLanguages);
  const label = (key: string) => t('creditNote', key, lang);
  const font = (text: string) => ({ fontFamily: pickFontFamily(text) });
  const secondTitle = secondLang && t('creditNote', 'title', secondLang);
  const money = (v: number) =>
    formatCurrency(v, data.currency, { locale: settings.defaultLocale, showSymbol: template.currencyDisplay === 'symbol' });
  const day = (iso: string) => formatDate(iso, template.dateFormat);
  const { margins, pageSize, orientation } = template;
  const bikramSambat = template.dateFormat !== 'gregorian';

  return (
    <Document title={`${label('title')} ${data.reference}`} subject={label('title')}>
      <Page size={pageSize} orientation={orientation} margins={margins} typeface={branding.typeface}>
        {data.cancelled && <Watermark text={label('watermarkCancelled')} />}
        <ContinuationLine school={schoolNameIn(branding, lang)} parts={[`${label('title')} ${data.reference}`]} margins={margins} lang={lang} />
        <BrandedHeader {...letterheadOf(branding, template)} />
        <Text style={[styles.title, font(label('title'))]}>{label('title')}</Text>
        {secondTitle && <Text style={[styles.titleSecondary, font(secondTitle)]}>{secondTitle}</Text>}
        <View style={styles.columns}>
          <View style={styles.column}>
            <KeyValueTable
              columnRatios={[1, 1.6]}
              entries={[
                { label: label('reference'), value: data.reference },
                { label: label('date'), value: day(data.date) },
                { label: label('reason'), value: label(data.reason) },
              ]}
            />
          </View>
          <View style={styles.column}>
            <KeyValueTable
              columnRatios={[1, 1.4]}
              entries={[
                { label: label('studentName'), value: data.studentName },
                { label: label('studentNumber'), value: data.studentNumber },
                { label: label('gradeLevel'), value: data.gradeLevel },
                { label: label('academicYear'), value: academicYearLabel(data.academicYear, bikramSambat) },
              ]}
            />
          </View>
        </View>
        {data.description ? (
          <View style={{ marginTop: DEFAULT_SPACING.sm }}>
            <Text style={[styles.section, font(label('details'))]}>{label('details')}</Text>
            <Text style={[styles.text, font(data.description)]}>{toPrintable(data.description.slice(0, 500))}</Text>
          </View>
        ) : null}
        <View style={styles.amountRow} wrap={false}>
          <Text style={[styles.amount, font(label('creditAmount'))]}>{`${label('creditAmount')} (${data.currency})`}</Text>
          <Text style={styles.amount}>{money(data.amount)}</Text>
        </View>
        <Text style={[styles.section, font(label('appliedTitle'))]}>{label('appliedTitle')}</Text>
        {data.applications.length === 0 ? (
          <Text style={[styles.text, font(label('notApplied'))]}>{label('notApplied')}</Text>
        ) : (
          <LedgerTable
            contentWidth={contentWidthPt(pageSize, orientation, margins)}
            contentHeight={contentHeightPt(pageSize, orientation, margins)}
            columns={[
              { key: 'invoice', header: label('invoiceNumber'), kind: 'text' },
              { key: 'date', header: label('appliedOn'), kind: 'date' },
              { key: 'amount', header: label('amount'), kind: 'money' },
            ]}
            rows={data.applications.map((a) => ({
              invoice: { primary: a.invoiceNumber },
              date: { primary: day(a.date) },
              amount: { primary: money(a.amount) },
            }))}
          />
        )}
        <View wrap={false}>
          <View style={styles.row}>
            <Text style={[styles.section, font(label('remaining'))]}>{label('remaining')}</Text>
            <Text style={styles.section}>{money(data.remainingAmount)}</Text>
          </View>
          <View style={styles.signatures}>
            <View style={styles.signature}>
              <SignatureLine width="100%" caption={label('received')} />
            </View>
            <View style={styles.signature}>
              <SignatureLine
                width="100%"
                caption={data.approvedBy ? `${label('approvedBy')}: ${data.approvedBy}` : label('approvedBy')}
                signatureSrc={principalSignatureOf(branding)}
              />
            </View>
          </View>
        </View>
        <BrandedFooter text={footerTextOf(branding, template)} showPageNumbers={template.footer.showPageNumbers} lang={lang} />
      </Page>
    </Document>
  );
};

export function renderCreditNotePdf(
  props: DocumentComponentProps<CreditNoteDocumentData, PdfTemplateConfig>,
): Promise<Buffer> {
  return renderToBuffer(<CreditNotePdf {...props} />);
}
