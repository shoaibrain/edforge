/**
 * Geometry checks on the real react-pdf layout.
 *
 * Text that paints outside its box never throws: react-pdf lays text out,
 * caches the lines, and paints them wherever they fall. That is how long
 * statement descriptions came to print over the Charges and Balance columns.
 * These specs render each financial document with hostile content (long fee
 * names, Devanagari, a 70-character reference, lakh amounts with paisa, an
 * A5 page) and read back the computed layout, so the whole class of bug
 * fails CI instead of reaching a parent.
 */

import * as React from 'react';
import { Document as RpdfDocument, renderToBuffer } from '@react-pdf/renderer';
import { StatementPdf, type StatementDocumentData } from '../documents/StatementPdf';
import { InvoicePdf, type InvoiceDocumentData } from '../documents/InvoicePdf';
import { ReceiptPdf, type ReceiptDocumentData } from '../documents/ReceiptPdf';
import { statementDescriptor } from '../descriptors/statement';
import { invoiceDescriptor } from '../descriptors/invoice';
import { receiptDescriptor } from '../descriptors/receipt';
import type { LineItem } from '../components/LineItemTable';
import type { PdfBranding, PdfLocaleSettings } from '../descriptors/types';

interface LayoutLine {
  string: string;
  xAdvance: number;
  box: { x: number };
  runs: { attributes: { fontSize?: number } }[];
}

interface LayoutNode {
  type: string;
  box?: { left: number; top: number; width: number; height: number };
  lines?: LayoutLine[];
  children?: LayoutNode[];
}

const TOLERANCE_PT = 0.5;

const branding: PdfBranding = {
  schoolName: 'Saraswati Higher Secondary School',
  addressLines: ['Ward 7, Bhaktapur'],
  phone: '+977-1-555-1234',
  email: 'admin@saraswati.edu.np',
  panNumber: '131252353',
  vatNumber: '352462322',
};

const settings: PdfLocaleSettings = {
  defaultLocale: 'ne-NP',
  defaultCurrency: 'NPR',
  defaultCalendarSystem: 'bikram_sambat',
  defaultTimeZone: 'Asia/Kathmandu',
};

const LONG_TOKEN = '3f9a1c2e-77b0-4d1e-9a51-0c2b8e6d4f10/ledger-correction-reversal-entry';

const HOSTILE_ITEMS: LineItem[] = [
  { description: 'Admission Fee', quantity: 1, amount: 20000, discount: 0, taxRate: 0, taxAmount: 0, total: 20000 },
  {
    description:
      'Tuition Fee — Kartik 2083 (Grade 12 Science stream, includes laboratory, library and computer-lab usage charges for the term)',
    quantity: 1,
    amount: 125000.5,
    discount: 2500,
    taxRate: 0,
    taxAmount: 0,
    total: 122500.5,
  },
  {
    description: 'Transport — Route 7 Baneshwor ⇄ Koteshwor (monthly)',
    detail: 'Pick-up 6:45, drop-off 4:15 · seat 14',
    quantity: 1,
    amount: 3200.5,
    discount: 0,
    taxRate: 13,
    taxAmount: 416.07,
    total: 3616.57,
  },
  {
    description: 'वार्षिक परीक्षा शुल्क तथा प्रयोगात्मक परीक्षा शुल्क (कक्षा १२)',
    quantity: 1,
    amount: 1500,
    discount: 0,
    taxRate: 0,
    taxAmount: 0,
    total: 1500,
  },
  {
    description: `Correction ${LONG_TOKEN}`,
    quantity: 2,
    amount: 1234567.89,
    discount: 0,
    taxRate: 13,
    taxAmount: 160493.83,
    total: 1395061.72,
  },
];

const HOSTILE_LEDGER = [
  { date: '2026-06-22', description: 'Invoice INV-420-2606-0005 auto-issued on enrollment', debit: 20000, credit: 0 },
  { date: '2026-11-11', description: 'Payment RCP-420-2611-0040 via cash → invoice INV-420-2606-0005', debit: 0, credit: 10000 },
  { date: '2026-11-11', description: 'Payment RCP-420-2611-0042 via bank_transfer → invoice INV-420-2606-0005', debit: 0, credit: 2500 },
  {
    date: '2026-11-11',
    description: 'Tuition Fee — Kartik 2083 (Grade 12 Science, includes laboratory, library and computer-lab charges)',
    debit: 125000.5,
    credit: 0,
  },
  { date: '2026-11-11', description: 'ट्यूशन शुल्क — कार्तिक २०८३ (कक्षा १२ विज्ञान, प्रयोगशाला तथा पुस्तकालय शुल्क सहित)', debit: 1000, credit: 0 },
  { date: '2026-11-11', description: `Adjustment ref ${LONG_TOKEN}`, debit: 0, credit: 250 },
];

