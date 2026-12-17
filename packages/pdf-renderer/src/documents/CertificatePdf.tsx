/**
 * `<CertificatePdf>` — a certificate the school issues for one student
 * (#1858 B5): the transfer certificate, the character certificate or the
 * bonafide certificate, on the same letterhead as the class list. The serial
 * number and the issue date sit under the title; a reissue carries a
 * "DUPLICATE n" watermark and line. The statement is the school's own
 * wording when given, else a default per kind. Dates print as B.S., with
 * A.D. beside them in dual mode.
 */

import * as React from 'react';
import { View, Text, Image, StyleSheet, renderToBuffer } from '@react-pdf/renderer';
import { Document } from '../primitives/Document';
import { Page } from '../primitives/Page';
import { BrandedHeader } from '../primitives/BrandedHeader';
import { BrandedFooter } from '../primitives/BrandedFooter';
import { Watermark } from '../primitives/Watermark';
import { resolveLabelLanguages, t, type Lang } from '../core/i18n';
import { formatDate } from '../core/format';
import { pickFontFamily } from '../core/fonts';
import { toPrintable } from '../core/text';
import { DEFAULT_COLORS, DEFAULT_FONT_SIZE, DEFAULT_SPACING } from '../core/theme';
import type { DocumentComponentProps, PdfTemplateConfig } from '../descriptors/types';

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
  statement: { marginTop: DEFAULT_SPACING.md, fontSize: DEFAULT_FONT_SIZE.md, lineHeight: 1.5, color: DEFAULT_COLORS.text },
  signature: { marginTop: DEFAULT_SPACING.xl * 2, alignSelf: 'flex-end', alignItems: 'center', width: 180 },
  signatureImage: { height: 40, objectFit: 'contain', marginBottom: 2 },
  signatureLine: { borderTopWidth: 0.75, borderColor: DEFAULT_COLORS.borderStrong, width: '100%', marginBottom: 2 },
});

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
  const font = (text: string) => ({ fontFamily: pickFontFamily(text) });
  const date = (iso: string) => {
    const primary = formatDate(iso, template.dateFormat === 'gregorian' ? 'gregorian' : 'bikram_sambat');
    return template.dateFormat === 'dual' ? `${primary} (${formatDate(iso, 'gregorian')})` : primary;
  };
  const title = label(data.kind, lang);
  const s = data.student;
  const rows: Array<[string, string | undefined]> = [
    [label('name', lang), s.name],
    [label('studentNumber', lang), s.studentNumber],
    [label('emisId', lang), s.emisStudentId],
    [label('dateOfBirth', lang), s.dateOfBirth && date(s.dateOfBirth)],
    [label('father', lang), s.fatherName],
    [label('mother', lang), s.motherName],
    [label('admissionDate', lang), s.admissionDate && date(s.admissionDate)],
    [label(data.kind === 'bonafide_certificate' ? 'currentGrade' : 'lastGrade', lang), data.gradeLevel],
    [label('leavingDate', lang), data.leavingDate && date(data.leavingDate)],
    [label('leavingReason', lang), data.leavingReason],
    [label('conduct', lang), data.conduct],
    [label('purpose', lang), data.purpose],
    [label('remarks', lang), data.remarks],
  ];
  const statement = data.statement ?? label(STATEMENT_KEY[data.kind], lang);
  const signatureSrc = template.brandingOverrides?.principalSignatureSrc ?? branding.principalSignatureSrc;

  return (
    <Document title={`${title} ${data.serialNumber}`} subject={title}>
      <Page size={template.pageSize} orientation={template.orientation} margins={template.margins}>
        {data.duplicateNumber !== undefined && <Watermark text={label('duplicate', lang, { n: data.duplicateNumber })} fontSize={64} />}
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
          {rows.filter((r): r is [string, string] => !!r[1]).map(([k, v]) => (
            <View key={k} style={styles.row} wrap={false}>
              <Text style={[styles.label, font(k)]}>{k}</Text>
              <Text style={[styles.value, font(v)]}>{toPrintable(v)}</Text>
            </View>
          ))}
        </View>

        <Text style={[styles.statement, font(statement)]}>{toPrintable(statement)}</Text>

        <View style={styles.signature} wrap={false}>
          {signatureSrc && <Image style={styles.signatureImage} src={signatureSrc} />}
          <View style={styles.signatureLine} />
          {data.signatoryName && <Text style={[styles.meta, font(data.signatoryName)]}>{toPrintable(data.signatoryName)}</Text>}
          <Text style={[styles.meta, font(label('signature', lang))]}>{label('signature', lang)}</Text>
        </View>

        <BrandedFooter text={template.footer.text} showPageNumbers={template.footer.showPageNumbers} lang={lang} />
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
