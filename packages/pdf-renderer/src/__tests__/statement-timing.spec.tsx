/**
 * A statement's render time grows linearly with its lines.
 *
 * Laid out as one flow, react-pdf re-lays the whole remainder at every page
 * break, so a line cost more the longer the statement: under this spec a line
 * at 1,200 lines cost 2.8 times one at 300. One `<Page>` per chunk of rows
 * keeps the cost per line flat. The bound compares per-line cost between sizes on the same
 * machine, so a slow CI runner does not fail it; the flow layout would.
 */

import * as React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { StatementPdf, type StatementDocumentData } from '../documents/StatementPdf';
import { statementDescriptor } from '../descriptors/statement';
import type { PdfBranding, PdfLocaleSettings } from '../descriptors/types';

const settings: PdfLocaleSettings = {
  defaultLocale: 'ne-NP',
  defaultCurrency: 'NPR',
  defaultCalendarSystem: 'bikram_sambat',
  defaultTimeZone: 'Asia/Kathmandu',
};

const branding: PdfBranding = { schoolName: 'Saraswati Higher Secondary School', addressLines: ['Ward 7, Bhaktapur'] };

function statement(lines: number): StatementDocumentData {
  let balance = 0;
  const day = Date.UTC(2025, 3, 14);
  return {
    ...statementDescriptor.sampleData('PABSON', 'ne-NP'),
    previousBalance: 0,
    lines: Array.from({ length: lines }, (_, i) => {
      const charge = i % 3 !== 2;
      const amount = charge ? 1500 : 3000;
      balance += charge ? amount : -amount;
      return {
        date: new Date(day + i * 86_400_000).toISOString().slice(0, 10),
        description: charge ? `Invoice INV-2082-${i} · Monthly tuition` : `Payment RCP-${i} via Cash · invoice INV-2082-${i - 1}`,
        debit: charge ? amount : 0,
        credit: charge ? 0 : amount,
        balance,
      };
    }),
    closingBalance: balance,
    truncated: false,
  };
}

async function msPerLine(lines: number): Promise<number> {
  const template = statementDescriptor.defaults('PABSON', 'ne-NP');
  const started = process.hrtime.bigint();
  await renderToBuffer(<StatementPdf data={statement(lines)} template={template} branding={branding} settings={settings} />);
  return Number(process.hrtime.bigint() - started) / 1e6 / lines;
}

describe('<StatementPdf> render time', () => {
  it('costs about the same per line at 1,200 lines as at 300', async () => {
    await msPerLine(20);
    const perLine: Record<number, number> = {};
    for (const lines of [300, 600, 1200]) perLine[lines] = await msPerLine(lines);

    expect(perLine[600] / perLine[300]).toBeLessThan(1.6);
    expect(perLine[1200] / perLine[300]).toBeLessThan(1.6);
  }, 300_000);
});
