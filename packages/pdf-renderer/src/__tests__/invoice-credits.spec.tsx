/**
 * Credits and adjustments on an invoice (FIN-5.5, FIN-5.11): what a charge
 * adjustment or an applied credit note took off the charge prints as its own
 * line, so grand total − credits − paid reads as the amount due.
 */

import * as React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { TotalsBlock, type TotalsBlockProps } from '../components/TotalsBlock';
import { InvoicePdf, type InvoiceDocumentData } from '../documents/InvoicePdf';
import { invoiceDescriptor } from '../descriptors/invoice';
import { t } from '../core/i18n';

function texts(node: React.ReactNode): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') return [];
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  if (Array.isArray(node)) return node.flatMap(texts);
  if (React.isValidElement(node)) return texts((node.props as { children?: React.ReactNode }).children);
  return [];
}

const labels: TotalsBlockProps['labels'] = {
  subtotal: 'Subtotal',
  taxTotal: 'Tax',
  discountTotal: 'Discount',
  grandTotal: 'Grand total',
  amountCredited: 'Credits/adjustments',
  amountPaid: 'Paid',
  amountDue: 'Due',
};
const block = (entries: TotalsBlockProps['entries'], visibility?: TotalsBlockProps['visibility']) =>
  texts(TotalsBlock({ entries, labels, visibility, renderCurrency: (v) => v.toFixed(2) }));

describe('TotalsBlock — credits and adjustments', () => {
  it('prints the credit between the grand total and what was paid', () => {
    const out = block({ grandTotal: 4000, amountCredited: 1000, amountPaid: 1500, amountDue: 1500 });
    expect(out).toEqual(['Grand total', '4000.00', 'Credits/adjustments', '−', '1000.00', 'Paid', '1500.00', 'Due', '1500.00']);
  });

  it('prints it even when the template hides paid and due', () => {
    const out = block({ grandTotal: 4000, amountCredited: 1000, amountDue: 3000 }, { showAmountPaid: false, showAmountDue: false });
    expect(out).toContain('Credits/adjustments');
  });

  it.each([undefined, 0])('prints no line when the credit is %s', (amountCredited) => {
    expect(block({ grandTotal: 4000, amountCredited, amountPaid: 0, amountDue: 4000 })).not.toContain('Credits/adjustments');
  });

  it('the label exists in English and Nepali', () => {
    expect(t('invoice', 'amountCredited', 'en')).toBe('Credits/adjustments');
    const ne = t('invoice', 'amountCredited', 'ne');
    expect(ne).not.toBe('amountCredited');
    expect(ne).not.toBe('Credits/adjustments');
  });
});

describe('<InvoicePdf> with credits', () => {
  it.each([
    ['PABSON', 'ne-NP'],
    ['GENERIC', 'en-US'],
  ] as const)('renders for %s', async (archetype, locale) => {
    const template = invoiceDescriptor.defaults(archetype, locale);
    const data: InvoiceDocumentData = {
      ...invoiceDescriptor.sampleData(archetype, locale),
      status: 'partially_paid',
      grandTotal: 4000,
      amountCredited: 1000,
      amountPaid: 1500,
      amountDue: 1500,
    };
    const buf = await renderToBuffer(
      <InvoicePdf
        data={data}
        template={template}
        branding={{ schoolName: 'Test School' }}
        settings={{
          defaultLocale: locale,
          defaultCurrency: archetype === 'PABSON' ? 'NPR' : 'USD',
          defaultCalendarSystem: archetype === 'PABSON' ? 'bikram_sambat' : 'gregorian',
          defaultTimeZone: 'Asia/Kathmandu',
        }}
      />,
    );
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
  }, 30000);
});
