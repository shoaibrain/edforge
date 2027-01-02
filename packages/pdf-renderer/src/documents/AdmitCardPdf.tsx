/**
 * `<AdmitCardPdf>` — admit cards for a school's own exam (#1782): two to an
 * A4 page, or one when the paper list is long. Each card carries the school,
 * the exam, the student's photo and details, the papers the student's grade
 * sits with their dates and times, the instructions and the principal's
 * signature. Dates print as B.S. unless the template prints gregorian dates.
 */

import * as React from 'react';
import { Page as RpdfPage, View, Text, Image, StyleSheet, renderToBuffer } from '@react-pdf/renderer';
import { Document } from '../primitives/Document';
import { resolveLabelLanguages, t, type Lang } from '../core/i18n';
import { formatDate } from '../core/format';
import { principalSignatureOf, schoolNameIn } from '../core/school-paper';
import { pickFontFamily, type ImageSource } from '../core/fonts';
import { toPrintable } from '../core/text';
import { DEFAULT_COLORS } from '../core/theme';
import { VerifyQr } from '../components/VerifyQr';
import type { DocumentComponentProps, PdfTemplateConfig } from '../descriptors/types';

/** Up to this many papers, two cards share an A4 page. */
export const ADMIT_CARD_PAPERS_PER_HALF_PAGE = 9;

export interface AdmitCardPaper {
  subject: string;
  /** YYYY-MM-DD; absent while the paper has no date. */
  date?: string;
  /** HH:mm. */
  startTime?: string;
  endTime?: string;
}

export interface AdmitCardData {
  name: string;
  studentNumber?: string;
  className?: string;
  rollNumber?: string;
  /** JPEG or PNG bytes, or a URL; a placeholder box when absent. */
  photoSrc?: ImageSource;
  /** #2386 — the public check address; the footer prints its QR code and the card number. */
  verifyUrl?: string;
  cardNumber?: string;
}

export interface AdmitCardDocumentData {
  examName: string;
  papers: AdmitCardPaper[];
  cards: AdmitCardData[];
  /** Replaces the default instructions. */
  instructions?: string[];
  signatoryTitle?: string;
}

const styles = StyleSheet.create({
  page: { paddingVertical: 24, paddingHorizontal: 28 },
  card: { borderWidth: 0.75, borderColor: DEFAULT_COLORS.borderStrong, borderRadius: 4, overflow: 'hidden' },
  half: { height: 380, marginBottom: 18 },
  full: { minHeight: 600 },
  band: { flexDirection: 'row', alignItems: 'center', paddingVertical: 6, paddingHorizontal: 10 },
  logo: { width: 30, height: 30, objectFit: 'contain', marginRight: 8 },
  bandText: { flex: 1 },
  school: { fontSize: 11, fontWeight: 'bold', color: '#FFFFFF' },
  address: { fontSize: 7.5, color: '#FFFFFF', marginTop: 1 },
  titleBox: { alignItems: 'flex-end' },
  title: { fontSize: 10, fontWeight: 'bold', color: '#FFFFFF' },
  exam: { fontSize: 8, color: '#FFFFFF', marginTop: 1 },
  body: { flexDirection: 'row', paddingHorizontal: 10, paddingTop: 8 },
  photoBox: { width: 72, height: 96, borderWidth: 0.5, borderColor: DEFAULT_COLORS.border, alignItems: 'center', justifyContent: 'center', marginRight: 12 },
  photo: { width: 72, height: 96, objectFit: 'cover' },
  noPhoto: { fontSize: 7, color: DEFAULT_COLORS.textMuted },
  details: { flex: 1 },
  name: { fontSize: 11, fontWeight: 'bold', color: DEFAULT_COLORS.text, marginBottom: 4 },
  row: { flexDirection: 'row', marginTop: 2 },
  label: { width: 70, fontSize: 8, color: DEFAULT_COLORS.textMuted },
  value: { flex: 1, fontSize: 8, color: DEFAULT_COLORS.text },
  table: { marginHorizontal: 10, marginTop: 8, borderTopWidth: 0.5, borderColor: DEFAULT_COLORS.border },
  tr: { flexDirection: 'row', borderBottomWidth: 0.5, borderColor: DEFAULT_COLORS.border, paddingVertical: 2.5 },
  th: { fontSize: 7.5, fontWeight: 'bold', color: DEFAULT_COLORS.textMuted },
  td: { fontSize: 8, color: DEFAULT_COLORS.text },
  colDate: { width: 90 },
  colSubject: { flex: 1 },
  colTime: { width: 80 },
  footer: { flexDirection: 'row', alignItems: 'flex-end', paddingHorizontal: 10, paddingBottom: 8, marginTop: 'auto' },
  instructions: { flex: 1, paddingRight: 12 },
  instruction: { fontSize: 7, color: DEFAULT_COLORS.text, marginTop: 1 },
  check: { alignItems: 'center', marginRight: 8 },
  signature: { alignItems: 'center', width: 110 },
  signatureImage: { height: 22, objectFit: 'contain' },
  signatureLine: { borderTopWidth: 0.5, borderColor: DEFAULT_COLORS.borderStrong, width: 100, marginBottom: 1 },
  signatory: { fontSize: 7.5, color: DEFAULT_COLORS.text },
});

const label = (key: string, lang: Lang) => t('admitCard', key, lang);
/** The school's own title where it has one; the built-in one otherwise. */
const titleOf = (template: PdfTemplateConfig, lang: Lang) =>
  (lang === 'ne' ? template.titleNe ?? template.title : template.title ?? template.titleNe) ?? label('title', lang);
const font = (text: string) => ({ fontFamily: pickFontFamily(text) });

