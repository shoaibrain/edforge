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
import { CHECK_FOOTER_MARGIN_MM, CheckFooter, FigureBox, PaperSubject, type PaperCheck } from '../components/PaperParts';
import { rupeesInWords } from '../core/words';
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
  check?: PaperCheck;
}

const styles = StyleSheet.create({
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
  const langs = resolveLabelLanguages(template.labelLanguages);
  const [lang, secondLang] = langs;
  const label = (key: string) => t('creditNote', key, lang);
  const font = (text: string) => ({ fontFamily: pickFontFamily(text) });
  const titles = secondLang ? [label('title'), t('creditNote', 'title', secondLang)] : [label('title')];
  const money = (v: number) =>
    formatCurrency(v, data.currency, { locale: settings.defaultLocale, showSymbol: template.currencyDisplay === 'symbol' });
  const day = (iso: string) => formatDate(iso, template.dateFormat, langs[0]);
  const { pageSize, orientation } = template;
  const margins = {
    ...template.margins,
    bottom: template.margins.bottom + (data.check ? CHECK_FOOTER_MARGIN_MM : 0),
  };
  const bikramSambat = template.dateFormat !== 'gregorian';

  return (
    <Document title={`${label('title')} ${data.reference}`} subject={label('title')}>
      <Page size={pageSize} orientation={orientation} margins={margins} typeface={branding.typeface}>
        {data.cancelled && <Watermark text={label('watermarkCancelled')} />}
        <ContinuationLine school={schoolNameIn(branding, lang)} parts={[`${label('title')} ${data.reference}`]} margins={margins} lang={lang} />
        <BrandedHeader {...letterheadOf(branding, template)} title={{ names: titles, number: data.reference }} />
        <PaperSubject
          label={label('studentName')}
          name={data.studentName}
          details={[
            [
              data.gradeLevel && `${label('gradeLevel')} ${data.gradeLevel}`,
              data.studentNumber && `${label('studentNumber')} ${data.studentNumber}`,
            ].filter(Boolean).join(' · '),
          ]}
          stacked={contentWidthPt(pageSize, orientation, margins) < 450}
        >
          <KeyValueTable
            columnRatios={[1, 1.6]}
            entries={[
              { label: label('date'), value: day(data.date) },
              { label: label('reason'), value: label(data.reason) },
              { label: label('academicYear'), value: academicYearLabel(data.academicYear, bikramSambat) },
            ]}
          />
        </PaperSubject>
        <FigureBox
          label={[`${label('creditAmount')} (${data.currency})`]}
          figure={money(data.amount)}
          words={rupeesInWords(data.amount, data.currency)}
          stacked={contentWidthPt(pageSize, orientation, margins) < 400}
        />
        {data.description ? (
          <View style={{ marginTop: DEFAULT_SPACING.sm }}>
            <Text style={[styles.section, font(label('details'))]}>{label('details')}</Text>
            <Text style={[styles.text, font(data.description)]}>{toPrintable(data.description.slice(0, 500))}</Text>
          </View>
        ) : null}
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
        {data.check && <CheckFooter check={data.check} number={data.reference} langs={langs} />}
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
