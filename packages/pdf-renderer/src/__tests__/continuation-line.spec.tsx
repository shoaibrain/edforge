/** A loose second page says which school and document it came from. */

import * as React from 'react';
import { InvoicePdf, type InvoiceDocumentData } from '../documents/InvoicePdf';
import { invoiceDescriptor } from '../descriptors/invoice';
import { registerFonts } from '../core/fonts';
import { drawnTexts } from './helpers/layout';

beforeAll(() => registerFonts());

it('names the school, the invoice and the page on every page after the first', async () => {
  const data: InvoiceDocumentData = {
    invoiceNumber: 'INV-TEST-0001',
    issuedDate: '2026-11-18',
    dueDate: '2026-12-18',
    studentName: 'Maya Chen',
    lineItems: Array.from({ length: 60 }, (_, i) => ({ description: `Fee line ${i + 1}`, quantity: 1, amount: 10, total: 10 })),
    subtotal: 600,
    taxTotal: 0,
    discountTotal: 0,
    grandTotal: 600,
    amountPaid: 0,
    amountDue: 600,
    currency: 'NPR',
    status: 'issued',
  };
  const texts = await drawnTexts(
    <InvoicePdf
      data={data}
      template={{ ...invoiceDescriptor.defaults('GENERIC', 'en-US'), labelLanguages: ['en'] }}
      branding={{ schoolName: 'Alder Ridge School' }}
      settings={{ defaultLocale: 'en-US', defaultCurrency: 'NPR', defaultCalendarSystem: 'gregorian' }}
    />,
  );
  const pages = Math.max(...texts.map((t) => t.page));
  expect(pages).toBeGreaterThan(1);
  const lines = texts.filter((t) => /^Alder Ridge SchoolInvoice No\. INV-TEST-0001 · Page/.test(t.text));
  expect(lines.map((t) => [t.page, t.text.split(' · ').pop()])).toEqual(
    Array.from({ length: pages - 1 }, (_, i) => [i + 2, `Page ${i + 2} of ${pages}`]),
  );
}, 60_000);