function statementData(entries: typeof HOSTILE_LEDGER): StatementDocumentData {
  let balance = 0;
  const lines = entries.map((e) => {
    balance += e.debit - e.credit;
    return { ...e, balance };
  });
  return {
    ...statementDescriptor.sampleData('PABSON', 'ne-NP'),
    previousBalance: 0,
    lines,
    periodCharges: entries.reduce((s, e) => s + e.debit, 0),
    periodPayments: entries.reduce((s, e) => s + e.credit, 0),
    closingBalance: balance,
  };
}

function invoiceData(): InvoiceDocumentData {
  return { ...invoiceDescriptor.sampleData('PABSON', 'ne-NP'), lineItems: HOSTILE_ITEMS };
}

function receiptData(): ReceiptDocumentData {
  return { ...receiptDescriptor.sampleData('PABSON', 'ne-NP'), lineItems: HOSTILE_ITEMS };
}

/**
 * Lay out a document component and return react-pdf's computed layout. The
 * component's `<Page>` is re-wrapped in a raw Document so `onRender` can hand
 * the layout back; the package's own Document primitive does not expose it.
 */
async function layoutOf(component: React.FC<never>, props: object): Promise<LayoutNode> {
  const document = (component as unknown as (p: object) => React.ReactElement)(props);
  let layout: LayoutNode | undefined;
  await renderToBuffer(
    <RpdfDocument
      onRender={(params) => {
        layout = (params as unknown as { _INTERNAL__LAYOUT__DATA_?: LayoutNode })._INTERNAL__LAYOUT__DATA_;
      }}
    >
      {(document.props as { children: React.ReactElement }).children}
    </RpdfDocument>,
  );
  if (!layout) throw new Error('react-pdf did not report a layout');
  return layout;
}

interface PlacedText {
  page: number;
  /** Absolute position of the text box's top-left corner. */
  x: number;
  y: number;
  pageHeight: number;
  node: LayoutNode;
}

function placedTexts(layout: LayoutNode): PlacedText[] {
  const out: PlacedText[] = [];
  (layout.children ?? []).forEach((page, pageIndex) => {
    const pageHeight = page.box?.height ?? 0;
    const walk = (node: LayoutNode, originX: number, originY: number) => {
      const x = originX + (node.box?.left ?? 0);
      const y = originY + (node.box?.top ?? 0);
      if (node.type === 'TEXT') out.push({ page: pageIndex, x, y, pageHeight, node });
      for (const child of node.children ?? []) walk(child, x, y);
    };
    walk(page, 0, 0);
  });
  return out;
}

/** Painted width of a line, minus trailing spaces (which paint nothing). */
function visibleWidth(line: LayoutLine): number {
  const trailing = line.string.length - line.string.trimEnd().length;
  const fontSize = line.runs[0]?.attributes.fontSize ?? 10;
  return line.xAdvance - trailing * 0.26 * fontSize;
}

function overflows(layout: LayoutNode): string[] {
  const problems: string[] = [];
  for (const { node, y, pageHeight, page } of placedTexts(layout)) {
    if (y + (node.box?.height ?? 0) > pageHeight + TOLERANCE_PT) {
      const first = node.lines?.[0]?.string.trim() ?? '';
      problems.push(`"${first.slice(0, 40)}…" runs off the bottom of page ${page + 1}`);
    }
    const width = node.box?.width ?? 0;
    for (const line of node.lines ?? []) {
      const left = line.box.x;
      const right = left + visibleWidth(line);
      if (left < -TOLERANCE_PT || right > width + TOLERANCE_PT) {
        problems.push(`"${line.string.trim()}" spans ${left.toFixed(1)}–${right.toFixed(1)} in a ${width.toFixed(1)} pt box`);
      }
    }
  }
  return problems;
}

function textsOnPage(layout: LayoutNode, page: number): string {
  return placedTexts(layout)
    .filter((t) => t.page === page)
    .flatMap((t) => (t.node.lines ?? []).map((l) => l.string))
    .join(' ');
}

const pageCount = (layout: LayoutNode) => layout.children?.length ?? 0;

describe('no text paints outside its box', () => {
  it('statement of account, PABSON dual calendar', async () => {
    const layout = await layoutOf(StatementPdf as React.FC<never>, {
      data: statementData(HOSTILE_LEDGER),
      template: statementDescriptor.defaults('PABSON', 'ne-NP'),
      branding,
      settings,
    });
    expect(overflows(layout)).toEqual([]);
  }, 30_000);

  it.each(['A4', 'A5'] as const)('invoice on %s with every column switched on', async (pageSize) => {
    const layout = await layoutOf(InvoicePdf as React.FC<never>, {
      data: invoiceData(),
      template: { ...invoiceDescriptor.defaults('PABSON', 'ne-NP'), pageSize },
      branding,
      settings,
    });
    expect(overflows(layout)).toEqual([]);
  }, 30_000);

  it.each(['A4', 'A5'] as const)('receipt on %s', async (pageSize) => {
    const layout = await layoutOf(ReceiptPdf as React.FC<never>, {
      data: receiptData(),
      template: { ...receiptDescriptor.defaults('PABSON', 'ne-NP'), pageSize },
      branding,
      settings,
    });
    expect(overflows(layout)).toEqual([]);
  }, 30_000);
});

