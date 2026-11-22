/**
 * `<ClassListPdf>` — a classroom's class list (Academics Core ACAD-3.B05,
 * edforge#1246.5), on the same letterhead chrome as `<InvoicePdf>` and
 * `<ReceiptPdf>`: BrandedHeader, title block, numbered table, BrandedFooter.
 *
 * Columns are the number and name, plus the student ID and grade when the
 * template asks. With a Bikram Sambat date format the printed date is the
 * B.S. date, and in dual mode the A.D. date sits beneath it. Rows break
 * across pages; the column headings repeat on every page.
 */

import * as React from 'react';
import { View, Text, StyleSheet, renderToBuffer } from '@react-pdf/renderer';
import { Document } from '../primitives/Document';
import { Page } from '../primitives/Page';
import { BrandedHeader } from '../primitives/BrandedHeader';
import { BrandedFooter } from '../primitives/BrandedFooter';
import { resolveLabelLanguages, t, type Lang } from '../core/i18n';
import { formatDate } from '../core/format';
import { pickFontFamily } from '../core/fonts';
import { toPrintable } from '../core/text';
import { DEFAULT_COLORS, DEFAULT_FONT_SIZE, DEFAULT_SPACING } from '../core/theme';
import type { DocumentComponentProps, PdfTemplateConfig } from '../descriptors/types';

export interface ClassListTemplateConfig extends PdfTemplateConfig {
  columns: { studentId: boolean; grade: boolean };
}

export interface ClassListRow {
  name: string;
  studentNumber?: string;
  grade?: string;
}

export interface ClassListDocumentData {
  /** The classroom, e.g. "Grade 6 English A". */
  classroomName: string;
  courseName?: string;
  academicYear?: string;
  teacherName?: string;
  /** YYYY-MM-DD, the day it was printed in the school's timezone. */
  printedOn: string;
  rows: ClassListRow[];
}

const styles = StyleSheet.create({
  titleBlock: { marginTop: DEFAULT_SPACING.md, marginBottom: DEFAULT_SPACING.sm },
  title: { fontSize: DEFAULT_FONT_SIZE.lg, fontWeight: 'bold', color: DEFAULT_COLORS.text },
  meta: { fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.textMuted, marginTop: 2 },
  printed: { marginTop: 4 },
  printedSecondary: { fontSize: DEFAULT_FONT_SIZE.sm * 0.9, color: DEFAULT_COLORS.textMuted },
  table: { marginTop: DEFAULT_SPACING.sm },
  headRow: { flexDirection: 'row', borderBottomWidth: 1, borderColor: DEFAULT_COLORS.borderStrong, backgroundColor: DEFAULT_COLORS.surfaceMuted, paddingVertical: 3 },
  row: { flexDirection: 'row', borderBottomWidth: 0.5, borderColor: DEFAULT_COLORS.border, paddingVertical: 3 },
  head: { fontSize: DEFAULT_FONT_SIZE.sm, fontWeight: 'bold', color: DEFAULT_COLORS.text },
  cell: { fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.text },
  no: { width: 32 },
  name: { flex: 1, paddingRight: 6 },
  studentId: { width: 110 },
  grade: { width: 60 },
  empty: { marginTop: DEFAULT_SPACING.md, fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.textMuted },
});

const label = (key: string, lang: Lang) => t('classList', key, lang);

export const ClassListPdf: React.FC<DocumentComponentProps<ClassListDocumentData, ClassListTemplateConfig>> = ({
  data,
  template,
  branding,
}) => {
  const lang = resolveLabelLanguages(template.labelLanguages)[0];
  const font = (text: string) => ({ fontFamily: pickFontFamily(text) });
  const printedPrimary = formatDate(data.printedOn, template.dateFormat === 'gregorian' ? 'gregorian' : 'bikram_sambat');
  const printedSecondary = template.dateFormat === 'dual' ? formatDate(data.printedOn, 'gregorian') : undefined;
  const metaLines = [
    data.courseName,
    data.academicYear && `${label('academicYear', lang)}: ${data.academicYear}`,
    data.teacherName && `${label('teacher', lang)}: ${data.teacherName}`,
    `${label('students', lang)}: ${data.rows.length}`,
  ].filter((l): l is string => !!l);

  return (
    <Document title={`${label('title', lang)} ${data.classroomName}`} subject="Class list">
      <Page size={template.pageSize} orientation={template.orientation} margins={template.margins}>
        <BrandedHeader
          branding={{
            logoSrc: template.brandingOverrides?.logoSrc ?? branding.logoSrc,
            schoolName: branding.schoolName,
            addressLines: template.brandingOverrides?.addressLines ?? branding.addressLines,
            phone: branding.phone,
            email: branding.email,
          }}
          config={{
            showLogo: template.header.showLogo,
            showSchoolName: template.header.showSchoolName,
            showSchoolAddress: template.header.showSchoolAddress,
            showContact: template.header.showContact,
            tagline: template.header.tagline,
            primaryColor: template.brandingOverrides?.primaryColor ?? branding.primaryColor,
          }}
        />

        <View style={styles.titleBlock}>
          <Text style={[styles.title, font(data.classroomName)]}>{toPrintable(`${label('title', lang)}: ${data.classroomName}`)}</Text>
          {metaLines.map((line) => (
            <Text key={line} style={[styles.meta, font(line)]}>{toPrintable(line)}</Text>
          ))}
          <View style={styles.printed}>
            <Text style={[styles.meta, font(label('printed', lang))]}>{`${label('printed', lang)}: ${printedPrimary}`}</Text>
            {printedSecondary && <Text style={styles.printedSecondary}>{printedSecondary}</Text>}
          </View>
        </View>

        {data.rows.length === 0 ? (
          <Text style={[styles.empty, font(label('nobody', lang))]}>{label('nobody', lang)}</Text>
        ) : (
          <View style={styles.table}>
            <View style={styles.headRow} fixed>
              <Text style={[styles.head, styles.no, font(label('no', lang))]}>{label('no', lang)}</Text>
              <Text style={[styles.head, styles.name, font(label('name', lang))]}>{label('name', lang)}</Text>
              {template.columns.studentId && <Text style={[styles.head, styles.studentId, font(label('studentId', lang))]}>{label('studentId', lang)}</Text>}
              {template.columns.grade && <Text style={[styles.head, styles.grade, font(label('grade', lang))]}>{label('grade', lang)}</Text>}
            </View>
            {data.rows.map((row, i) => (
              <View key={i} style={styles.row} wrap={false}>
                <Text style={[styles.cell, styles.no]}>{String(i + 1)}</Text>
                <Text style={[styles.cell, styles.name, font(row.name)]}>{toPrintable(row.name)}</Text>
                {template.columns.studentId && <Text style={[styles.cell, styles.studentId]}>{toPrintable(row.studentNumber ?? '')}</Text>}
                {template.columns.grade && <Text style={[styles.cell, styles.grade, font(row.grade ?? '')]}>{toPrintable(row.grade ?? '')}</Text>}
              </View>
            ))}
          </View>
        )}

        <BrandedFooter text={template.footer.text} showPageNumbers={template.footer.showPageNumbers} lang={lang} />
      </Page>
    </Document>
  );
};

/** Renders the class list to a PDF buffer, so services need no React or @react-pdf import of their own. */
export function renderClassListPdf(
  props: DocumentComponentProps<ClassListDocumentData, ClassListTemplateConfig>,
): Promise<Buffer> {
  return renderToBuffer(<ClassListPdf {...props} />);
}
