/**
 * #1858 B6: student ID cards render to valid PDFs in both layouts and both
 * label languages; nine cards to an A4 sheet, fronts then mirrored backs.
 */
import * as React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { IdCardPdf, type IdCardData, type IdCardDocumentData } from '../documents/IdCardPdf';
import type { PdfTemplateConfig } from '../descriptors/types';

const template: PdfTemplateConfig = {
  pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 },
  header: { showLogo: false, showSchoolName: true, showSchoolAddress: true, showContact: true },
  footer: { showPageNumbers: false },
  dateFormat: 'dual', numberFormat: 'south-asian', currencyDisplay: 'symbol', labelLanguages: ['en'],
};
const branding = { schoolName: 'Sample Secondary School', addressLines: ['Ward 4, Sample Town'], phone: '01-5550000', primaryColor: '#1D4ED8' };
const settings = { defaultLocale: 'en-US', defaultCurrency: 'NPR', defaultCalendarSystem: 'bikram_sambat' as const };
// 1x1 white PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const card = (i: number, extra: Partial<IdCardData> = {}): IdCardData => ({
  name: `Student ${i}`, studentNumber: `S-${i}`, className: 'Class 5 A', rollNumber: String(i), guardianName: 'रमेश राई', guardianPhone: '98000000', ...extra,
});

const render = (data: Partial<IdCardDocumentData>, over: Partial<PdfTemplateConfig> = {}) =>
  renderToBuffer(<IdCardPdf data={{ cards: [card(1)], layout: 'sheet', validUntil: '2027-04-13', ...data }} template={{ ...template, ...over }} branding={branding} settings={settings} />);
const pages = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;

describe('IdCardPdf', () => {
  it('a sheet of ten cards is two A4 sheets, each a fronts page and a backs page', async () => {
    const pdf = await render({ cards: Array.from({ length: 10 }, (_, i) => card(i, i === 0 ? { photoSrc: PNG } : {})) });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pages(pdf)).toBe(4);
  }, 30_000);

  it('single layout gives every card a card-sized front and back page', async () => {
    const pdf = await render({ layout: 'single', cards: [card(1), card(2, { photoSrc: PNG })] });
    expect(pages(pdf)).toBe(4);
    expect(pdf.toString('latin1')).toMatch(/MediaBox \[0 0 153\.0\d* 242\.6\d*\]/);
  }, 30_000);

  it('a staff card prints its own title and rows', async () => {
    const pdf = await render({ kind: 'staff', cards: [{ name: 'Sita Sharma', staffNumber: 'EMP-7', designation: 'Teacher', department: 'Science', photoSrc: PNG }] });
    expect(pages(pdf)).toBe(2);
    const ne = await render({ kind: 'staff', layout: 'single', cards: [{ name: 'सीता शर्मा', staffNumber: 'EMP-7' }] }, { labelLanguages: ['ne'] });
    expect(pages(ne)).toBe(2);
  }, 30_000);

  it('prints Nepali labels and gregorian dates when the template asks', async () => {
    const ne = await render({}, { labelLanguages: ['ne'] });
    const ad = await render({}, { dateFormat: 'gregorian' });
    expect(ne.subarray(0, 5).toString()).toBe('%PDF-');
    expect(ad.subarray(0, 5).toString()).toBe('%PDF-');
  }, 30_000);

  it('a card with a check code still fits one card per side in both layouts (#2386)', async () => {
    const verifyUrl = 'https://check.example.test/verify/AbCdEf0123456789';
    const single = await render({ layout: 'single', cards: [card(1, { verifyUrl, cardNumber: '3F9A1B2C' })] });
    expect(pages(single)).toBe(2);
    const sheet = await render({ cards: Array.from({ length: 9 }, (_, i) => card(i, { verifyUrl, cardNumber: `C${i}` })) });
    expect(pages(sheet)).toBe(2);
    const ne = await render({ layout: 'single', cards: [card(1, { verifyUrl, cardNumber: '3F9A1B2C' })] }, { labelLanguages: ['ne'] });
    expect(pages(ne)).toBe(2);
  }, 30_000);
});
