import * as React from 'react';
import { CreditNotePdf, type CreditNoteDocumentData } from '../documents/CreditNotePdf';
import { DaySheetPdf, type DaySheetPayment } from '../documents/DaySheetPdf';
import { receiptDescriptor } from '../descriptors/receipt';
import { registerFonts } from '../core/fonts';
import { drawnTexts, overlaps } from './helpers/layout';

const branding = { schoolName: 'Test Valley School' };
const settings = { defaultLocale: 'en-US', defaultCurrency: 'NPR' } as never;
const template = { ...receiptDescriptor.defaults('GENERIC', 'en-US') };

const payment = (i: number, over: Partial<DaySheetPayment> = {}): DaySheetPayment => ({
  receiptNumber: `RCP-${i}`,
  studentName: `Student ${i}`,
  method: 'Cash',
  isCash: true,
  amount: 100.1,
  ...over,
});

const text = async (element: React.ReactElement) => {
  const drawn = await drawnTexts(element);
  expect(overlaps(drawn)).toEqual([]);
  const pages = Math.max(...drawn.map((t) => t.page));
  return Array.from({ length: pages }, (_, i) => drawn.filter((t) => t.page === i + 1).map((t) => t.text).join(' '));
};

beforeAll(() => registerFonts());

describe('day sheet', () => {
  it('totals by method and leaves voided payments out of the money', async () => {
    const payments = [payment(1), payment(2), payment(3, { method: 'Cheque', isCash: false, amount: 50 }), payment(4, { voided: true, amount: 999 })];
    const [page] = await text(<DaySheetPdf data={{ date: '2026-11-22', currency: 'NPR', payments }} template={template} branding={branding} settings={settings} />);
    expect(page).toContain('250.20');
    expect(page).toContain('200.20');
    expect(page).toContain('Payments: 3');
    expect(page).toContain('Voided');
    expect(page).toContain('Not counted');
    expect(page).not.toContain('(999.00)');
    expect(page).not.toContain('1,249.20');
  });

  it('names the school and the day on a second page', async () => {
    const payments = Array.from({ length: 80 }, (_, i) => payment(i));
    const pages = await text(<DaySheetPdf data={{ date: '2026-11-22', currency: 'NPR', payments }} template={template} branding={branding} settings={settings} />);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages[1]).toContain('Test Valley School');
    expect(pages[pages.length - 1]).toContain('Checked by');
  });
});

describe('credit note', () => {
  const data: CreditNoteDocumentData = {
    reference: 'CN-TEST',
    date: '2026-11-22',
    studentName: 'Sita Tamang',
    reason: 'sibling_discount',
    amount: 800,
    remainingAmount: 300,
    applications: [{ invoiceNumber: 'INV-1', date: '2026-11-22', amount: 500 }],
    currency: 'NPR',
  };

  it('says what was given, why, which bill it came off and what is unused', async () => {
    const [page] = await text(<CreditNotePdf data={data} template={template} branding={branding} settings={settings} />);
    for (const part of ['CN-TEST', 'Sibling discount', 'INV-1', '800.00', '500.00', '300.00']) expect(page).toContain(part);
  });

  it('says so when it has not come off any bill', async () => {
    const [page] = await text(<CreditNotePdf data={{ ...data, applications: [], remainingAmount: 800 }} template={template} branding={branding} settings={settings} />);
    expect(page).toContain('Not yet taken off any bill.');
  });
});
