/**
 * `<InvigilationRosterPdf>` — an exam invigilation duty roster (#1782): one
 * table of sittings (date, time, room, invigilators) and a duty count per
 * staff member, so the load can be checked at a glance. Dates print as B.S.
 * unless the template prints gregorian dates.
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

export interface InvigilationDuty {
  /** YYYY-MM-DD */
  date: string;
  startTime?: string;
  endTime?: string;
  room: string;
  invigilators: string[];
}

export interface InvigilationRosterDocumentData {
  examName: string;
  duties: InvigilationDuty[];
  /** Duty count per staff member, in print order. */
  load: Array<{ name: string; duties: number }>;
}

const styles = StyleSheet.create({
  page: { paddingVertical: 28, paddingHorizontal: 32 },
  heading: { fontSize: 11, fontWeight: 'bold', marginTop: 4, color: DEFAULT_COLORS.text },
  sub: { fontSize: 9, color: DEFAULT_COLORS.textMuted, marginTop: 2, marginBottom: 10 },
  section: { fontSize: 10, fontWeight: 'bold', marginTop: 14, marginBottom: 4, color: DEFAULT_COLORS.text },
  tr: { flexDirection: 'row', borderBottomWidth: 0.5, borderColor: DEFAULT_COLORS.border, paddingVertical: 3 },
  head: { borderBottomWidth: 1, borderColor: DEFAULT_COLORS.borderStrong },
  th: { fontSize: 8.5, fontWeight: 'bold', color: DEFAULT_COLORS.textMuted },
  td: { fontSize: 9, color: DEFAULT_COLORS.text },
  colDate: { width: 90, paddingRight: 8 },
  colTime: { width: 80, paddingRight: 8 },
  colRoom: { width: 100, paddingRight: 8 },
  colNames: { flex: 1 },
  colName: { flex: 1 },
  colCount: { width: 70 },
  footer: { position: 'absolute', bottom: 16, left: 32, right: 32, fontSize: 7.5, color: DEFAULT_COLORS.textMuted, textAlign: 'right' },
});

const label = (key: string, lang: Lang) => t('invigilation', key, lang);
const font = (text: string) => ({ fontFamily: pickFontFamily(text) });

type Props = DocumentComponentProps<InvigilationRosterDocumentData, PdfTemplateConfig>;

const ROOMS_PER_BLOCK = 20;

/** Consecutive duties of one date and time. */
function sittings(duties: InvigilationDuty[]): InvigilationDuty[][] {
  const out: InvigilationDuty[][] = [];
  for (const d of duties) {
    const last = out[out.length - 1];
    if (last && last[0].date === d.date && last[0].startTime === d.startTime && last[0].endTime === d.endTime) last.push(d);
    else out.push([d]);
  }
  return out;
}

export const InvigilationRosterPdf: React.FC<Props> = ({ data, template, branding }) => {
  const lang = resolveLabelLanguages(template.labelLanguages)[0];
  const dateFormat = template.dateFormat === 'gregorian' ? 'gregorian' : 'bikram_sambat';
  const title = `${label('title', lang)} – ${data.examName}`;
  return (
    <Document title={title} subject={title}>
      <RpdfPage size="A4" style={styles.page} wrap>
        <BrandedHeader {...letterheadOf(branding, { ...template, header: { ...template.header, showSchoolName: true } })} />
        <Text style={[styles.heading, font(label('title', lang))]}>{label('title', lang)}</Text>
        <Text style={[styles.sub, font(data.examName)]}>{toPrintable(data.examName)}</Text>
        {/* The heading repeats only while this table runs, not over the duty counts. */}
        <View>
          <View style={[styles.tr, styles.head]} fixed>
            <Text style={[styles.th, styles.colDate, font(label('date', lang))]}>{label('date', lang)}</Text>
            <Text style={[styles.th, styles.colTime, font(label('time', lang))]}>{label('time', lang)}</Text>
            <Text style={[styles.th, styles.colRoom, font(label('room', lang))]}>{label('room', lang)}</Text>
            <Text style={[styles.th, styles.colNames, font(label('invigilators', lang))]}>{label('invigilators', lang)}</Text>
          </View>
          {sittings(data.duties).map((rooms) => (
            // A sitting stays on one page, under its date and time, unless it is taller than one.
            <View key={`${rooms[0].date}-${rooms[0].startTime ?? ''}-${rooms[0].room}`} wrap={rooms.length > ROOMS_PER_BLOCK}>
              {rooms.map((d, i) => {
                const time = [d.startTime, d.endTime].filter(Boolean).join('–');
                const names = d.invigilators.join(', ');
                return (
                  <View key={d.room} style={styles.tr} wrap={false}>
                    <Text style={[styles.td, styles.colDate, font(formatDate(d.date, dateFormat, lang))]}>{i === 0 ? formatDate(d.date, dateFormat, lang) : ''}</Text>
                    <Text style={[styles.td, styles.colTime, font(time)]}>{i === 0 ? time : ''}</Text>
                    <Text style={[styles.td, styles.colRoom, font(d.room)]}>{toPrintable(d.room)}</Text>
                    <Text style={[styles.td, styles.colNames, font(names)]}>{toPrintable(names)}</Text>
                  </View>
                );
              })}
            </View>
          ))}
        </View>
        <Text style={[styles.section, font(label('load', lang))]} minPresenceAhead={40}>{label('load', lang)}</Text>
        <View style={[styles.tr, styles.head]}>
          <Text style={[styles.th, styles.colName, font(label('name', lang))]}>{label('name', lang)}</Text>
          <Text style={[styles.th, styles.colCount, font(label('duties', lang))]}>{label('duties', lang)}</Text>
        </View>
        {data.load.map((l) => (
          <View key={l.name} style={styles.tr} wrap={false}>
            <Text style={[styles.td, styles.colName, font(l.name)]}>{toPrintable(l.name)}</Text>
            <Text style={[styles.td, styles.colCount, font(String(l.duties))]}>{String(l.duties)}</Text>
          </View>
        ))}
        <Text style={styles.footer} fixed render={({ pageNumber, totalPages }) => `${pageNumber} / ${totalPages}`} />
      </RpdfPage>
    </Document>
  );
};

/** Renders the roster to a PDF buffer, so services need no React or @react-pdf import of their own. */
export function renderInvigilationRosterPdf(props: Props): Promise<Buffer> {
  return renderToBuffer(<InvigilationRosterPdf {...props} />);
}
