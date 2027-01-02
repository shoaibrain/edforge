/** A statement and a credit note print their check code when given one, on every page. */

import * as React from 'react';
import { CreditNotePdf, type CreditNoteDocumentData } from '../documents/CreditNotePdf';
import { StatementPdf } from '../documents/StatementPdf';
import { receiptDescriptor } from '../descriptors/receipt';
import { statementDescriptor } from '../descriptors/statement';
import { registerFonts } from '../core/fonts';
import { drawnTexts, type DrawnText } from './helpers/layout';

const branding = { schoolName: 'Alder Ridge School', addressLines: ['14 Ridge Road', 'Millbrook, NY'] };
const settings = {
  defaultLocale: 'en-US' as const,
  defaultCurrency: 'USD' as const,
  defaultCalendarSystem: 'gregorian' as const,
  defaultTimeZone: 'America/New_York',
};
const check = { url: 'https://check.example.test/verify/AbCdEf0123456789' };

const creditNote: CreditNoteDocumentData = {
  reference: 'CN-TEST-0001',
  date: '2026-11-18',
  studentName: 'Maya Chen',
  reason: 'scholarship',
  amount: 500,
  remainingAmount: 0,
  applications: [{ invoiceNumber: 'INV-TEST-0001', date: '2026-11-18', amount: 500 }],
  currency: 'USD',
};

const statement = () => statementDescriptor.sampleData('GENERIC', 'en-US');

const longStatement = () => {
  const data = statement();
  return { ...data, lines: Array.from({ length: 90 }, (_, i) => ({ ...data.lines[0], description: `Fee line ${i + 1}` })) };
};

const drawStatement = (data: ReturnType<typeof statement>) =>
  drawnTexts(
    <StatementPdf data={data} template={statementDescriptor.defaults('GENERIC', 'en-US')} branding={branding} settings={settings} />,
  );

const drawCreditNote = (data: CreditNoteDocumentData) =>
  drawnTexts(
    <CreditNotePdf data={data} template={receiptDescriptor.defaults('GENERIC', 'en-US')} branding={branding} settings={settings} />,
  );

const pagesWith = (texts: DrawnText[], words: string) => texts.filter((t) => t.text.includes(words)).map((t) => t.page);
const lastPage = (texts: DrawnText[]) => Math.max(...texts.map((t) => t.page));

beforeAll(() => registerFonts());

it('a statement prints the foot on every page, with no barcode number', async () => {
  const texts = await drawStatement({ ...longStatement(), check });
  const pages = Array.from({ length: lastPage(texts) }, (_, i) => i + 1);
  expect(pages.length).toBeGreaterThan(1);
  expect(pagesWith(texts, 'Scan to check')).toEqual(pages);
  expect(texts.filter((t) => t.text === statement().accountId)).toHaveLength(1);
});

it('a statement without a code prints no foot', async () => {
  expect(pagesWith(await drawStatement(statement()), 'Scan to check')).toEqual([]);
});

it('a credit note prints the foot with its number as the barcode', async () => {
  const texts = await drawCreditNote({ ...creditNote, check });
  expect(pagesWith(texts, 'Scan to check')).toEqual([1]);
  expect(texts.filter((t) => t.text === 'CN-TEST-0001').length).toBeGreaterThan(1);
});

it('a credit note without a code prints no foot', async () => {
  expect(pagesWith(await drawCreditNote(creditNote), 'Scan to check')).toEqual([]);
});
