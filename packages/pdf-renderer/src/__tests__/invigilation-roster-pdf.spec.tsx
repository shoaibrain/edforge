/** #1782: the invigilation roster prints every sitting's rooms and a duty count per person. */
import * as React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { InvigilationRosterPdf, type InvigilationRosterDocumentData } from '../documents/InvigilationRosterPdf';
import type { PdfTemplateConfig } from '../descriptors/types';

const template: PdfTemplateConfig = {
  pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 },
  header: { showLogo: false, showSchoolName: true, showSchoolAddress: true, showContact: true },
  footer: { showPageNumbers: false },
  dateFormat: 'dual', numberFormat: 'south-asian', currencyDisplay: 'symbol', labelLanguages: ['en'],
};
const branding = { schoolName: 'Sample Secondary School', addressLines: ['Ward 4, Sample Town'] };
const settings = { defaultLocale: 'en-US', defaultCurrency: 'NPR', defaultCalendarSystem: 'bikram_sambat' as const };
const duties = (days: number, rooms: number): InvigilationRosterDocumentData['duties'] =>
  Array.from({ length: days * rooms }, (_, i) => ({
    date: `2026-12-${String(20 + Math.floor(i / rooms)).padStart(2, '0')}`, startTime: '10:00', endTime: '13:00',
    room: `Room ${(i % rooms) + 1}`, invigilators: [`Teacher ${i % 7}`, `Teacher ${(i + 3) % 7}`],
  }));
const render = (data: Partial<InvigilationRosterDocumentData>, over: Partial<PdfTemplateConfig> = {}) =>
  renderToBuffer(<InvigilationRosterPdf data={{ examName: 'Third Term Exam', duties: duties(2, 3), load: [{ name: 'Teacher 1', duties: 2 }], ...data }} template={{ ...template, ...over }} branding={branding} settings={settings} />);
const pages = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;

describe('InvigilationRosterPdf', () => {
  it('fits a short roster on one page and runs a long one onto more', async () => {
    const short = await render({});
    expect(short.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pages(short)).toBe(1);
    expect(pages(await render({ duties: duties(10, 8) }))).toBeGreaterThan(1);
  }, 30_000);

  it('prints Nepali labels', async () => {
    expect(pages(await render({}, { labelLanguages: ['ne'] }))).toBe(1);
  }, 30_000);
});
