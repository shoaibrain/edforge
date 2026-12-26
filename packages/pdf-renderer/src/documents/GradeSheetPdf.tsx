/**
 * `<GradeSheetPdf>` — a student's grade-sheet from one published terminal
 * result, in the SEE (grade 10), NEB (grades 11-12) or the school's own
 * layout, and `<TranscriptPdf>` — every published terminal result at the
 * school, year by year (#1858 B7). Both print on the school's paper: its
 * letterhead, template title, signatories, seal and the verify code.
 *
 * Each subject row shows the credit hours, the grade and the grade point;
 * a subject with theory and practical parts lists each part under it.
 */

import * as React from 'react';
import { View, Text, StyleSheet, renderToBuffer } from '@react-pdf/renderer';
import { Document } from '../primitives/Document';
import { Page } from '../primitives/Page';
import { BrandedHeader } from '../primitives/BrandedHeader';
import { BrandedFooter } from '../primitives/BrandedFooter';
import { Watermark } from '../primitives/Watermark';
import { resolveLabelLanguages, t, type Lang } from '../core/i18n';
import { formatDate } from '../core/format';
import { pickFontFamily } from '../core/fonts';
import { toPrintable } from '../core/text';
import { footerTextOf, letterheadOf } from '../core/school-paper';
import { SignatureBlock } from '../components/SignatureBlock';
import { VerifyQr } from '../components/VerifyQr';
import { DEFAULT_COLORS, DEFAULT_FONT_SIZE, DEFAULT_SPACING } from '../core/theme';
import { closingFitsOnePage } from '../core/measure';
import { signatoriesFor } from './CertificatePdf';
import type { DocumentComponentProps, PdfTemplateConfig } from '../descriptors/types';

export type GradeSheetFormat = 'see' | 'neb' | 'school';

export interface GradeSheetSubjectPart {
  /** "Th", "Pr" or the school's own label. */
  label: string;
  grade?: string;
  gradePoint?: number;
  /** Marks the card already holds for this part (theory, practical, internal, ...). */
  obtained?: number;
  fullMarks?: number;
}

export interface GradeSheetSubject {
  name: string;
  creditHours?: number;
  grade: string;
  gradePoint?: number;
  /** Absent or not graded: prints "Absent", not a fail. */
  notGraded?: boolean;
  parts?: GradeSheetSubjectPart[];
}

export interface GradeSheetStudent {
  name: string;
  studentNumber?: string;
  emisStudentId?: string;
  /** YYYY-MM-DD. */
  dateOfBirth?: string;
  fatherName?: string;
  motherName?: string;
}

export interface GradeSheetTerm {
  academicYear?: string;
  gradeLevel?: string;
  examName?: string;
  subjects: GradeSheetSubject[];
  gpa?: number;
  finalGrade?: string;
}

interface IssuedPaper {
  serialNumber: string;
  /** YYYY-MM-DD. */
  issuedOn: string;
  duplicateNumber?: number;
  student: GradeSheetStudent;
  remarks?: string;
  statement?: string;
  signatoryName?: string;
  verifyUrl?: string;
}

export interface GradeSheetDocumentData extends IssuedPaper, GradeSheetTerm {
  kind: 'grade_sheet';
  format: GradeSheetFormat;
}

export interface TranscriptDocumentData extends IssuedPaper {
  kind: 'transcript';
  years: GradeSheetTerm[];
  cumulativeGpa?: number;
}

