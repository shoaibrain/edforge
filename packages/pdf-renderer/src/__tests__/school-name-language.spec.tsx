/** A Nepali paper names the school in Nepali when the school has given that name. */

import * as React from 'react';
import { IdCardPdf } from '../documents/IdCardPdf';
import { AdmitCardPdf } from '../documents/AdmitCardPdf';
import { SeatPlanPdf } from '../documents/SeatPlanPdf';
import { InvigilationRosterPdf } from '../documents/InvigilationRosterPdf';
import { InvoicePdf } from '../documents/InvoicePdf';
import { ReceiptPdf } from '../documents/ReceiptPdf';
import { StatementPdf } from '../documents/StatementPdf';
import { invoiceDescriptor } from '../descriptors/invoice';
import { receiptDescriptor } from '../descriptors/receipt';
import { statementDescriptor } from '../descriptors/statement';
import { registerFonts } from '../core/fonts';
import { drawnTexts } from './helpers/layout';

const english = 'Alder Ridge School';
const nepali = 'एल्डर रिज विद्यालय';
const settings = {
  defaultLocale: 'en-US' as const,
  defaultCurrency: 'USD' as const,
  defaultCalendarSystem: 'gregorian' as const,
  defaultTimeZone: 'America/New_York',
};
const base: any = {
  pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 },
  dateFormat: 'gregorian', numberFormat: 'western', currencyDisplay: 'iso-code',
  header: { showLogo: false, showSchoolName: false, showSchoolAddress: false, showContact: false },
  footer: { showPageNumbers: false, showSignatureLine: true },
};

beforeAll(() => registerFonts());

type Make = (lang: 'en' | 'ne', schoolNameNe?: string) => React.ReactElement;
const branding = (schoolNameNe?: string) => ({ schoolName: english, schoolNameNe });
const template = (lang: 'en' | 'ne', own: object = base): any => ({ ...own, labelLanguages: [lang] });
const money = (own: any, lang: 'en' | 'ne') => ({
  ...template(lang, own),
  header: base.header,
  footer: { ...own.footer, showSignatureLine: true, footerText: '' },
});

const papers: Record<string, Make> = {
  'ID card': (lang, ne) => (
    <IdCardPdf data={{ layout: 'single', cards: [{ name: 'Maya Chen' }] }} template={template(lang)} branding={branding(ne)} settings={settings} />
  ),
  'exam card': (lang, ne) => (
    <AdmitCardPdf data={{ examName: 'Final', cards: [{ name: 'Maya Chen' }], papers: [] } as any} template={template(lang)} branding={branding(ne)} settings={settings} />
  ),
  'seat plan': (lang, ne) => (
    <SeatPlanPdf data={{ examName: 'Final', rooms: [] }} template={template(lang)} branding={branding(ne)} settings={settings} />
  ),
  'invigilation roster': (lang, ne) => (
    <InvigilationRosterPdf data={{ examName: 'Final', duties: [], load: [] }} template={template(lang)} branding={branding(ne)} settings={settings} />
  ),
  invoice: (lang, ne) => (
    <InvoicePdf data={invoiceDescriptor.sampleData('GENERIC', 'en-US')} template={money(invoiceDescriptor.defaults('GENERIC', 'en-US'), lang)} branding={branding(ne)} settings={settings} />
  ),
  receipt: (lang, ne) => (
    <ReceiptPdf data={receiptDescriptor.sampleData('GENERIC', 'en-US')} template={money(receiptDescriptor.defaults('GENERIC', 'en-US'), lang)} branding={branding(ne)} settings={settings} />
  ),
  statement: (lang, ne) => (
    <StatementPdf data={statementDescriptor.sampleData('GENERIC', 'en-US')} template={money(statementDescriptor.defaults('GENERIC', 'en-US'), lang)} branding={branding(ne)} settings={settings} />
  ),
};

const textOf = async (paper: React.ReactElement) => (await drawnTexts(paper)).map((t) => t.text).join('\n');

describe.each(Object.entries(papers))('the school name on the %s', (_name, paper) => {
  it('is the Nepali one on a Nepali paper', async () => {
    const text = await textOf(paper('ne', nepali));
    expect(text).toContain(nepali);
    expect(text).not.toContain(english);
  });

  it('stays English on an English paper, and when no Nepali name is given', async () => {
    expect(await textOf(paper('en', nepali))).toContain(english);
    expect(await textOf(paper('ne'))).toContain(english);
  });
});
