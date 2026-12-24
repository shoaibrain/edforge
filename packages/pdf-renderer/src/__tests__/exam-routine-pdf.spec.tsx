/** #2387: the exam routine renders on the letterhead, in both label languages, with undated papers. */
import * as React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { ExamRoutinePdf, type ExamRoutineDocumentData } from '../documents/ExamRoutinePdf';
import type { PdfTemplateConfig } from '../descriptors/types';

const template: PdfTemplateConfig = {
  pageSize: 'A4', orientation: 'landscape', margins: { top: 15, right: 15, bottom: 15, left: 15 },
  header: { showLogo: false, showSchoolName: true, showSchoolAddress: true, showContact: true },
  footer: { showPageNumbers: false },
  dateFormat: 'dual', numberFormat: 'south-asian', currencyDisplay: 'symbol', labelLanguages: ['en'],
};
const data: ExamRoutineDocumentData = {
  examName: 'Third Term Exam',
  grades: ['PG', '1', '2'],
  rows: [
    { date: '2026-12-20', startTime: '10:00', endTime: '13:00', subjects: ['', 'English', 'English'] },
    { subjects: ['Drawing', '', ''] },
  ],
};
const render = (over: Partial<PdfTemplateConfig> = {}) =>
  renderToBuffer(<ExamRoutinePdf data={data} template={{ ...template, ...over }} branding={{ schoolName: 'Sample School' }} settings={{ defaultLocale: 'en-US', defaultCurrency: '', defaultCalendarSystem: 'bikram_sambat' }} />);
const pages = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;

describe('ExamRoutinePdf', () => {
  it('prints one page with English or Nepali labels', async () => {
    const pdf = await render();
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pages(pdf)).toBe(1);
    expect(pages(await render({ labelLanguages: ['ne'], dateFormat: 'gregorian' }))).toBe(1);
  }, 30_000);
});