const styles = StyleSheet.create({
  titleBlock: { marginTop: DEFAULT_SPACING.sm, marginBottom: DEFAULT_SPACING.sm, alignItems: 'center' },
  title: { fontSize: DEFAULT_FONT_SIZE.xl, fontWeight: 'bold', color: DEFAULT_COLORS.text },
  subtitle: { fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.textMuted, marginTop: 2 },
  duplicate: { fontSize: DEFAULT_FONT_SIZE.sm, fontWeight: 'bold', color: DEFAULT_COLORS.danger, marginTop: 4 },
  serialRow: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: DEFAULT_SPACING.sm },
  meta: { fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.text },
  info: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: DEFAULT_SPACING.sm },
  infoCell: { width: '50%', flexDirection: 'row', paddingVertical: 2 },
  infoLabel: { width: 110, fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.textMuted },
  infoValue: { flex: 1, paddingRight: 10, fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.text },
  termHeading: { fontSize: DEFAULT_FONT_SIZE.md, fontWeight: 'bold', marginTop: DEFAULT_SPACING.md, marginBottom: 4, color: DEFAULT_COLORS.text },
  table: { borderTopWidth: 0.75, borderLeftWidth: 0.75, borderColor: DEFAULT_COLORS.borderStrong },
  tr: { flexDirection: 'row' },
  th: { fontWeight: 'bold', backgroundColor: DEFAULT_COLORS.surfaceMuted },
  cell: { borderRightWidth: 0.75, borderBottomWidth: 0.75, borderColor: DEFAULT_COLORS.borderStrong, padding: 3, fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.text },
  sn: { width: 30, textAlign: 'center' },
  subject: { flex: 1 },
  num: { width: 62, textAlign: 'center' },
  part: { paddingLeft: 12, color: DEFAULT_COLORS.textMuted },
  total: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: 4 },
  totalText: { fontSize: DEFAULT_FONT_SIZE.md, fontWeight: 'bold', color: DEFAULT_COLORS.text },
  statement: { marginTop: DEFAULT_SPACING.md, fontSize: DEFAULT_FONT_SIZE.sm, lineHeight: 1.4, color: DEFAULT_COLORS.text },
  verify: { marginTop: DEFAULT_SPACING.md, alignItems: 'flex-start' },
  continued: { position: 'absolute', top: 16, fontSize: DEFAULT_FONT_SIZE.xs, color: DEFAULT_COLORS.textMuted },
});

type CellStyle = (typeof styles)[keyof typeof styles];
type FontStyle = { fontFamily: ReturnType<typeof pickFontFamily> };

const label = (key: string, lang: Lang, vars?: Record<string, string | number>) => t('gradeSheet', key, lang, vars);
const gp = (n?: number) => (n === undefined || Number.isNaN(n) ? '' : n.toFixed(2));

function TermTable({ term, lang, font }: { term: GradeSheetTerm; lang: Lang; font: (s: string) => FontStyle }) {
  const cell = (text: string, extra: CellStyle | CellStyle[]) => (
    <Text style={[styles.cell, ...(Array.isArray(extra) ? extra : [extra]), font(text)]}>{toPrintable(text)}</Text>
  );
  return (
    <View>
      <View style={styles.table}>
        <View style={[styles.tr, styles.th]} fixed>
          {cell(label('sn', lang), styles.sn)}
          {cell(label('subject', lang), styles.subject)}
          {cell(label('creditHours', lang), styles.num)}
          {cell(label('letterGrade', lang), styles.num)}
          {cell(label('gradePoint', lang), styles.num)}
          {cell(label('finalGrade', lang), styles.num)}
        </View>
        {term.subjects.map((s, i) => (
          <View key={`${s.name}-${i}`} wrap={false}>
            <View style={styles.tr}>
              {cell(String(i + 1), styles.sn)}
              {cell(s.name, styles.subject)}
              {cell(s.creditHours === undefined ? '' : String(s.creditHours), styles.num)}
              {cell(s.parts?.length ? '' : s.notGraded ? label('notGraded', lang) : s.grade, styles.num)}
              {cell(s.parts?.length || s.notGraded ? '' : gp(s.gradePoint), styles.num)}
              {cell(s.notGraded ? label('notGraded', lang) : s.grade, styles.num)}
            </View>
            {(s.parts ?? []).map((p) => (
              <View key={p.label} style={styles.tr}>
                {cell('', styles.sn)}
                {cell(p.obtained === undefined ? p.label : `${p.label}  ${p.obtained}${p.fullMarks === undefined ? '' : ` / ${p.fullMarks}`}`, [styles.subject, styles.part])}
                {cell('', styles.num)}
                {cell(p.grade ?? '', styles.num)}
                {cell(gp(p.gradePoint), styles.num)}
                {cell('', styles.num)}
              </View>
            ))}
          </View>
        ))}
      </View>
      {term.gpa !== undefined && (
        <View style={styles.total}>
          <Text style={[styles.totalText, font(label('gpa', lang))]}>{`${label('gpa', lang)}: ${gp(term.gpa)}${term.finalGrade ? ` (${term.finalGrade})` : ''}`}</Text>
        </View>
      )}
    </View>
  );
}

