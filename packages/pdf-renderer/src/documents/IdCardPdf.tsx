/**
 * `<IdCardPdf>` — student and staff ID cards (#1858 B6, #1777) in the CR80 size
 * (54 x 85.6 mm, portrait), front and back. `sheet` lays nine cards on an A4
 * page with crop gaps, fronts on one page and backs on the next, the backs
 * mirrored left to right so a long-edge duplex print lines up; `single`
 * prints each card on its own card-sized pages. Dates print as B.S. unless
 * the template prints gregorian dates.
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

const MM = 72 / 25.4;
export const CARD_WIDTH_PT = 54 * MM;
export const CARD_HEIGHT_PT = 85.6 * MM;
export const CARDS_PER_SHEET = 9;
const SHEET_COLUMNS = 3;
const GAP_PT = 4 * MM;

export interface IdCardData {
  name: string;
  studentNumber?: string;
  className?: string;
  rollNumber?: string;
  /** Staff cards. */
  staffNumber?: string;
  designation?: string;
  department?: string;
  guardianName?: string;
  guardianPhone?: string;
  /** JPEG or PNG bytes, or a URL; a placeholder box when absent. */
  photoSrc?: ImageSource;
  /** #2386 — the public check address; the back prints its QR code and the card number. */
  verifyUrl?: string;
  cardNumber?: string;
}

export interface IdCardDocumentData {
  /** Default `student`. */
  kind?: 'student' | 'staff';
  cards: IdCardData[];
  layout: 'sheet' | 'single';
  /** YYYY-MM-DD; printed as "Valid until". */
  validUntil?: string;
  signatoryTitle?: string;
}

const styles = StyleSheet.create({
  card: { width: CARD_WIDTH_PT, height: CARD_HEIGHT_PT, borderWidth: 0.5, borderColor: DEFAULT_COLORS.border, borderRadius: 6, overflow: 'hidden', backgroundColor: '#FFFFFF' },
  band: { paddingVertical: 5, paddingHorizontal: 6, alignItems: 'center', flexShrink: 0 },
  logo: { width: 22, height: 22, objectFit: 'contain', marginBottom: 2 },
  school: { fontSize: 7.5, fontWeight: 'bold', color: '#FFFFFF', textAlign: 'center' },
  kind: { fontSize: 6, color: '#FFFFFF', marginTop: 1 },
  photoBox: { width: 72, flexGrow: 1, flexBasis: 0, maxHeight: 96, minHeight: 48, alignSelf: 'center', marginTop: 6, borderWidth: 0.5, borderColor: DEFAULT_COLORS.border, alignItems: 'center', justifyContent: 'center' },
  photo: { width: 72, height: '100%', objectFit: 'cover' },
  noPhoto: { fontSize: 6, color: DEFAULT_COLORS.textMuted },
  name: { fontSize: 8.5, fontWeight: 'bold', textAlign: 'center', marginTop: 5, paddingHorizontal: 6, color: DEFAULT_COLORS.text, flexShrink: 0 },
  rows: { marginTop: 4, paddingHorizontal: 8, flexShrink: 0 },
  row: { flexDirection: 'row', marginTop: 1.5 },
  label: { width: 50, fontSize: 6.5, color: DEFAULT_COLORS.textMuted },
  value: { flex: 1, fontSize: 6.5, color: DEFAULT_COLORS.text },
  back: { padding: 8, flex: 1 },
  backTitle: { fontSize: 7, fontWeight: 'bold', marginBottom: 4, color: DEFAULT_COLORS.text },
  backText: { fontSize: 6.5, color: DEFAULT_COLORS.text, marginBottom: 2 },
  spacer: { flex: 1 },
  check: { alignItems: 'center' },
  signature: { alignItems: 'center', marginTop: 6 },
  signatureImage: { height: 18, objectFit: 'contain' },
  signatureLine: { borderTopWidth: 0.5, borderColor: DEFAULT_COLORS.borderStrong, width: 70, marginBottom: 1 },
  fill: { width: '100%', height: '100%', borderWidth: 0, borderRadius: 0 },
  sheetPage: { paddingTop: 20, alignItems: 'center' },
  sheetRow: { flexDirection: 'row', width: SHEET_COLUMNS * (CARD_WIDTH_PT + GAP_PT), marginBottom: GAP_PT },
  sheetCell: { width: CARD_WIDTH_PT, height: CARD_HEIGHT_PT, marginHorizontal: GAP_PT / 2 },
});

const label = (key: string, lang: Lang) => t('idCard', key, lang);
const cardTitle = (data: IdCardDocumentData, lang: Lang) => label(data.kind === 'staff' ? 'staffCard' : 'studentCard', lang);
const font = (text: string) => ({ fontFamily: pickFontFamily(text) });

type Props = DocumentComponentProps<IdCardDocumentData, PdfTemplateConfig>;

