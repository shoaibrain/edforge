/**
 * R4B-10: the invoice, receipt and statement headers take the school's
 * branding primary colour when the template carries no override, and the
 * renderer default when neither is set.
 */
import * as React from 'react';
import TestRenderer from 'react-test-renderer';
import { InvoicePdf } from '../documents/InvoicePdf';
import { ReceiptPdf } from '../documents/ReceiptPdf';
import { StatementPdf } from '../documents/StatementPdf';
import { invoiceDescriptor } from '../descriptors/invoice';
import { receiptDescriptor } from '../descriptors/receipt';
import { statementDescriptor } from '../descriptors/statement';
import { BrandedHeader } from '../primitives';
import { DEFAULT_COLORS } from '../core/theme';
import type { PdfBranding, PdfLocaleSettings } from '../descriptors/types';

const settings: PdfLocaleSettings = {
  defaultLocale: 'en-US',
  defaultCurrency: 'USD',
  defaultCalendarSystem: 'gregorian',
  defaultTimeZone: 'America/New_York',
};

const baseBranding: PdfBranding = { schoolName: 'Sample School', addressLines: ['Ward 1'] };

type Doc = 'invoice' | 'receipt' | 'statement';

function element(doc: Doc, branding: PdfBranding, overrideColor?: string): React.ReactElement {
  const withOverride = <T extends { brandingOverrides?: Partial<PdfBranding> }>(t: T): T =>
    overrideColor ? { ...t, brandingOverrides: { ...t.brandingOverrides, primaryColor: overrideColor } } : t;
  switch (doc) {
    case 'invoice':
      return (
        <InvoicePdf
          data={invoiceDescriptor.sampleData('GENERIC', 'en-US')}
          template={withOverride(invoiceDescriptor.defaults('GENERIC', 'en-US'))}
          branding={branding}
          settings={settings}
        />
      );
    case 'receipt':
      return (
        <ReceiptPdf
          data={receiptDescriptor.sampleData('GENERIC', 'en-US')}
          template={withOverride(receiptDescriptor.defaults('GENERIC', 'en-US'))}
          branding={branding}
          settings={settings}
        />
      );
    case 'statement':
      return (
        <StatementPdf
          data={statementDescriptor.sampleData('GENERIC', 'en-US')}
          template={withOverride(statementDescriptor.defaults('GENERIC', 'en-US'))}
          branding={branding}
          settings={settings}
        />
      );
  }
}

function headerColour(doc: Doc, branding: PdfBranding, overrideColor?: string) {
  const tree = TestRenderer.create(element(doc, branding, overrideColor));
  try {
    const header = tree.root.findByType(BrandedHeader as unknown as React.ComponentType);
    const configured = (header.props as { config: { primaryColor?: string } }).config.primaryColor;
    const nameText = header.findAll(
      (n) => typeof n.type === 'string' && n.children.includes(branding.schoolName as string),
    )[0];
    const styles = ([] as unknown[]).concat(nameText?.props.style ?? []) as Array<{ color?: string }>;
    const painted = styles.map((s) => s?.color).filter(Boolean).pop();
    return { configured, painted };
  } finally {
    tree.unmount();
  }
}

describe.each<Doc>(['invoice', 'receipt', 'statement'])('%s header primary colour', (doc) => {
  it('uses branding.primaryColor when the template has no override', () => {
    const { configured, painted } = headerColour(doc, { ...baseBranding, primaryColor: '#1F4E79' });
    expect(configured).toBe('#1F4E79');
    expect(painted).toBe('#1F4E79');
  });

  it('keeps the template override ahead of branding', () => {
    const { configured } = headerColour(doc, { ...baseBranding, primaryColor: '#1F4E79' }, '#AA0000');
    expect(configured).toBe('#AA0000');
  });

  it('falls back to the renderer default when neither is set', () => {
    const { configured, painted } = headerColour(doc, baseBranding);
    expect(configured).toBeUndefined();
    expect(painted).toBe(DEFAULT_COLORS.primary);
  });
});