function Paper({
  data, template, branding, title, subtitle, children,
}: DocumentComponentProps<GradeSheetDocumentData | TranscriptDocumentData, PdfTemplateConfig> & { title: string; subtitle?: string; children: React.ReactNode }) {
  const lang = resolveLabelLanguages(template.labelLanguages)[0];
  const letterhead = letterheadOf(branding, template);
  const typeface = letterhead.branding.typeface;
  const font = (text: string) => ({ fontFamily: pickFontFamily(text, typeface) });
  const date = (iso: string) => {
    const primary = formatDate(iso, template.dateFormat === 'gregorian' ? 'gregorian' : 'bikram_sambat');
    return template.dateFormat === 'dual' ? `${primary} (${formatDate(iso, 'gregorian')})` : primary;
  };
  const s = data.student;
  const show = (field: string) => template.fields?.[field] !== false;
  const info: Array<[string, string, string | undefined]> = [
    ['name', label('name', lang), s.name],
    ['studentNumber', label('studentNumber', lang), s.studentNumber],
    ['emisId', label('emisId', lang), s.emisStudentId],
    ['dateOfBirth', label('dateOfBirth', lang), s.dateOfBirth && date(s.dateOfBirth)],
    ['father', label('father', lang), s.fatherName],
    ['mother', label('mother', lang), s.motherName],
    ...(data.kind === 'grade_sheet' ? [
      ['grade', label('grade', lang), data.gradeLevel],
      ['academicYear', label('academicYear', lang), data.academicYear],
      ['exam', label('exam', lang), data.examName],
    ] as Array<[string, string, string | undefined]> : []),
  ];
  const ne = lang === 'ne';
  const statement = data.statement ?? (ne ? template.statementNe ?? template.statement : template.statement ?? template.statementNe) ?? label('statement', lang);
  const duplicate = data.duplicateNumber !== undefined ? label('duplicate', lang, { n: data.duplicateNumber }) : undefined;

  const closingWords = [data.remarks ? `${label('remarks', lang)}: ${data.remarks}` : '', statement].filter(Boolean);

  return (
    <Document title={`${title} ${data.serialNumber}`} subject={title}>
      <Page size={template.pageSize} orientation={template.orientation} margins={template.margins} typeface={typeface}>
        {duplicate && <Watermark text={duplicate} fontSize={64} />}
        {/* A loose second page still says whose sheet it is. */}
        <Text
          fixed
          style={[styles.continued, { right: `${template.margins.right}mm` }, font(s.name)]}
          render={({ pageNumber, totalPages }) =>
            pageNumber > 1 ? `${toPrintable(s.name)} · ${data.serialNumber} · ${pageNumber} / ${totalPages}` : ''
          }
        />
        <BrandedHeader branding={letterhead.branding} config={letterhead.config} />
        <View style={styles.titleBlock}>
          <Text style={[styles.title, font(title)]}>{toPrintable(title)}</Text>
          {subtitle && <Text style={[styles.subtitle, font(subtitle)]}>{toPrintable(subtitle)}</Text>}
          {duplicate && <Text style={[styles.duplicate, font(duplicate)]}>{duplicate}</Text>}
        </View>
        <View style={styles.serialRow}>
          <Text style={[styles.meta, font(label('serial', lang))]}>{`${label('serial', lang)}: ${data.serialNumber}`}</Text>
          <Text style={[styles.meta, font(label('issuedOn', lang))]}>{`${label('issuedOn', lang)}: ${date(data.issuedOn)}`}</Text>
        </View>
        <View style={styles.info}>
          {info.filter(([field, , v]) => !!v && (field === 'name' || show(field))).map(([field, k, v]) => (
            <View key={field} style={styles.infoCell}>
              <Text style={[styles.infoLabel, font(k)]}>{k}</Text>
              <Text style={[styles.infoValue, font(v as string)]}>{toPrintable(v as string)}</Text>
            </View>
          ))}
        </View>
        {children}
        <View wrap={!closingFitsOnePage(template, closingWords, DEFAULT_FONT_SIZE.sm, 1.4)}>
          {data.remarks && <Text style={[styles.statement, font(data.remarks)]}>{`${label('remarks', lang)}: ${toPrintable(data.remarks)}`}</Text>}
          <Text style={[styles.statement, font(statement)]}>{toPrintable(statement)}</Text>
          <View wrap={false}>
            <SignatureBlock
              signatories={signatoriesFor(branding, template, data.signatoryName)}
              sealSrc={template.showSeal === false ? undefined : branding.sealSrc}
              script={letterhead.config.script}
              typeface={typeface}
            />
            {data.verifyUrl && <View style={styles.verify}><VerifyQr url={data.verifyUrl} lang={lang} /></View>}
          </View>
        </View>
        <BrandedFooter text={footerTextOf(branding, template)} showPageNumbers={template.footer.showPageNumbers} lang={lang} />
      </Page>
    </Document>
  );
}

