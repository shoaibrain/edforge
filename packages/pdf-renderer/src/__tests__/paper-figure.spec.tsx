/** The one large figure on an invoice, the amount in words, and where the square code leads. */

import * as React from 'react';
import { InvoicePdf, type InvoiceDocumentData } from '../documents/InvoicePdf';
import { ReceiptPdf } from '../documents/ReceiptPdf';
import { invoiceDescriptor } from '../descriptors/invoice';
import { receiptDescriptor } from '../descriptors/receipt';
import { qrPath } from '../components/VerifyQr';
import { rupeesInWords } from '../core/words';
import { registerFonts } from '../core/fonts';
import { drawnPaths, drawnTexts } from './helpers/layout';

const branding = { schoolName: 'Alder Ridge School', addressLines: ['14 Ridge Road', 'Millbrook, NY'] };
const settings = {
  defaultLocale: 'en-US' as const,
  defaultCurrency: 'USD' as const,
  defaultCalendarSystem: 'gregorian' as const,
  defaultTimeZone: 'America/New_York',
};
const check = { url: 'https://check.example.test/verify/AbCdEf0123456789' };

const invoice: InvoiceDocumentData = {
  invoiceNumber: 'INV-TEST-0001',
  issuedDate: '2026-11-18',
  dueDate: '2026-12-18',
  academicYear: '2026-2027',
  billingPeriod: 'November 2026',
  studentName: 'Maya Chen',
  gradeLevel: '6',
  lineItems: [{ description: 'Tuition', quantity: 1, amount: 800, total: 800 }],
  subtotal: 800,
  taxTotal: 0,
  discountTotal: 0,
  grandTotal: 800,
  amountPaid: 0,
  amountDue: 800,
  currency: 'USD',
  status: 'issued',
};

const invoicePdf = (data: InvoiceDocumentData) => (
  <InvoicePdf data={data} template={invoiceDescriptor.defaults('GENERIC', 'en-US')} branding={branding} settings={settings} />
);

/** The box's label, its figure and what follows, as drawn. */
async function figureBox(data: InvoiceDocumentData, label: string): Promise<string[]> {
  const texts = (await drawnTexts(invoicePdf(data))).map((t) => t.text);
  const at = texts.indexOf(label);
  expect(at).toBeGreaterThanOrEqual(0);
  return texts.slice(at + 1, at + 3);
}

beforeAll(() => registerFonts());

describe('the invoice figure box', () => {
  it('shows what is still owed, not the invoice total', async () => {
    const [figure, status] = await figureBox({ ...invoice, status: 'partially_paid', amountPaid: 300, amountDue: 500 }, 'Amount to pay');
    expect(figure).toContain('500.00');
    expect(status).toBe('PART PAID');
  });

  it('adds what was brought forward to an unpaid invoice', async () => {
    const [figure] = await figureBox({ ...invoice, balanceBroughtForward: 250, balanceBroughtForwardAsOf: '2026-11-18' }, 'Amount to pay');
    expect(figure).toContain('1,050.00');
  });

  it('shows the amount paid on a paid invoice', async () => {
    const [figure, status] = await figureBox({ ...invoice, status: 'paid', amountPaid: 800, amountDue: 0 }, 'Amount paid');
    expect(figure).toContain('800.00');
    expect(status).toBe('PAID');
  });

  it('shows the total and that a cancelled invoice is cancelled', async () => {
    const [figure, status] = await figureBox({ ...invoice, status: 'cancelled', amountDue: 0 }, 'Invoice total');
    expect(figure).toContain('800.00');
    expect(status).toBe('CANCELLED');
  });
});

describe('rupeesInWords', () => {
  it.each([
    [123456, 'One lakh twenty-three thousand four hundred fifty-six rupees only'],
    [25000000, 'Two crore fifty lakh rupees only'],
    [100.5, 'One hundred rupees and fifty paisa only'],
  ])('writes %d in the lakh and crore system', (amount, words) => {
    expect(rupeesInWords(amount, 'NPR')).toBe(words);
  });

  it('says nothing for another currency', () => {
    expect(rupeesInWords(100, 'USD')).toBeUndefined();
  });
});

describe('the check code', () => {
  it('an invoice draws a square code of its check address and its number', async () => {
    const page = invoicePdf({ ...invoice, check });
    expect(await drawnPaths(page)).toContain(qrPath(check.url).d);
    const texts = await drawnTexts(invoicePdf({ ...invoice, check }));
    expect(texts.filter((t) => t.text === 'Scan to check this is genuine')).toHaveLength(1);
  });

  it('a receipt draws a square code of its check address', async () => {
    const data = { ...receiptDescriptor.sampleData('GENERIC', 'en-US'), check };
    const paths = await drawnPaths(
      <ReceiptPdf data={data} template={receiptDescriptor.defaults('GENERIC', 'en-US')} branding={branding} settings={settings} />,
    );
    expect(paths).toContain(qrPath(check.url).d);
  });
});