function Front({ card, data, template, branding, lang, fill }: { card: IdCardData; lang: Lang; fill?: boolean } & Props) {
  const color = template.brandingOverrides?.primaryColor ?? branding.primaryColor ?? DEFAULT_COLORS.primary;
  const logo = template.brandingOverrides?.logoSrc ?? branding.logoSrc;
  const school = schoolNameIn(branding, lang);
  const rows: Array<[string, string | undefined]> = [
    ...(data.kind === 'staff'
      ? [[label('staffNumber', lang), card.staffNumber], [label('designation', lang), card.designation], [label('department', lang), card.department]] as Array<[string, string | undefined]>
      : [[label('studentNumber', lang), card.studentNumber], [label('class', lang), card.className], [label('roll', lang), card.rollNumber]] as Array<[string, string | undefined]>),
    [label('validUntil', lang), data.validUntil && formatDate(data.validUntil, template.dateFormat === 'gregorian' ? 'gregorian' : 'bikram_sambat')],
  ];
  return (
    <View style={fill ? [styles.card, styles.fill] : styles.card} wrap={false}>
      <View style={[styles.band, { backgroundColor: color }]}>
        {logo && <Image style={styles.logo} src={logo} />}
        {school && <Text style={[styles.school, font(school)]}>{toPrintable(school)}</Text>}
        <Text style={[styles.kind, font(cardTitle(data, lang))]}>{cardTitle(data, lang)}</Text>
      </View>
      <View style={styles.photoBox}>
        {card.photoSrc ? <Image style={styles.photo} src={card.photoSrc} /> : <Text style={[styles.noPhoto, font(label('noPhoto', lang))]}>{label('noPhoto', lang)}</Text>}
      </View>
      <Text style={[styles.name, font(card.name)]}>{toPrintable(card.name)}</Text>
      <View style={styles.rows}>
        {rows.filter((r): r is [string, string] => !!r[1]).map(([k, v]) => (
          <View key={k} style={styles.row}>
            <Text style={[styles.label, font(k)]}>{k}</Text>
            <Text style={[styles.value, font(v)]}>{toPrintable(v)}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}

function Back({ card, data, template, branding, lang, fill }: { card: IdCardData; lang: Lang; fill?: boolean } & Props) {
  const address = template.brandingOverrides?.addressLines ?? branding.addressLines ?? [];
  const signature = template.brandingOverrides?.principalSignatureSrc ?? principalSignatureOf(branding);
  const guardian = [card.guardianName, card.guardianPhone].filter(Boolean).join(', ');
  const signatory = data.signatoryTitle ?? label('principal', lang);
  const school = schoolNameIn(branding, lang);
  return (
    <View style={fill ? [styles.card, styles.fill] : styles.card} wrap={false}>
      <View style={styles.back}>
        {guardian && (
          <>
            <Text style={[styles.backTitle, font(label('guardian', lang))]}>{label('guardian', lang)}</Text>
            <Text style={[styles.backText, font(guardian)]}>{toPrintable(guardian)}</Text>
          </>
        )}
        <Text style={[styles.backTitle, { marginTop: 6 }, font(label('ifFound', lang))]}>{label('ifFound', lang)}</Text>
        {school && <Text style={[styles.backText, font(school)]}>{toPrintable(school)}</Text>}
        {address.map((line) => <Text key={line} style={[styles.backText, font(line)]}>{toPrintable(line)}</Text>)}
        {branding.phone && <Text style={[styles.backText, font(branding.phone)]}>{toPrintable(branding.phone)}</Text>}
        <View style={styles.spacer} />
        {card.verifyUrl && (
          <View style={styles.check}>
            <VerifyQr url={card.verifyUrl} size={40} lang={lang} />
            {card.cardNumber && <Text style={[styles.backText, font(label('cardNumber', lang))]}>{`${label('cardNumber', lang)} ${card.cardNumber}`}</Text>}
          </View>
        )}
        <View style={styles.signature}>
          {signature && <Image style={styles.signatureImage} src={signature} />}
          <View style={styles.signatureLine} />
          <Text style={[styles.backText, font(signatory)]}>{toPrintable(signatory)}</Text>
        </View>
      </View>
    </View>
  );
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const padRow = (row: IdCardData[]): Array<IdCardData | undefined> => [...row, ...Array<undefined>(SHEET_COLUMNS - row.length).fill(undefined)];

export const IdCardPdf: React.FC<Props> = (props) => {
  const { data, template } = props;
  const lang = resolveLabelLanguages(template.labelLanguages)[0];
  const title = cardTitle(data, lang);
  if (data.layout === 'single') {
    return (
      <Document title={title} subject={title}>
        {data.cards.flatMap((card, i) => [
          <RpdfPage key={`f${i}`} size={[CARD_WIDTH_PT, CARD_HEIGHT_PT]} wrap={false}><Front card={card} lang={lang} fill {...props} /></RpdfPage>,
          <RpdfPage key={`b${i}`} size={[CARD_WIDTH_PT, CARD_HEIGHT_PT]} wrap={false}><Back card={card} lang={lang} fill {...props} /></RpdfPage>,
        ])}
      </Document>
    );
  }
  const sheets = chunk(data.cards, CARDS_PER_SHEET);
  return (
    <Document title={title} subject={title}>
      {sheets.flatMap((sheet, s) => {
        const rows = chunk(sheet, SHEET_COLUMNS);
        return [
          <RpdfPage key={`f${s}`} size="A4" style={styles.sheetPage}>
            {rows.map((row, r) => (
              <View key={r} style={styles.sheetRow}>
                {padRow(row).map((card, c) => <View key={c} style={styles.sheetCell}>{card && <Front card={card} lang={lang} {...props} />}</View>)}
              </View>
            ))}
          </RpdfPage>,
          <RpdfPage key={`b${s}`} size="A4" style={styles.sheetPage}>
            {rows.map((row, r) => {
              const cells = padRow(row).reverse();
              return (
                <View key={r} style={styles.sheetRow}>
                  {cells.map((card, c) => <View key={c} style={styles.sheetCell}>{card && <Back card={card} lang={lang} {...props} />}</View>)}
                </View>
              );
            })}
          </RpdfPage>,
        ];
      })}
    </Document>
  );
};

/** Renders the cards to a PDF buffer, so services need no React or @react-pdf import of their own. */
export function renderIdCardPdf(props: Props): Promise<Buffer> {
  return renderToBuffer(<IdCardPdf {...props} />);
}
