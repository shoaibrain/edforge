/**
 * `<SeatPlanPdf>` — an exam seat plan (#1782): a first page for the notice
 * board listing each room and how many students of each class sit there,
 * then one table per room (seat, student ID, name, class) that runs onto
 * more pages when the room is large. Dates print as B.S. unless the
 * template prints gregorian dates.
 */

import * as React from 'react';
import { Page as RpdfPage, View, Text, StyleSheet, renderToBuffer } from '@react-pdf/renderer';
import { Document } from '../primitives/Document';
import { resolveLabelLanguages, t, type Lang } from '../core/i18n';
import { letterheadOf } from '../core/school-paper';
import { BrandedHeader } from '../primitives/BrandedHeader';
import { formatDate } from '../core/format';
import { pickFontFamily } from '../core/fonts';
import { toPrintable } from '../core/text';
import { DEFAULT_COLORS } from '../core/theme';
import type { DocumentComponentProps, PdfTemplateConfig } from '../descriptors/types';

export interface SeatPlanSeat {
  seat: number;
  name: string;
  studentNumber?: string;
  className: string;
}

export interface SeatPlanRoom {
  room: string;
  seats: SeatPlanSeat[];
}

export interface SeatPlanDocumentData {
  examName: string;
  /** YYYY-MM-DD: the sitting this plan is for; absent for the whole exam. */
  date?: string;
  rooms: SeatPlanRoom[];
}

const styles = StyleSheet.create({
  page: { paddingVertical: 28, paddingHorizontal: 32 },
  heading: { fontSize: 11, fontWeight: 'bold', marginTop: 4, color: DEFAULT_COLORS.text },
  sub: { fontSize: 9, color: DEFAULT_COLORS.textMuted, marginTop: 2, marginBottom: 10 },
  tr: { flexDirection: 'row', borderBottomWidth: 0.5, borderColor: DEFAULT_COLORS.border, paddingVertical: 3 },
  head: { borderBottomWidth: 1, borderColor: DEFAULT_COLORS.borderStrong },
  th: { fontSize: 8.5, fontWeight: 'bold', color: DEFAULT_COLORS.textMuted },
  td: { fontSize: 9, color: DEFAULT_COLORS.text },
  colSeat: { width: 50 },
  colNumber: { width: 120 },
  colName: { flex: 1 },
  colClass: { width: 90 },
  colRoom: { width: 120 },
  colCount: { width: 70 },
  footer: { position: 'absolute', bottom: 16, left: 32, right: 32, fontSize: 7.5, color: DEFAULT_COLORS.textMuted, textAlign: 'right' },
});

const label = (key: string, lang: Lang) => t('seatPlan', key, lang);
const font = (text: string) => ({ fontFamily: pickFontFamily(text) });

type Props = DocumentComponentProps<SeatPlanDocumentData, PdfTemplateConfig>;

/** Each class in the room with its count, in seat order of first appearance. */
export function roomClasses(room: SeatPlanRoom): Array<{ className: string; count: number }> {
  const counts = new Map<string, number>();
  for (const s of room.seats) counts.set(s.className, (counts.get(s.className) ?? 0) + 1);
  return [...counts.entries()].map(([className, count]) => ({ className, count }));
}

function Heading({ data, template, branding, lang, title }: Props & { lang: Lang; title: string }) {
  const dateFormat = template.dateFormat === 'gregorian' ? 'gregorian' : 'bikram_sambat';
  const sub = [data.examName, data.date && `${label('date', lang)}: ${formatDate(data.date, dateFormat, lang)}`].filter(Boolean).join(' · ');
  return (
    <View>
      <BrandedHeader {...letterheadOf(branding, { ...template, header: { ...template.header, showSchoolName: true } })} />
      <Text style={[styles.heading, font(title)]}>{toPrintable(title)}</Text>
      <Text style={[styles.sub, font(sub)]}>{toPrintable(sub)}</Text>
    </View>
  );
}

export const SeatPlanPdf: React.FC<Props> = (props) => {
  const { data, template } = props;
  const lang = resolveLabelLanguages(template.labelLanguages)[0];
  const title = `${label('title', lang)} – ${data.examName}`;
  return (
    <Document title={title} subject={title}>
      <RpdfPage size="A4" style={styles.page}>
        <Heading {...props} lang={lang} title={label('title', lang)} />
        <View style={[styles.tr, styles.head]}>
          <Text style={[styles.th, styles.colRoom, font(label('room', lang))]}>{label('room', lang)}</Text>
          <Text style={[styles.th, styles.colClass, font(label('class', lang))]}>{label('class', lang)}</Text>
          <Text style={[styles.th, styles.colCount, font(label('students', lang))]}>{label('students', lang)}</Text>
        </View>
        {data.rooms.flatMap((room) => roomClasses(room).map((c, i) => (
          <View key={`${room.room}-${c.className}`} style={styles.tr} wrap={false}>
            <Text style={[styles.td, styles.colRoom, font(room.room)]}>{i === 0 ? toPrintable(room.room) : ''}</Text>
            <Text style={[styles.td, styles.colClass, font(c.className)]}>{toPrintable(c.className)}</Text>
            <Text style={[styles.td, styles.colCount, font(String(c.count))]}>{String(c.count)}</Text>
          </View>
        )))}
      </RpdfPage>
      {data.rooms.map((room) => {
        const roomTitle = `${label('room', lang)} ${room.room}`;
        return (
          <RpdfPage key={room.room} size="A4" style={styles.page} wrap>
            <Heading {...props} lang={lang} title={roomTitle} />
            <View style={[styles.tr, styles.head]} fixed>
              <Text style={[styles.th, styles.colSeat, font(label('seat', lang))]}>{label('seat', lang)}</Text>
              <Text style={[styles.th, styles.colNumber, font(label('studentNumber', lang))]}>{label('studentNumber', lang)}</Text>
              <Text style={[styles.th, styles.colName, font(label('name', lang))]}>{label('name', lang)}</Text>
              <Text style={[styles.th, styles.colClass, font(label('class', lang))]}>{label('class', lang)}</Text>
            </View>
            {room.seats.map((s) => (
              <View key={s.seat} style={styles.tr} wrap={false}>
                <Text style={[styles.td, styles.colSeat, font(String(s.seat))]}>{String(s.seat)}</Text>
                <Text style={[styles.td, styles.colNumber, font(s.studentNumber ?? '')]}>{toPrintable(s.studentNumber ?? '')}</Text>
                <Text style={[styles.td, styles.colName, font(s.name)]}>{toPrintable(s.name)}</Text>
                <Text style={[styles.td, styles.colClass, font(s.className)]}>{toPrintable(s.className)}</Text>
              </View>
            ))}
            <Text style={[styles.footer, font(roomTitle)]} fixed render={({ pageNumber, totalPages }) => `${toPrintable(roomTitle)} · ${pageNumber} / ${totalPages}`} />
          </RpdfPage>
        );
      })}
    </Document>
  );
};

/** Renders the seat plan to a PDF buffer, so services need no React or @react-pdf import of their own. */
export function renderSeatPlanPdf(props: Props): Promise<Buffer> {
  return renderToBuffer(<SeatPlanPdf {...props} />);
}
