/** #1782: admit cards render two to an A4 page, one when the paper list is long, in both label languages. */
import * as React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { AdmitCardPdf, ADMIT_CARD_PAPERS_PER_HALF_PAGE, type AdmitCardData, type AdmitCardDocumentData } from '../documents/AdmitCardPdf';
import type { PdfTemplateConfig } from '../descriptors/types';
import { registerFonts } from '../core/fonts';
import { drawnTexts } from './helpers/layout';

const template: PdfTemplateConfig = {
  pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 },
  header: { showLogo: false, showSchoolName: true, showSchoolAddress: true, showContact: true },
  footer: { showPageNumbers: false },
  dateFormat: 'dual', numberFormat: 'south-asian', currencyDisplay: 'symbol', labelLanguages: ['en'],
};
const branding = { schoolName: 'Sample Secondary School', addressLines: ['Ward 4, Sample Town'], phone: '01-5550000', primaryColor: '#1D4ED8' };
const settings = { defaultLocale: 'en-US', defaultCurrency: 'NPR', defaultCalendarSystem: 'bikram_sambat' as const };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const card = (i: number, extra: Partial<AdmitCardData> = {}): AdmitCardData => ({ name: `Student ${i}`, studentNumber: `S-${i}`, className: 'Class 5 A', rollNumber: String(i), ...extra });
const papers = (n: number) => Array.from({ length: n }, (_, i) => ({ subject: `Subject ${i + 1}`, date: `2026-12-${String(20 + (i % 9)).padStart(2, '0')}`, startTime: '10:00', endTime: '13:00' }));

const render = (data: Partial<AdmitCardDocumentData>, over: Partial<PdfTemplateConfig> = {}) =>
  renderToBuffer(<AdmitCardPdf data={{ examName: 'Third Term Exam', papers: papers(6), cards: [card(1)], ...data }} template={{ ...template, ...over }} branding={branding} settings={settings} />);
const pages = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;

describe('AdmitCardPdf', () => {
  it('five cards with a short paper list are three A4 pages', async () => {
    const pdf = await render({ cards: Array.from({ length: 5 }, (_, i) => card(i, i === 0 ? { photoSrc: PNG } : {})) });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pages(pdf)).toBe(3);
  }, 30_000);

  it('a long paper list gets a page per card, and an undated paper still prints', async () => {
    const long = [...papers(ADMIT_CARD_PAPERS_PER_HALF_PAGE), { subject: 'Computer (practical)' }];
    expect(pages(await render({ papers: long, cards: [card(1), card(2)] }))).toBe(2);
    expect(pages(await render({ papers: papers(ADMIT_CARD_PAPERS_PER_HALF_PAGE), cards: [card(1), card(2)] }))).toBe(1);
  }, 30_000);

  it('prints Nepali labels, gregorian dates and the school\'s own instructions', async () => {
    expect(pages(await render({ cards: [card(1, { name: 'सीता राई' })] }, { labelLanguages: ['ne'] }))).toBe(1);
    expect(pages(await render({ instructions: ['Wear the school uniform.'] }, { dateFormat: 'gregorian' }))).toBe(1);
  }, 30_000);

  it('cards with a check code keep two to a page at the half-page paper limit (#2386)', async () => {
    const verifyUrl = 'https://check.example.test/verify/AbCdEf0123456789';
    const withCode = [card(1, { verifyUrl, cardNumber: 'A1B2C3D4' }), card(2, { verifyUrl, cardNumber: 'E5F6A7B8' })];
    expect(pages(await render({ papers: papers(ADMIT_CARD_PAPERS_PER_HALF_PAGE), cards: withCode }))).toBe(1);
  }, 30_000);

  it('is titled "Testing ticket", or what the school calls it', async () => {
    registerFonts();
    const textOf = async (over: Partial<PdfTemplateConfig>) => (await drawnTexts(
      <AdmitCardPdf data={{ examName: 'Final', papers: papers(1), cards: [card(1)] }} template={{ ...template, ...over }} branding={branding} settings={settings} />,
    )).map((t) => t.text).join('\n');
    expect(await textOf({})).toContain('Testing ticket');
    const own = await textOf({ title: 'Admit Card' });
    expect(own).toContain('Admit Card');
    expect(own).not.toContain('Testing ticket');
  }, 30_000);
});
