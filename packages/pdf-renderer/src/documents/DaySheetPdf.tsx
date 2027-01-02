/**
 * `<DaySheetPdf>`: the money taken on one day, for the drawer count at
 * closing. One person counts and writes the figure; another checks it.
 */

import * as React from 'react';
import { View, Text, StyleSheet, renderToBuffer } from '@react-pdf/renderer';
import { Document } from '../primitives/Document';
import { Page } from '../primitives/Page';
import { BrandedHeader } from '../primitives/BrandedHeader';
import { BrandedFooter } from '../primitives/BrandedFooter';
import { ContinuationLine } from '../primitives/ContinuationLine';
import { LedgerTable } from '../components/LedgerTable';
import { SignatureLine } from '../components/SignatureLine';
import { footerTextOf, letterheadOf, schoolNameIn } from '../core/school-paper';
import { resolveLabelLanguages, t } from '../core/i18n';
import { formatCurrency, formatDate } from '../core/format';
import { contentHeightPt, contentWidthPt } from '../core/measure';
import { pickFontFamily } from '../core/fonts';
import { DEFAULT_COLORS, DEFAULT_FONT_SIZE, DEFAULT_SPACING } from '../core/theme';
import type { DocumentComponentProps, PdfTemplateConfig } from '../descriptors/types';

export interface DaySheetPayment {
  receiptNumber: string;
  /** Already in the school's time zone, e.g. "10:42". */
  time?: string;
  studentName: string;
  method: string;
  isCash: boolean;
  takenBy?: string;
  amount: number;
  voided?: boolean;
  /** Already taken off `amount`; printed under it so the reader sees why. */
  refunded?: number;
}

export interface DaySheetDocumentData {
  /** YYYY-MM-DD, the school's day. */
  date: string;
  payments: DaySheetPayment[];
  currency: string;
}

const styles = StyleSheet.create({
  titleSecondary: { fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.textMuted },
  title: { fontSize: DEFAULT_FONT_SIZE.lg, fontWeight: 'bold', color: DEFAULT_COLORS.text, marginTop: DEFAULT_SPACING.md },
  meta: { fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.textMuted, marginTop: 2, marginBottom: DEFAULT_SPACING.sm },
  summary: { width: '60%', alignSelf: 'flex-end' },
  section: { fontSize: DEFAULT_FONT_SIZE.sm, fontWeight: 'bold', color: DEFAULT_COLORS.text, marginBottom: 2 },
  line: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 2 },
  total: { borderTopWidth: 1, borderColor: DEFAULT_COLORS.borderStrong },
  text: { fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.text },
  blank: { width: 110, borderBottomWidth: 0.75, borderColor: DEFAULT_COLORS.text, height: 14 },
  signatures: { flexDirection: 'row', justifyContent: 'space-between', marginTop: DEFAULT_SPACING.lg },
  signature: { width: '40%' },
});

const paisa = (n: number) => Math.round(n * 100);

