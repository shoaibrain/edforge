/**
 * Geometry checks on the real react-pdf layout.
 *
 * Text that paints outside its box never throws: react-pdf lays text out,
 * caches the lines, and paints them wherever they fall. That is how long
 * statement descriptions came to print over the Charges and Balance columns.
 * These specs render each financial document with hostile content (long fee
 * names, Devanagari, a 70-character reference, lakh amounts with paisa, an
 * A5 page) and read back the computed layout, so the whole class of bug
 * fails the `pdf-renderer` CI workflow instead of reaching a parent.
 *
 * A pagination loop in react-pdf does not throw either: the render never
 * returns. The row-count sweep at the end covers the case that hung one
 * multi-page statement in about 60 before the table lost its bottom margin.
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
  runs: {
    start: number;
    end: number;
    attributes: { fontSize?: number; font?: { postscriptName?: string; name?: string } };
  }[];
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
  pageWidth: number;
  pageHeight: number;
  node: LayoutNode;
}

function placedTexts(layout: LayoutNode): PlacedText[] {
  const out: PlacedText[] = [];
  (layout.children ?? []).forEach((page, pageIndex) => {
    const pageHeight = page.box?.height ?? 0;
    const pageWidth = page.box?.width ?? 0;
    const walk = (node: LayoutNode, originX: number, originY: number) => {
      const x = originX + (node.box?.left ?? 0);
      const y = originY + (node.box?.top ?? 0);
      if (node.type === 'TEXT') out.push({ page: pageIndex, x, y, pageWidth, pageHeight, node });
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

/** A figure: an amount, quantity, percentage, date or dash. */
const NUMERIC = /^[-−–]?[\d,.]*\d[\d,.%-]*$|^[–-]$/;

