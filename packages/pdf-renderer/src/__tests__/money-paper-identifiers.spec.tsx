/** What a money paper prints for a date or a reference a family cannot use. */

import * as React from 'react';
import { InvoicePdf } from '../documents/InvoicePdf';
import { StatementPdf } from '../documents/StatementPdf';
import { invoiceDescriptor } from '../descriptors/invoice';
import { statementDescriptor } from '../descriptors/statement';
import { formatDate } from '../core/format';
import { registerFonts } from '../core/fonts';
import { drawnTexts } from './helpers/layout';

const branding = { schoolName: 'Alder Ridge School', addressLines: ['14 Ridge Road', 'Millbrook, NY'] };
const settings = {
  defaultLocale: 'en-US' as const,
  defaultCurrency: 'USD' as const,
  defaultCalendarSystem: 'gregorian' as const,
  defaultTimeZone: 'America/New_York',
};
const statement = () => statementDescriptor.sampleData('GENERIC', 'en-US');
const drawStatement = async (data: ReturnType<typeof statement>) =>
  (
    await drawnTexts(
      <StatementPdf data={data} template={statementDescriptor.defaults('GENERIC', 'en-US')} branding={branding} settings={settings} />,
    )
  ).map((t) => t.text);

beforeAll(() => registerFonts());

it('prints a date outside the Bikram Sambat tables as Gregorian', () => {
  expect(formatDate('2095-05-15', 'dual')).toBe('2095-05-15');
  expect(formatDate('2095-05-15', 'bikram_sambat')).toBe('2095-05-15');
});

it('still draws an invoice whose dates are outside those tables', async () => {
  const data = { ...invoiceDescriptor.sampleData('PABSON', 'ne-NP'), issuedDate: '2095-04-15', dueDate: '2095-05-15' };
  const texts = await drawnTexts(
    <InvoicePdf data={data} template={invoiceDescriptor.defaults('PABSON', 'ne-NP')} branding={branding} settings={settings} />,
  );
  expect(texts.some((t) => t.text.includes('2095-05-15'))).toBe(true);
});

it('a statement names the student by student ID, not by the account record', async () => {
  const texts = await drawStatement({ ...statement(), accountId: 'f6defe2b-14df-45e4-9ced-a394e8c54301', studentNumber: 'AR-0042' });
  expect(texts).toContain('AR-0042');
  expect(texts).toContain('Student ID');
  expect(texts.join(' ')).not.toContain('f6defe2b');
});

it('a statement without a student ID still says which account it is', async () => {
  expect(await drawStatement(statement())).toContain(statement().accountId);
});