type Props = DocumentComponentProps<AdmitCardDocumentData, PdfTemplateConfig>;

const time = (p: AdmitCardPaper) => [p.startTime, p.endTime].filter(Boolean).join(' – ');

function Card({ card, data, template, branding, lang, half }: { card: AdmitCardData; lang: Lang; half: boolean } & Props) {
  const color = template.brandingOverrides?.primaryColor ?? branding.primaryColor ?? DEFAULT_COLORS.primary;
  const logo = template.brandingOverrides?.logoSrc ?? branding.logoSrc;
  const address = (template.brandingOverrides?.addressLines ?? branding.addressLines ?? [])[0];
  const signature = template.brandingOverrides?.principalSignatureSrc ?? principalSignatureOf(branding);
  const school = schoolNameIn(branding, lang);
  const dateFormat = template.dateFormat === 'gregorian' ? 'gregorian' : 'bikram_sambat';
  const signatory = data.signatoryTitle ?? label('principal', lang);
  const heading = titleOf(template, lang);
  const instructions = data.instructions ?? [label('instruction1', lang), label('instruction2', lang), label('instruction3', lang)];
  const rows: Array<[string, string | undefined]> = [
    [label('studentNumber', lang), card.studentNumber],
    [label('class', lang), card.className],
    [label('exam', lang), data.examName],
  ];
  return (
    <View style={[styles.card, half ? styles.half : styles.full]} wrap={false}>
      <View style={[styles.band, { backgroundColor: color }]}>
        {logo && <Image style={styles.logo} src={logo} />}
        <View style={styles.bandText}>
          {school && <Text style={[styles.school, font(school)]}>{toPrintable(school)}</Text>}
          {address && <Text style={[styles.address, font(address)]}>{toPrintable(address)}</Text>}
        </View>
        <View style={styles.titleBox}>
          <Text style={[styles.title, font(heading)]}>{toPrintable(heading)}</Text>
          <Text style={[styles.exam, font(data.examName)]}>{toPrintable(data.examName)}</Text>
        </View>
      </View>
      <View style={styles.body}>
        <View style={styles.photoBox}>
          {card.photoSrc ? <Image style={styles.photo} src={card.photoSrc} /> : <Text style={[styles.noPhoto, font(label('noPhoto', lang))]}>{label('noPhoto', lang)}</Text>}
        </View>
        <View style={styles.details}>
          <Text style={[styles.name, font(card.name)]}>{toPrintable(card.name)}</Text>
          {rows.filter((r): r is [string, string] => !!r[1]).map(([k, v]) => (
            <View key={k} style={styles.row}>
              <Text style={[styles.label, font(k)]}>{k}</Text>
              <Text style={[styles.value, font(v)]}>{toPrintable(v)}</Text>
            </View>
          ))}
        </View>
      </View>
      <View style={styles.table}>
        <View style={styles.tr}>
          <Text style={[styles.th, styles.colDate, font(label('date', lang))]}>{label('date', lang)}</Text>
          <Text style={[styles.th, styles.colSubject, font(label('subject', lang))]}>{label('subject', lang)}</Text>
          <Text style={[styles.th, styles.colTime, font(label('time', lang))]}>{label('time', lang)}</Text>
        </View>
        {data.papers.map((p, i) => {
          const date = p.date ? formatDate(p.date, dateFormat, lang) : label('toBeAnnounced', lang);
          return (
            <View key={i} style={styles.tr}>
              <Text style={[styles.td, styles.colDate, font(date)]}>{date}</Text>
              <Text style={[styles.td, styles.colSubject, font(p.subject)]}>{toPrintable(p.subject)}</Text>
              <Text style={[styles.td, styles.colTime]}>{time(p)}</Text>
            </View>
          );
        })}
      </View>
      <View style={styles.footer}>
        <View style={styles.instructions}>
          {instructions.map((line, i) => <Text key={i} style={[styles.instruction, font(line)]}>{`${i + 1}. ${toPrintable(line)}`}</Text>)}
        </View>
        {card.verifyUrl && (
          <View style={styles.check}>
            <VerifyQr url={card.verifyUrl} size={64} lang={lang} />
            {card.cardNumber && <Text style={[styles.instruction, font(label('cardNumber', lang))]}>{`${label('cardNumber', lang)} ${card.cardNumber}`}</Text>}
          </View>
        )}
        <View style={styles.signature}>
          {signature && <Image style={styles.signatureImage} src={signature} />}
          <View style={styles.signatureLine} />
          <Text style={[styles.signatory, font(signatory)]}>{toPrintable(signatory)}</Text>
        </View>
      </View>
    </View>
  );
}

export const AdmitCardPdf: React.FC<Props> = (props) => {
  const { data, template } = props;
  const lang = resolveLabelLanguages(template.labelLanguages)[0];
  const title = `${titleOf(template, lang)} – ${data.examName}`;
  const perPage = data.papers.length <= ADMIT_CARD_PAPERS_PER_HALF_PAGE ? 2 : 1;
  const pages: AdmitCardData[][] = [];
  for (let i = 0; i < data.cards.length; i += perPage) pages.push(data.cards.slice(i, i + perPage));
  return (
    <Document title={title} subject={title}>
      {pages.map((cards, p) => (
        <RpdfPage key={p} size="A4" style={styles.page}>
          {cards.map((card, c) => <Card key={c} card={card} lang={lang} half={perPage === 2} {...props} />)}
        </RpdfPage>
      ))}
    </Document>
  );
};

/** Renders the admit cards to a PDF buffer, so services need no React or @react-pdf import of their own. */
export function renderAdmitCardPdf(props: Props): Promise<Buffer> {
  return renderToBuffer(<AdmitCardPdf {...props} />);
}
