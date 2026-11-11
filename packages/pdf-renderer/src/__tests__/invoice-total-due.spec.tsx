/**
 * The "total due" block on an invoice: this invoice, the balance brought
 * forward, and their sum.
 *
 * PDF text streams are compressed, so the rule is tested on the pure summary
 * the template renders from, plus a render canary with the block present.
 */

import * as React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { InvoicePdf, totalDueSummary, type InvoiceDocumentData } from '../documents/InvoicePdf';
import { invoiceDescriptor } from '../descriptors/invoice';
import { t } from '../core/i18n';

const issued = {
  status: 'issued' as const,
  amountDue: 4100,
  balanceBroughtForward: 22550,
  balanceBroughtForwardAsOf: '2026-11-11',
};

describe('totalDueSummary', () => {
  it('adds the balance brought forward to what this invoice still owes', () => {
    expect(totalDueSummary(issued)).toEqual({
      thisInvoice: 4100,
      balanceBroughtForward: 22550,
      totalDue: 26650,
      asOf: '2026-11-11',
    });
  });

  it('prints for an overdue invoice too: nothing has been paid on it', () => {
    expect(totalDueSummary({ ...issued, status: 'overdue' })?.totalDue).toBe(26650);
  });

  it.each(['draft', 'partially_paid', 'paid', 'cancelled', 'written_off'] as const)(
    'does not print on a %s invoice',
    status => {
      expect(totalDueSummary({ ...issued, status })).toBeNull();
    },
  );

  it.each([undefined, 0, -500])('does not print when the figure is %s', balanceBroughtForward => {
    expect(totalDueSummary({ ...issued, balanceBroughtForward })).toBeNull();
  });

  it('uses the stored figure as given, to the paisa', () => {
    expect(totalDueSummary({ ...issued, amountDue: 0.1, balanceBroughtForward: 0.2 })?.totalDue).toBe(0.3);
  });
});

describe('total-due labels', () => {
  it.each(['thisInvoice', 'balanceBroughtForward', 'balanceAsOf', 'totalDue', 'balanceBroughtForwardNote'])(
    '%s exists in English and Nepali',
    key => {
      const en = t('invoice', key, 'en');
      const ne = t('invoice', key, 'ne');
      expect(en).not.toBe(key);
      expect(ne).not.toBe(key);
      expect(ne).not.toBe(en);
    },
  );

  it('the as-of line carries the date in both languages', () => {
    expect(t('invoice', 'balanceAsOf', 'en', { date: '2026-11-11' })).toBe('as of 2026-11-11');
    expect(t('invoice', 'balanceAsOf', 'ne', { date: '2026-11-11' })).toContain('2026-11-11');
  });
});

describe('<InvoicePdf> with a balance brought forward', () => {
  it.each([
    ['PABSON', 'ne-NP'],
    ['GENERIC', 'en-US'],
  ] as const)(
    'renders for %s',
    async (archetype, locale) => {
      const template = invoiceDescriptor.defaults(archetype, locale);
      const data: InvoiceDocumentData = {
        ...invoiceDescriptor.sampleData(archetype, locale),
        ...issued,
      };

      const withBlock = await renderToBuffer(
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
      const without = await renderToBuffer(
        <InvoicePdf
          data={{ ...data, balanceBroughtForward: undefined }}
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

      expect(withBlock.subarray(0, 5).toString()).toBe('%PDF-');
      // The block adds content; an invoice without the figure is unchanged.
      expect(withBlock.length).toBeGreaterThan(without.length);
    },
    60_000,
  );
});
