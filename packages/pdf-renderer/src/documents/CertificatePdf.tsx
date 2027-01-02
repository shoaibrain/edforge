/**
 * `<CertificatePdf>` — a certificate the school issues for one student
 * (#1858 B5): the transfer certificate, the character certificate or the
 * bonafide certificate, on the same letterhead as the class list. The serial
 * number and the issue date sit under the title; a reissue carries a
 * "DUPLICATE n" watermark and line. The statement is the school's own
 * wording when given, else the school's template wording, else a default
 * per kind. Dates print as B.S., with A.D. beside them in dual mode. The
 * school's template for the kind sets the title, the statement, which
 * optional rows print, the signatories and the seal.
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
import { footerTextOf, letterheadOf, pickSignatories } from '../core/school-paper';
import { SignatureBlock } from '../components/SignatureBlock';
import { VerifyQr } from '../components/VerifyQr';
import { toPrintable } from '../core/text';
import { DEFAULT_COLORS, DEFAULT_FONT_SIZE, DEFAULT_SPACING } from '../core/theme';
import { closingFitsOnePage } from '../core/measure';
import type { DocumentComponentProps, PdfBranding, PdfSignatory, PdfTemplateConfig } from '../descriptors/types';

export type CertificateKind = 'transfer_certificate' | 'character_certificate' | 'bonafide_certificate';

export interface CertificateDocumentData {
  kind: CertificateKind;
  serialNumber: string;
  /** YYYY-MM-DD. */
  issuedOn: string;
  /** 1, 2, ... on a reissue. */
  duplicateNumber?: number;
  student: {
    name: string;
    studentNumber?: string;
    emisStudentId?: string;
    /** YYYY-MM-DD. */
    dateOfBirth?: string;
    fatherName?: string;
    motherName?: string;
    /** YYYY-MM-DD. */
    admissionDate?: string;
  };
  gradeLevel?: string;
  /** YYYY-MM-DD; transfer certificate only. */
  leavingDate?: string;
  leavingReason?: string;
  conduct?: string;
  purpose?: string;
  statement?: string;
  remarks?: string;
  signatoryName?: string;
  /** The public verify address the paper's QR code opens. */
  verifyUrl?: string;
}

const styles = StyleSheet.create({
  titleBlock: { marginTop: DEFAULT_SPACING.md, marginBottom: DEFAULT_SPACING.md, alignItems: 'center' },
  title: { fontSize: DEFAULT_FONT_SIZE.xl, fontWeight: 'bold', color: DEFAULT_COLORS.text },
  serialRow: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: DEFAULT_SPACING.sm },
  meta: { fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.text },
  duplicate: { fontSize: DEFAULT_FONT_SIZE.sm, fontWeight: 'bold', color: DEFAULT_COLORS.danger, marginTop: 4 },
  table: { marginTop: DEFAULT_SPACING.sm },
  row: { flexDirection: 'row', borderBottomWidth: 0.5, borderColor: DEFAULT_COLORS.border, paddingVertical: 4 },
  label: { width: 170, fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.textMuted },
  value: { flex: 1, fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.text },
  verify: { marginTop: DEFAULT_SPACING.md, alignItems: 'flex-start' },
  statement: { marginTop: DEFAULT_SPACING.md, fontSize: DEFAULT_FONT_SIZE.md, lineHeight: 1.5, color: DEFAULT_COLORS.text },
});

/** The optional rows a school can hide through its template's `fields`. */
export type CertificateField =
  | 'name' | 'studentNumber' | 'emisId' | 'dateOfBirth' | 'father' | 'mother' | 'admissionDate'
  | 'grade' | 'leavingDate' | 'leavingReason' | 'conduct' | 'purpose' | 'remarks';

/**
 * Who signs: the template's signatories, else the principal. A name typed
 * at issue goes on the first signatory; with no signatory on file it gets
 * a principal's line of its own.
 */
export function signatoriesFor(branding: PdfBranding, template: PdfTemplateConfig, signatoryName?: string): PdfSignatory[] {
  const picked = pickSignatories(branding, template.signatories);
  // Never without a line: a school with nobody on file signs by hand.
  const lines: PdfSignatory[] = picked.length > 0 ? picked : [{ id: 'principal', role: 'principal' }];
  if (!signatoryName) return lines;
  return [{ ...lines[0], name: signatoryName, nameNe: undefined }, ...lines.slice(1)];
}

const label = (key: string, lang: Lang, vars?: Record<string, string | number>) => t('certificate', key, lang, vars);
const STATEMENT_KEY: Record<CertificateKind, string> = {
  transfer_certificate: 'tcStatement',
  character_certificate: 'ccStatement',
  bonafide_certificate: 'bcStatement',
};