function titleOf(template: PdfTemplateConfig, lang: Lang, fallbackKey: string): string {
  const own = lang === 'ne' ? template.titleNe ?? template.title : template.title ?? template.titleNe;
  return own ?? label(fallbackKey, lang);
}

export const GradeSheetPdf: React.FC<DocumentComponentProps<GradeSheetDocumentData, PdfTemplateConfig>> = (props) => {
  const lang = resolveLabelLanguages(props.template.labelLanguages)[0];
  const font = (text: string) => ({ fontFamily: pickFontFamily(text, letterheadOf(props.branding, props.template).branding.typeface) });
  const format = props.data.format;
  return (
    <Paper {...props} title={titleOf(props.template, lang, `title_${format}`)} subtitle={format === 'school' ? undefined : label(`subtitle_${format}`, lang)}>
      <TermTable term={props.data} lang={lang} font={font} />
    </Paper>
  );
};

export const TranscriptPdf: React.FC<DocumentComponentProps<TranscriptDocumentData, PdfTemplateConfig>> = (props) => {
  const lang = resolveLabelLanguages(props.template.labelLanguages)[0];
  const font = (text: string) => ({ fontFamily: pickFontFamily(text, letterheadOf(props.branding, props.template).branding.typeface) });
  return (
    <Paper {...props} title={titleOf(props.template, lang, 'title_transcript')}>
      {props.data.years.map((term, i) => {
        const heading = [term.academicYear, term.gradeLevel && `${label('grade', lang)} ${term.gradeLevel}`, term.examName].filter(Boolean).join(' · ');
        return (
          <View key={`${term.academicYear}-${i}`}>
            {heading && <Text style={[styles.termHeading, font(heading)]}>{toPrintable(heading)}</Text>}
            <TermTable term={term} lang={lang} font={font} />
          </View>
        );
      })}
      {props.data.cumulativeGpa !== undefined && (
        <View style={styles.total}>
          <Text style={[styles.totalText, font(label('cumulativeGpa', lang))]}>{`${label('cumulativeGpa', lang)}: ${gp(props.data.cumulativeGpa)}`}</Text>
        </View>
      )}
    </Paper>
  );
};

export function renderGradeSheetPdf(props: DocumentComponentProps<GradeSheetDocumentData, PdfTemplateConfig>): Promise<Buffer> {
  return renderToBuffer(<GradeSheetPdf {...props} />);
}

export function renderTranscriptPdf(props: DocumentComponentProps<TranscriptDocumentData, PdfTemplateConfig>): Promise<Buffer> {
  return renderToBuffer(<TranscriptPdf {...props} />);
}
