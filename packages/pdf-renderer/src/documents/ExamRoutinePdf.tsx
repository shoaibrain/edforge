/**
 * `<ExamRoutinePdf>` — an exam routine (#2387) on the school's letterhead:
 * one row per sitting (date and time), one column per grade, the subject in
 * each cell. Dates print as the template says (B.S., A.D. or both).
 */

import * as React from 'react';
import { View, Text, StyleSheet, renderToBuffer } from '@react-pdf/renderer';
import { Document } from '../primitives/Document';
import { Page } from '../primitives/Page';
import { BrandedHeader } from '../primitives/BrandedHeader';
import { BrandedFooter } from '../primitives/BrandedFooter';
import { footerTextOf, letterheadOf } from '../core/school-paper';
import { resolveLabelLanguages, t, type Lang } from '../core/i18n';
import { formatDate } from '../core/format';
import { pickFontFamily } from '../core/fonts';
import { toPrintable } from '../core/text';
import { DEFAULT_COLORS } from '../core/theme';
import type { DocumentComponentProps, PdfTemplateConfig } from '../descriptors/types';

export interface ExamRoutineRow {
  /** YYYY-MM-DD; absent while the papers have no date. */
  date?: string;
  /** HH:mm. */
  startTime?: string;
  endTime?: string;
  /** One entry per grade, in the order of `grades`; empty when the grade sits nothing. */
  subjects: string[];
}

export interface ExamRoutineDocumentData {
  examName: string;
  /** The school's own grade codes, one column each. */
  grades: string[];
  rows: ExamRoutineRow[];
}

const styles = StyleSheet.create({
  title: { fontSize: 12, fontWeight: 'bold', color: DEFAULT_COLORS.text, marginTop: 10 },
  exam: { fontSize: 9, color: DEFAULT_COLORS.textMuted, marginTop: 2, marginBottom: 8 },
  tr: { flexDirection: 'row', borderBottomWidth: 0.5, borderColor: DEFAULT_COLORS.border, paddingVertical: 3 },
  head: { borderBottomWidth: 1, borderColor: DEFAULT_COLORS.borderStrong },
  th: { fontSize: 8, fontWeight: 'bold', color: DEFAULT_COLORS.text },
  td: { fontSize: 8, color: DEFAULT_COLORS.text },
  colDate: { width: 92, paddingRight: 4 },
  colTime: { width: 62, paddingRight: 4 },
  colGrade: { flex: 1, paddingRight: 3 },
});

const label = (key: string, lang: Lang, vars?: Record<string, string>) => t('examRoutine', key, lang, vars);
const font = (text: string) => ({ fontFamily: pickFontFamily(text) });

type Props = DocumentComponentProps<ExamRoutineDocumentData, PdfTemplateConfig>;

export const ExamRoutinePdf: React.FC<Props> = ({ data, template, branding }) => {
  const lang = resolveLabelLanguages(template.labelLanguages)[0];
  const heading = (lang === 'ne' ? template.titleNe : template.title) ?? label('title', lang);
  const title = `${heading} – ${data.examName}`;
  return (
    <Document title={title} subject={title}>
      <Page size={template.pageSize} orientation="landscape" margins={template.margins} typeface={branding.typeface}>
        <BrandedHeader {...letterheadOf(branding, template)} />
        <Text style={[styles.title, font(heading)]}>{toPrintable(heading)}</Text>
        <Text style={[styles.exam, font(data.examName)]}>{toPrintable(data.examName)}</Text>
        <View style={[styles.tr, styles.head]} fixed>
          <Text style={[styles.th, styles.colDate, font(label('date', lang))]}>{label('date', lang)}</Text>
          <Text style={[styles.th, styles.colTime, font(label('time', lang))]}>{label('time', lang)}</Text>
          {data.grades.map((grade) => {
            // A school's own codes (PG, KG-1) already name the grade; a bare number does not.
            const text = /^\d+$/.test(grade) ? label('grade', lang, { grade }) : grade;
            return <Text key={grade} style={[styles.th, styles.colGrade, font(text)]}>{toPrintable(text)}</Text>;
          })}
        </View>
        {data.rows.map((row, i) => {
          const date = row.date ? formatDate(row.date, template.dateFormat, lang) : label('toBeAnnounced', lang);
          return (
            <View key={i} style={styles.tr} wrap={false}>
              <Text style={[styles.td, styles.colDate, font(date)]}>{data.rows[i - 1] && data.rows[i - 1].date === row.date ? '' : date}</Text>
              <Text style={[styles.td, styles.colTime]}>{[row.startTime, row.endTime].filter(Boolean).join('–')}</Text>
              {row.subjects.map((subject, g) => (
                <Text key={g} style={[styles.td, styles.colGrade, font(subject)]}>{toPrintable(subject)}</Text>
              ))}
            </View>
          );
        })}
        <BrandedFooter text={footerTextOf(branding, template)} showPageNumbers={template.footer.showPageNumbers} lang={lang} />
      </Page>
    </Document>
  );
};

/** Renders the routine to a PDF buffer, so services need no React or @react-pdf import of their own. */
export function renderExamRoutinePdf(props: Props): Promise<Buffer> {
  return renderToBuffer(<ExamRoutinePdf {...props} />);
}
