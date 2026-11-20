/**
 * ACAD-3.B05: the class list renders to a valid PDF on the letterhead chrome,
 * with BS and AD dates, optional columns, Devanagari names and many pages.
 */
import * as React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { ClassListPdf, type ClassListTemplateConfig } from '../documents/ClassListPdf';
import { t } from '../core/i18n';

const template: ClassListTemplateConfig = {
  pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 },
  header: { showLogo: false, showSchoolName: true, showSchoolAddress: true, showContact: true },
  footer: { showPageNumbers: true },
  dateFormat: 'dual', numberFormat: 'south-asian', currencyDisplay: 'symbol', labelLanguages: ['en'],
  columns: { studentId: true, grade: true },
};
const branding = { schoolName: 'Sample Secondary School', addressLines: ['Ward 4, Sample Town'] };
const settings = { defaultLocale: 'en-US', defaultCurrency: 'NPR', defaultCalendarSystem: 'bikram_sambat' as const };

const render = (rows: Array<{ name: string; studentNumber?: string; grade?: string }>, over: Partial<ClassListTemplateConfig> = {}) =>
  renderToBuffer(
    <ClassListPdf
      data={{ classroomName: '6A', courseName: 'Science 6', academicYear: '2083', teacherName: 'Sita Rai', printedOn: '2026-11-20', rows }}
      template={{ ...template, ...over }}
      branding={branding}
      settings={settings}
    />,
  );

const isPdf = (b: Buffer) => b.length > 500 && b.subarray(0, 5).toString() === '%PDF-';

describe('ClassListPdf (ACAD-3.B05)', () => {
  it('renders a class list with every column and a dual date', async () => {
    expect(isPdf(await render([{ name: 'Asha Rai', studentNumber: 'S-001', grade: '6' }, { name: 'रमेश थापा', studentNumber: 'S-002', grade: '6' }]))).toBe(true);
  }, 30_000);

  it('renders without the optional columns, in Nepali labels, and with nobody', async () => {
    expect(isPdf(await render([], { columns: { studentId: false, grade: false }, labelLanguages: ['ne'], dateFormat: 'gregorian' }))).toBe(true);
  }, 30_000);

  it('breaks a long roster across pages', async () => {
    const short = await render([{ name: 'One' }]);
    const long = await render(Array.from({ length: 120 }, (_, i) => ({ name: `Student ${i + 1}`, studentNumber: `S-${i + 1}`, grade: '6' })));
    expect(isPdf(long)).toBe(true);
    expect(long.length).toBeGreaterThan(short.length);
  }, 30_000);

  it('has every label in both languages', () => {
    for (const key of ['title', 'academicYear', 'teacher', 'students', 'printed', 'no', 'name', 'studentId', 'grade', 'nobody']) {
      expect(t('classList', key, 'en')).not.toBe(key);
      expect(t('classList', key, 'ne')).not.toBe(key);
    }
  });
});