export const CertificatePdf: React.FC<DocumentComponentProps<CertificateDocumentData, PdfTemplateConfig>> = ({
  data,
  template,
  branding,
}) => {
  const lang = resolveLabelLanguages(template.labelLanguages)[0];
  const letterhead = letterheadOf(branding, template);
  const typeface = letterhead.branding.typeface;
  const font = (text: string) => ({ fontFamily: pickFontFamily(text, typeface) });
  const date = (iso: string) => {
    const primary = formatDate(iso, template.dateFormat === 'gregorian' ? 'gregorian' : 'bikram_sambat', lang);
    return template.dateFormat === 'dual' ? `${primary} (${formatDate(iso, 'gregorian')})` : primary;
  };
  const ne = lang === 'ne';
  const title = (ne ? template.titleNe ?? template.title : template.title ?? template.titleNe) ?? label(data.kind, lang);
  const s = data.student;
  const rows: Array<[CertificateField, string, string | undefined]> = [
    ['name', label('name', lang), s.name],
    ['studentNumber', label('studentNumber', lang), s.studentNumber],
    ['emisId', label('emisId', lang), s.emisStudentId],
    ['dateOfBirth', label('dateOfBirth', lang), s.dateOfBirth && date(s.dateOfBirth)],
    ['father', label('father', lang), s.fatherName],
    ['mother', label('mother', lang), s.motherName],
    ['admissionDate', label('admissionDate', lang), s.admissionDate && date(s.admissionDate)],
    ['grade', label(data.kind === 'bonafide_certificate' ? 'currentGrade' : 'lastGrade', lang), data.gradeLevel],
    ['leavingDate', label('leavingDate', lang), data.leavingDate && date(data.leavingDate)],
    ['leavingReason', label('leavingReason', lang), data.leavingReason],
    ['conduct', label('conduct', lang), data.conduct],
    ['purpose', label('purpose', lang), data.purpose],
    ['remarks', label('remarks', lang), data.remarks],
  ];
  const shown = rows.filter(([field, , v]) => !!v && (field === 'name' || template.fields?.[field] !== false));
  const statement = data.statement
    ?? (ne ? template.statementNe ?? template.statement : template.statement ?? template.statementNe)
    ?? label(STATEMENT_KEY[data.kind], lang);
  const signatories = signatoriesFor(branding, template, data.signatoryName);
  const sealSrc = template.showSeal === false ? undefined : branding.sealSrc;

  return (
    <Document title={`${title} ${data.serialNumber}`} subject={title}>
      <Page size={template.pageSize} orientation={template.orientation} margins={template.margins} typeface={typeface}>
        {data.duplicateNumber !== undefined && <Watermark text={label('duplicate', lang, { n: data.duplicateNumber })} fontSize={64} />}
        <BrandedHeader branding={letterhead.branding} config={letterhead.config} />

        <View style={styles.titleBlock}>
          <Text style={[styles.title, font(title)]}>{toPrintable(title)}</Text>
          {data.duplicateNumber !== undefined && (
            <Text style={[styles.duplicate, font(label('duplicate', lang, { n: data.duplicateNumber }))]}>{label('duplicate', lang, { n: data.duplicateNumber })}</Text>
          )}
        </View>
        <View style={styles.serialRow}>
          <Text style={[styles.meta, font(label('serial', lang))]}>{`${label('serial', lang)}: ${data.serialNumber}`}</Text>
          <Text style={[styles.meta, font(label('issuedOn', lang))]}>{`${label('issuedOn', lang)}: ${date(data.issuedOn)}`}</Text>
        </View>

        <View style={styles.table}>
          {shown.map(([, k, v]) => (
            <View key={k} style={styles.row} wrap={false}>
              <Text style={[styles.label, font(k)]}>{k}</Text>
              <Text style={[styles.value, font(v as string)]}>{toPrintable(v as string)}</Text>
            </View>
          ))}
        </View>

        {/* Kept together, so the signatures and check code never leave the statement
            behind; a statement too long for that flows onto the next page. */}
        <View wrap={!closingFitsOnePage(template, [statement], DEFAULT_FONT_SIZE.md, 1.5)}>
          <Text style={[styles.statement, font(statement)]}>{toPrintable(statement)}</Text>
          <View wrap={false}>
            <SignatureBlock signatories={signatories} sealSrc={sealSrc} script={letterhead.config.script} typeface={typeface} />
            {data.verifyUrl && <View style={styles.verify}><VerifyQr url={data.verifyUrl} lang={lang} /></View>}
          </View>
        </View>

        <BrandedFooter text={footerTextOf(branding, template)} showPageNumbers={template.footer.showPageNumbers} lang={lang} />
      </Page>
    </Document>
  );
};

/** Renders the certificate to a PDF buffer, so services need no React or @react-pdf import of their own. */
export function renderCertificatePdf(
  props: DocumentComponentProps<CertificateDocumentData, PdfTemplateConfig>,
): Promise<Buffer> {
  return renderToBuffer(<CertificatePdf {...props} />);
}