export const DaySheetPdf: React.FC<DocumentComponentProps<DaySheetDocumentData, PdfTemplateConfig>> = ({
  data,
  template,
  branding,
  settings,
}) => {
  const [lang, secondLang] = resolveLabelLanguages(template.labelLanguages);
  const label = (key: string) => t('daySheet', key, lang);
  const font = (text: string) => ({ fontFamily: pickFontFamily(text) });
  const secondTitle = secondLang && t('daySheet', 'title', secondLang);
  const money = (v: number) =>
    formatCurrency(v, data.currency, { locale: settings.defaultLocale, showSymbol: template.currencyDisplay === 'symbol' });
  const { margins, pageSize, orientation } = template;
  const date = formatDate(data.date, template.dateFormat, resolveLabelLanguages(template.labelLanguages)[0]);

  const counted = data.payments.filter((p) => !p.voided);
  const byMethod = new Map<string, number>();
  for (const p of counted) byMethod.set(p.method, (byMethod.get(p.method) ?? 0) + paisa(p.amount));
  const total = counted.reduce((sum, p) => sum + paisa(p.amount), 0) / 100;
  const cash = counted.filter((p) => p.isCash).reduce((sum, p) => sum + paisa(p.amount), 0) / 100;

  const line = (text: string, value: React.ReactNode, strong = false) => (
    <View style={strong ? [styles.line, styles.total] : styles.line}>
      <Text style={[strong ? styles.section : styles.text, font(text)]}>{text}</Text>
      {typeof value === 'string' ? <Text style={strong ? styles.section : styles.text}>{value}</Text> : value}
    </View>
  );

  return (
    <Document title={`${label('title')} ${data.date}`} subject={label('title')}>
      <Page size={pageSize} orientation={orientation} margins={margins} typeface={branding.typeface}>
        <ContinuationLine school={schoolNameIn(branding, lang)} parts={[`${label('title')} ${date}`]} margins={margins} lang={lang} />
        <BrandedHeader {...letterheadOf(branding, template)} />
        <Text style={[styles.title, font(label('title'))]}>{label('title')}</Text>
        {secondTitle && <Text style={[styles.titleSecondary, font(secondTitle)]}>{secondTitle}</Text>}
        <Text style={[styles.meta, font(date)]}>{`${date} · ${label('payments')}: ${counted.length}`}</Text>
        {data.payments.length === 0 ? (
          <Text style={[styles.text, font(label('none'))]}>{label('none')}</Text>
        ) : (
          <LedgerTable
            contentWidth={contentWidthPt(pageSize, orientation, margins)}
            contentHeight={contentHeightPt(pageSize, orientation, margins)}
            columns={[
              { key: 'time', header: label('time'), kind: 'date', optional: true },
              { key: 'receipt', header: label('receipt'), kind: 'text' },
              { key: 'student', header: label('student'), kind: 'text' },
              { key: 'method', header: `${label('method')} · ${label('takenBy')}`, kind: 'text' },
              { key: 'amount', header: `${label('amount')} (${data.currency})`, kind: 'money' },
            ]}
            rows={data.payments.map((p) => ({
              time: p.time ? { primary: p.time } : undefined,
              receipt: { primary: p.receiptNumber, secondary: p.voided ? label('voided') : undefined },
              student: { primary: p.studentName },
              method: { primary: p.method, secondary: p.takenBy },
              amount: { primary: money(p.amount), secondary: p.voided ? label('notCounted') : p.refunded ? t('daySheet', 'refunded', lang, { amount: money(p.refunded) }) : undefined },
            }))}
          />
        )}
        <View wrap={false}>
          <View style={styles.summary}>
            <Text style={[styles.section, font(label('byMethod'))]}>{label('byMethod')}</Text>
            {[...byMethod].map(([method, sum]) => (
              <React.Fragment key={method}>{line(method, money(sum / 100))}</React.Fragment>
            ))}
            {line(`${label('total')} (${data.currency})`, money(total), true)}
            <View style={{ marginTop: DEFAULT_SPACING.md }}>
              {line(label('cashExpected'), money(cash), true)}
              {line(label('cashCounted'), <View style={styles.blank} />)}
              {line(label('difference'), <View style={styles.blank} />)}
            </View>
          </View>
          <View style={styles.signatures}>
            <View style={styles.signature}>
              <SignatureLine width="100%" caption={label('countedBy')} />
            </View>
            <View style={styles.signature}>
              <SignatureLine width="100%" caption={label('checkedBy')} />
            </View>
          </View>
        </View>
        <BrandedFooter text={footerTextOf(branding, template)} showPageNumbers={template.footer.showPageNumbers} lang={lang} />
      </Page>
    </Document>
  );
};

export function renderDaySheetPdf(
  props: DocumentComponentProps<DaySheetDocumentData, PdfTemplateConfig>,
): Promise<Buffer> {
  return renderToBuffer(<DaySheetPdf {...props} />);
}
