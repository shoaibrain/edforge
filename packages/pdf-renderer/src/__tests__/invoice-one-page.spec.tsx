/**
 * A school's ordinary monthly invoice (two languages, a signature, a balance
 * brought forward) is one page, and a longer one never parts the totals from
 * the signature.
 */

import * as React from 'react';
import { InvoicePdf, type InvoiceDocumentData } from '../documents/InvoicePdf';
import { invoiceDescriptor } from '../descriptors/invoice';
import { registerFonts } from '../core/fonts';
import { drawnTexts } from './helpers/layout';

const pixel =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const branding = {
  schoolName: 'Alder Ridge International Residential and Day School',
  addressLines: ['14 Ridge Road', 'Millbrook, NY'],
  phone: '+1 970 555 0145',
  email: 'accounts@example.edu',
  logoSrc: pixel,
  principalSignatureSrc: pixel,
};

const settings = {
  defaultLocale: 'ne-NP' as const,
  defaultCurrency: 'NPR' as const,
  defaultCalendarSystem: 'bikram_sambat' as const,
  defaultTimeZone: 'Asia/Kathmandu',
};

function invoice(rows: number): InvoiceDocumentData {
  const lineItems = Array.from({ length: rows }, (_, i) => ({
    description: `Fee line ${i + 1}`,
    quantity: 1,
    amount: 800,
    total: 800,
  }));
  return {
    invoiceNumber: 'INV-TEST-0001',
    issuedDate: '2026-11-18',
    dueDate: '2026-12-18',
    academicYear: '2026-2027',
    billingPeriod: 'Mangsir 2083',
    studentName: 'Maya Chen',
    gradeLevel: '6',
    lineItems,
    subtotal: rows * 800,
    taxTotal: 0,
    discountTotal: 0,
    grandTotal: rows * 800,
    amountPaid: 0,
    amountDue: rows * 800,
    currency: 'NPR',
    status: 'issued',
    balanceBroughtForward: 84055,
    balanceBroughtForwardAsOf: '2026-11-18',
  };
}

const draw = (data: InvoiceDocumentData) =>
  drawnTexts(
    <InvoicePdf
      data={data}
      template={invoiceDescriptor.defaults('PABSON', 'ne-NP')}
      branding={branding}
      settings={settings}
    />,
  );

beforeAll(() => registerFonts());

it.each([1, 3, 8])('fits %i fee lines on one page', async (rows) => {
  const texts = await draw(invoice(rows));
  expect(Math.max(...texts.map((t) => t.page))).toBe(1);
}, 60_000);

it('takes a fee line, the totals and the signature over together', async () => {
  for (let rows = 6; rows <= 40; rows += 1) {
    const texts = await draw(invoice(rows));
    const pageOf = (match: string) => texts.filter((t) => t.text === match).pop()?.page;
    const total = pageOf('Total due');
    expect({
      rows,
      lastLine: pageOf(`Fee line ${rows}`),
      signature: texts.filter((t) => t.text.startsWith('Alder Ridge') && !t.text.includes(' · Page ')).pop()?.page,
    }).toEqual({ rows, lastLine: total, signature: total });
  }
}, 180_000);

it('does not restate the grand total while nothing is paid', async () => {
  const words = (await draw(invoice(3))).map((t) => t.text);
  expect(words).toContain('Total due');
  expect(words).not.toContain('This invoice');
  expect(words).not.toContain('Paid');
  expect(words).not.toContain('Due');
});

it('keeps what was paid and what is owed on a part-paid invoice', async () => {
  const words = (await draw({ ...invoice(3), status: 'partially_paid', amountPaid: 400, amountDue: 2000 })).map(
    (t) => t.text,
  );
  expect(words).toContain('Paid');
  expect(words.filter((w) => w === 'Due')).toHaveLength(1);
});

it('still says what is due on an unpaid invoice with no older balance', async () => {
  const words = (await draw({ ...invoice(3), balanceBroughtForward: undefined })).map((t) => t.text);
  expect(words).not.toContain('Total due');
  expect(words).toContain('Paid');
  expect(words.filter((w) => w === 'Due')).toHaveLength(1);
});

it.each([
  ['part paid and overdue', { amountPaid: 400, amountDue: 2000 }],
  ['credited', { amountCredited: 400, amountDue: 2000 }],
  ['due less than its total', { amountDue: 2000 }],
])('keeps the rows that say why on an overdue invoice %s', async (_case, over) => {
  const words = (await draw({ ...invoice(3), status: 'overdue', ...over })).map((t) => t.text);
  expect(words.filter((w) => w === 'Due')).toHaveLength(1);
});

it.each([
  ['part paid and overdue', { amountPaid: 400, amountDue: 2000 }],
  ['credited', { amountCredited: 400, amountDue: 2000 }],
  ['due less than its total', { amountDue: 2000 }],
])('keeps the rows that say why on an overdue invoice %s', async (_case, over) => {
  const words = (await draw({ ...invoice(3), status: 'overdue', ...over })).map((t) => t.text);
  expect(words.filter((w) => w === 'Due')).toHaveLength(2);
});