function overflows(layout: LayoutNode): string[] {
  const problems: string[] = [];
  for (const { node, x, y, pageWidth, pageHeight, page } of placedTexts(layout)) {
    const lines = node.lines ?? [];
    const first = lines[0]?.string.trim() ?? '';
    if (y + (node.box?.height ?? 0) > pageHeight + TOLERANCE_PT) {
      problems.push(`"${first.slice(0, 40)}…" runs off the bottom of page ${page + 1}`);
    }
    if (x < -TOLERANCE_PT || x + (node.box?.width ?? 0) > pageWidth + TOLERANCE_PT) {
      problems.push(`"${first.slice(0, 40)}…" sits outside the width of page ${page + 1}`);
    }
    const whole = lines.map((l) => l.string).join('').trim();
    if (lines.length > 1 && NUMERIC.test(whole.replace(/\s/g, ''))) {
      problems.push(`figure "${whole}" wrapped onto ${lines.length} lines`);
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

  describe('a statement long enough to be laid out one page of rows at a time', () => {
    const LINES = 160;
    const ledger = Array.from({ length: LINES }, (_, i) => {
      const ref = String(i + 1).padStart(4, '0');
      if (i % 9 === 4) return { date: '2026-11-11', description: `Line ${ref} ${HOSTILE_LEDGER[1].description}`, debit: 1000, credit: 0 };
      if (i % 3 === 2) return { date: '2026-11-12', description: `Line ${ref} payment received in cash`, debit: 0, credit: 1500 };
      return { date: '2026-11-10', description: `Line ${ref} monthly tuition`, debit: 1500, credit: 0 };
    });
    let layout: LayoutNode;
    let pages: string[];

    beforeAll(async () => {
      layout = await layoutOf(StatementPdf as React.FC<never>, {
        data: statementData(ledger),
        template: statementDescriptor.defaults('PABSON', 'ne-NP'),
        branding,
        settings,
      });
      pages = [...Array(pageCount(layout)).keys()].map((p) => textsOnPage(layout, p));
    }, 120_000);

    it('prints every line exactly once across the pages', () => {
      expect(pages.length).toBeGreaterThan(5);
      const all = pages.join(' ');
      for (let i = 1; i <= LINES; i += 1) {
        const ref = `Line ${String(i).padStart(4, '0')} `;
        expect(all.split(ref).length - 1).toBe(1);
      }
      const order = [...all.matchAll(/Line (\d{4}) /g)].map((m) => Number(m[1]));
      expect(order).toEqual(Array.from({ length: LINES }, (_, i) => i + 1));
    });

    it('prints the totals once, on the last page, with a line above them', () => {
      const withTotals = pages.flatMap((text, p) => (text.includes('Total due') ? [p] : []));
      expect(withTotals).toEqual([pages.length - 1]);
      expect(pages[pages.length - 1].split('Total due').length - 1).toBe(1);
      expect(pages[pages.length - 1]).toContain(`Line ${String(LINES).padStart(4, '0')} `);
    });

    it('prints the letterhead and title on the first page, the column header on every page', () => {
      expect(pages[0]).toContain('Saraswati Higher Secondary School');
      pages.forEach((text, p) => {
        // Later pages carry only the one-line reference, never the letterhead or title again.
        if (p > 0) {
          expect(text).toContain(`Saraswati Higher Secondary School Account No. ACC-2026-000042 · Page ${p + 1} of ${pages.length}`);
          expect(text.match(/Saraswati Higher Secondary School/g)).toHaveLength(1);
        }
        expect(text).toContain('Description');
        expect(text).toContain('Balance');
      });
    });

    it('fills the pages it plans, so no page is a spill of a few rows', () => {
      const rowsPerPage = pages.map((text) => (text.match(/Line \d{4} /g) ?? []).length);
      rowsPerPage.slice(1, -1).forEach((n) => expect(n).toBeGreaterThanOrEqual(10));
    });

    it('paints nothing outside its box', () => {
      expect(overflows(layout)).toEqual([]);
    });
  });
});

describe('narrow and short pages', () => {
  it('keeps crore amounts and the description on an A5 invoice with wide margins', async () => {
    const crore: LineItem = {
      description: 'Annual hostel, mess and transport package for the academic year',
      quantity: 1,
      amount: 1234567890,
      discount: 123456789,
      taxRate: 13,
      taxAmount: 160493826,
      total: 1271604927,
    };
    const layout = await layoutOf(InvoicePdf as React.FC<never>, {
      data: { ...invoiceData(), lineItems: [crore, ...HOSTILE_ITEMS] },
      template: {
        ...invoiceDescriptor.defaults('PABSON', 'ne-NP'),
        pageSize: 'A5',
        margins: { top: 25, right: 25, bottom: 25, left: 25 },
      },
      branding,
      settings,
    });
    expect(overflows(layout)).toEqual([]);
  }, 30_000);

  it.each([
    ['A4', 'en-NP', 22550],
    ['A5', 'ne-NP', 1234567890.5],
  ] as const)('prints the total-due block under the totals on %s (%s)', async (pageSize, locale, broughtForward) => {
    const layout = await layoutOf(InvoicePdf as React.FC<never>, {
      data: {
        ...invoiceData(),
        status: 'issued',
        balanceBroughtForward: broughtForward,
        balanceBroughtForwardAsOf: '2026-11-11',
      },
      template: { ...invoiceDescriptor.defaults('PABSON', locale), pageSize },
      branding,
      settings,
    });
    const allText = [...Array(pageCount(layout)).keys()].map((p) => textsOnPage(layout, p)).join(' ');
    expect(allText).toContain('कुल तिर्नुपर्ने रकम');
    expect(overflows(layout)).toEqual([]);
  }, 30_000);

  it('keeps the total-due figures on the page with the grand total', async () => {
    const pageOf = (layout: LayoutNode, text: string) =>
      [...Array(pageCount(layout)).keys()].filter((p) => textsOnPage(layout, p).includes(text));
    for (const rows of [1, 3, 5, 8, 12]) {
      const layout = await layoutOf(InvoicePdf as React.FC<never>, {
        data: {
          ...invoiceData(),
          lineItems: Array.from({ length: rows }, (_, i) => HOSTILE_ITEMS[i % HOSTILE_ITEMS.length]),
          status: 'issued',
          balanceBroughtForward: 22550,
          balanceBroughtForwardAsOf: '2026-11-11',
        },
        template: invoiceDescriptor.defaults('PABSON', 'en-NP'),
        branding,
        settings,
      });
      const grandTotal = pageOf(layout, 'Grand total');
      expect([rows, grandTotal.length]).toEqual([rows, 1]);
      expect([rows, pageOf(layout, 'Total due')]).toEqual([rows, grandTotal]);
      expect([rows, overflows(layout)]).toEqual([rows, []]);
    }
  }, 60_000);

  it('prints the totals on a page too short to keep them whole', async () => {
    const layout = await layoutOf(StatementPdf as React.FC<never>, {
      data: statementData(HOSTILE_LEDGER),
      // A5 landscape with letterhead margins: 164 pt of content.
      template: {
        ...statementDescriptor.defaults('PABSON', 'ne-NP'),
        pageSize: 'A5',
        orientation: 'landscape',
        margins: { top: 55, right: 15, bottom: 35, left: 15 },
        showRestatementNotice: false,
      },
      branding,
      settings,
    });
    const allText = [...Array(pageCount(layout)).keys()].map((p) => textsOnPage(layout, p)).join(' ');
    expect(allText).toContain('Total due');
    expect(overflows(layout)).toEqual([]);
  }, 60_000);
});

describe('mixed Nepali and English text', () => {
  /** The font react-pdf painted each character of matching text nodes in. */
  function charFonts(layout: LayoutNode, contains?: string): { char: string; font: string }[] {
    const out: { char: string; font: string }[] = [];
    for (const { node } of placedTexts(layout)) {
      const lines = node.lines ?? [];
      if (contains && !lines.map((l) => l.string).join('').includes(contains)) continue;
      for (const line of lines) {
        for (const run of line.runs) {
          const font = run.attributes.font?.postscriptName ?? run.attributes.font?.name ?? '?';
          for (const char of line.string.slice(run.start, run.end)) {
            if (char.trim()) out.push({ char, font });
          }
        }
      }
    }
    return out;
  }

  const DEVANAGARI = /[ऀ-ॿ]/;
  const voidedInNepali = {
    date: '2026-11-11',
    description: 'Payment RCP-420-2611-0041 voided: चेक बाउन्स भयो (बैंक) · invoice INV-420-2606-0005',
    debit: 5000,
    credit: 0,
  };

  it('sets the Latin of a mixed description in Noto Sans and the Nepali in Noto Sans Devanagari', async () => {
    const layout = await layoutOf(StatementPdf as React.FC<never>, {
      data: statementData([...HOSTILE_LEDGER, voidedInNepali]),
      template: statementDescriptor.defaults('PABSON', 'ne-NP'),
      branding,
      settings,
    });
    const chars = charFonts(layout, 'चेक');
    expect(chars.length).toBeGreaterThan(40);
    const wrong = chars.filter(({ char, font }) =>
      DEVANAGARI.test(char) ? !font.startsWith('NotoSansDevanagari') : !/^NotoSans-/.test(font),
    );
    expect(wrong).toEqual([]);
  }, 30_000);

  it.each([
    ['statement', StatementPdf, () => statementData([...HOSTILE_LEDGER, voidedInNepali]), statementDescriptor],
    ['invoice', InvoicePdf, invoiceData, invoiceDescriptor],
    ['receipt', ReceiptPdf, receiptData, receiptDescriptor],
  ] as const)('prints nothing on the %s in the built-in Helvetica fallback', async (_, component, data, descriptor) => {
    const layout = await layoutOf(component as React.FC<never>, {
      data: data(),
      template: (descriptor.defaults as (a: string, l: string) => object)('PABSON', 'ne-NP'),
      branding,
      settings,
    });
    const fallback = charFonts(layout).filter(({ font }) => !font.startsWith('NotoSans'));
    expect(fallback).toEqual([]);
  }, 30_000);
});

describe('characters the font lacks', () => {
  it('prints a receipt note that carries the ledger arrow', async () => {
    const layout = await layoutOf(ReceiptPdf as React.FC<never>, {
      data: { ...receiptData(), notes: 'Applied: 5,000.00 → invoice INV-420-2606-0005; 1,000.00 → previous balance.' },
      template: receiptDescriptor.defaults('PABSON', 'ne-NP'),
      branding,
      settings,
    });
    const allText = [...Array(pageCount(layout)).keys()].map((p) => textsOnPage(layout, p)).join(' ');
    expect(allText).toContain('5,000.00 › invoice INV-420-2606-0005');
    expect(allText).not.toContain('→');
  }, 30_000);
});

describe('pagination always finishes', () => {
  // Each count is a separate render; a regression shows up as a test that never
  // returns, which the CI job's timeout turns into a failure.
  it('renders statements of every length from 20 to 60 plain rows', async () => {
    const plain = { date: '2026-11-11', description: 'Monthly tuition fee', debit: 100, credit: 0 };
    for (let rows = 20; rows <= 60; rows += 1) {
      const layout = await layoutOf(StatementPdf as React.FC<never>, {
        data: statementData(Array.from({ length: rows }, () => plain)),
        template: statementDescriptor.defaults('PABSON', 'ne-NP'),
        branding,
        settings,
      });
      expect([rows, overflows(layout)]).toEqual([rows, []]);
    }
  }, 180_000);

  it('renders invoices of every length from 1 to 40 rows', async () => {
    for (let rows = 1; rows <= 40; rows += 1) {
      const items = Array.from({ length: rows }, (_, i) => HOSTILE_ITEMS[i % HOSTILE_ITEMS.length]);
      const layout = await layoutOf(InvoicePdf as React.FC<never>, {
        data: { ...invoiceData(), lineItems: items, balanceBroughtForward: 22550, balanceBroughtForwardAsOf: '2026-11-11' },
        template: invoiceDescriptor.defaults('PABSON', 'ne-NP'),
        branding,
        settings,
      });
      expect([rows, overflows(layout)]).toEqual([rows, []]);
    }
  }, 180_000);

  it('renders A5 letterhead invoices with the total-due block from 1 to 20 rows', async () => {
    for (let rows = 1; rows <= 20; rows += 1) {
      const items = Array.from({ length: rows }, (_, i) => HOSTILE_ITEMS[i % HOSTILE_ITEMS.length]);
      const layout = await layoutOf(InvoicePdf as React.FC<never>, {
        data: { ...invoiceData(), lineItems: items, balanceBroughtForward: 1234567.5, balanceBroughtForwardAsOf: '2026-11-11' },
        template: {
          ...invoiceDescriptor.defaults('PABSON', 'en-NP'),
          pageSize: 'A5',
          margins: { top: 55, right: 15, bottom: 35, left: 15 },
        },
        branding,
        settings,
      });
      expect([rows, overflows(layout)]).toEqual([rows, []]);
    }
  }, 180_000);
});
