/** #1782: the seat plan renders a summary page and one table per room, running onto more pages for a large room. */
import * as React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { SeatPlanPdf, roomClasses, type SeatPlanDocumentData, type SeatPlanRoom } from '../documents/SeatPlanPdf';
import type { PdfTemplateConfig } from '../descriptors/types';

const template: PdfTemplateConfig = {
  pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 },
  header: { showLogo: false, showSchoolName: true, showSchoolAddress: true, showContact: true },
  footer: { showPageNumbers: false },
  dateFormat: 'dual', numberFormat: 'south-asian', currencyDisplay: 'symbol', labelLanguages: ['en'],
};
const branding = { schoolName: 'Sample Secondary School', addressLines: ['Ward 4, Sample Town'] };
const settings = { defaultLocale: 'en-US', defaultCurrency: 'NPR', defaultCalendarSystem: 'bikram_sambat' as const };
const room = (name: string, n: number): SeatPlanRoom => ({
  room: name,
  seats: Array.from({ length: n }, (_, i) => ({ seat: i + 1, name: `Student ${i + 1}`, studentNumber: `S-${i + 1}`, className: i % 2 ? '6' : '5' })),
});
const render = (data: Partial<SeatPlanDocumentData>, over: Partial<PdfTemplateConfig> = {}) =>
  renderToBuffer(<SeatPlanPdf data={{ examName: 'Third Term Exam', date: '2026-12-20', rooms: [room('101', 10)], ...data }} template={{ ...template, ...over }} branding={branding} settings={settings} />);
const pages = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;

describe('SeatPlanPdf', () => {
  it('a summary page, then a page per small room and more for a large one (about 40 seats a page)', async () => {
    const pdf = await render({ rooms: [room('101', 10), room('Hall', 80)] });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pages(pdf)).toBe(5);
  }, 30_000);

  it('prints Nepali labels and a whole-exam plan without a date', async () => {
    expect(pages(await render({ date: undefined }, { labelLanguages: ['ne'] }))).toBe(2);
  }, 30_000);

  it('roomClasses counts each class in seat order', () => {
    expect(roomClasses(room('101', 5))).toEqual([{ className: '5', count: 3 }, { className: '6', count: 2 }]);
  });
});