describe('amounts stay in their columns', () => {
  it('every statement amount ends on one of the money columns’ right edges', async () => {
    const layout = await layoutOf(StatementPdf as React.FC<never>, {
      data: statementData(HOSTILE_LEDGER),
      template: { ...statementDescriptor.defaults('PABSON', 'ne-NP'), showRestatementNotice: false },
      branding,
      settings,
    });
    const money = /^-?[\d,]+\.\d\d$/;
    const rightEdges = new Set<number>();
    for (const { x, node } of placedTexts(layout)) {
      for (const line of node.lines ?? []) {
        if (money.test(line.string.trim())) {
          rightEdges.add(Math.round((x + line.box.x + visibleWidth(line)) * 2) / 2);
        }
      }
    }
    // Charges, Payments and Balance, plus the totals block's own edge. When
    // the bug was live each row put its amounts somewhere new.
    expect(rightEdges.size).toBeLessThanOrEqual(4);
  }, 30_000);
});

describe('long statements across pages', () => {
  const finalEntry = { date: '2026-11-11', description: 'Closing adjustment — final entry of the period', debit: 0, credit: 100 };
  const many = [...Array.from({ length: 7 }, () => HOSTILE_LEDGER).flat(), finalEntry];

  it('repeats the column header on every page the table reaches, and keeps the last row with the totals', async () => {
    const layout = await layoutOf(StatementPdf as React.FC<never>, {
      data: statementData(many),
      template: statementDescriptor.defaults('PABSON', 'ne-NP'),
      branding,
      settings,
    });
    expect(pageCount(layout)).toBeGreaterThan(1);
    for (let page = 0; page < pageCount(layout); page += 1) {
      const text = textsOnPage(layout, page);
      if (/\d{4}-\d\d-\d\d/.test(text)) {
        expect(text).toContain('Description');
        expect(text).toContain('Balance');
      } else {
        // The repeating header belongs to the table; it must not follow the
        // reader onto a page that only carries the notices after it.
        expect(text).not.toContain('Description');
      }
    }
    const totalsPage = [...Array(pageCount(layout)).keys()].find((p) => textsOnPage(layout, p).includes('Total due'));
    expect(totalsPage).toBeDefined();
    expect(textsOnPage(layout, totalsPage as number)).toContain('Closing adjustment');
    expect(overflows(layout)).toEqual([]);
  }, 60_000);

  it('splits a row taller than a page rather than clipping it', async () => {
    const huge = { date: '2026-11-11', description: `Adjustment note: ${'see attached reconciliation for the term '.repeat(130)}`, debit: 0, credit: 1 };
    const layout = await layoutOf(StatementPdf as React.FC<never>, {
      data: statementData([HOSTILE_LEDGER[0], huge, finalEntry]),
      template: { ...statementDescriptor.defaults('PABSON', 'ne-NP'), pageSize: 'A5' },
      branding,
      settings,
    });
    expect(pageCount(layout)).toBeGreaterThan(1);
    expect(overflows(layout)).toEqual([]);
  }, 60_000);

  it('lays out a long last row and the totals on a short page without clipping or looping', async () => {
    const reason = 'Cheque returned by the bank, re-presented and cleared after the guardian confirmed funds. '.repeat(5);
    const lastRow = { date: '2026-11-11', description: `Payment RCP-420-2611-0041 voided: ${reason}· invoice INV-420-2606-0005`, debit: 5000, credit: 0 };
    const layout = await layoutOf(StatementPdf as React.FC<never>, {
      data: statementData([...HOSTILE_LEDGER, ...HOSTILE_LEDGER, lastRow]),
      // A5 with the margins a letterhead adds (+40 mm top, +20 mm bottom).
      template: {
        ...statementDescriptor.defaults('PABSON', 'ne-NP'),
        pageSize: 'A5',
        margins: { top: 55, right: 15, bottom: 35, left: 15 },
      },
      branding,
      settings,
    });
    // Row and totals cannot share a page here, so they are not grouped; what
    // matters is that the render finishes and nothing is cut off.
    const allText = [...Array(pageCount(layout)).keys()].map((p) => textsOnPage(layout, p)).join(' ');
    expect(allText).toContain('Total due');
    expect(allText).toContain('re-presented');
    expect(overflows(layout)).toEqual([]);
  }, 60_000);
});
