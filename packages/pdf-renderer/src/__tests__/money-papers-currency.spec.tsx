/**
 * An invoice, receipt or statement says which currency its money is in. With
 * the default `iso-code` display the figures used to print bare.
 */

import * as React from 'react';
import { Text } from '@react-pdf/renderer';
import TestRenderer from 'react-test-renderer';
import { InvoicePdf } from '../documents/InvoicePdf';
import { ReceiptPdf } from '../documents/ReceiptPdf';
import { StatementPdf } from '../documents/StatementPdf';
import { invoiceDescriptor } from '../descriptors/invoice';
import { receiptDescriptor } from '../descriptors/receipt';
import { statementDescriptor } from '../descriptors/statement';

const branding = { schoolName: 'Alder Ridge School' };
const settings = {
  defaultLocale: 'en-US' as const,
  defaultCurrency: 'USD' as const,
  defaultCalendarSystem: 'gregorian' as const,
  defaultTimeZone: 'America/New_York',
};

function textOf(element: React.ReactElement): string {
  const tree = TestRenderer.create(element);
  const text = tree.root
    .findAllByType(Text as unknown as React.ComponentType)
    .flatMap((node) => node.children.filter((c): c is string => typeof c === 'string'))
    .join(' ')
    .replace(/\u00A0/g, ' ');
  tree.unmount();
  return text;
}

const papers = {
  invoice: (display: 'symbol' | 'iso-code') =>
    textOf(
      <InvoicePdf
        data={{ ...invoiceDescriptor.sampleData('GENERIC', 'en-US'), grandTotal: 4100 }}
        template={{ ...invoiceDescriptor.defaults('GENERIC', 'en-US'), currencyDisplay: display }}
        branding={branding}
        settings={settings}
      />,
    ),
  receipt: (display: 'symbol' | 'iso-code') =>
    textOf(
      <ReceiptPdf
        data={{ ...receiptDescriptor.sampleData('GENERIC', 'en-US'), grandTotal: 4100, amountCredited: 250 }}
        template={{ ...receiptDescriptor.defaults('GENERIC', 'en-US'), currencyDisplay: display }}
        branding={branding}
        settings={settings}
      />,
    ),
  statement: (display: 'symbol' | 'iso-code') =>
    textOf(
      <StatementPdf
        data={{ ...statementDescriptor.sampleData('GENERIC', 'en-US'), closingBalance: 4100 }}
        template={{ ...statementDescriptor.defaults('GENERIC', 'en-US'), currencyDisplay: display }}
        branding={branding}
        settings={settings}
      />,
    ),
};

describe.each(Object.entries(papers))('the currency on a %s', (_name, paper) => {
  it('names the ISO code beside the totals', () => {
    expect(paper('iso-code')).toContain('USD 4,100.00');
  });

  it('prints the symbol when the template asks for it', () => {
    const text = paper('symbol');
    expect(text).toContain('$4,100.00');
    expect(text).not.toContain('USD');
  });
});

it('names the currency of a receipt credit', () => {
  expect(papers.receipt('iso-code')).toContain('USD 250.00');
});
