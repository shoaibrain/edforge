/**
 * The statement PDF shows every amount as a positive figure in its column:
 * the ledger stores a refund as a negative credit and a write-off as a
 * negative debit, which printed as "-1,000.00" under Payments.
 */
jest.mock('@react-pdf/renderer', () => ({
  renderToBuffer: jest.fn().mockResolvedValue(Buffer.from('pdf')),
}));
jest.mock('@aibrains/pdf-renderer', () => ({ StatementPdf: () => null }));
jest.mock('../invoices/invoice-pdf.renderer', () => ({
  prewarmInvoiceRenderer: jest.fn().mockResolvedValue(undefined),
}));

import { renderToBuffer } from '@react-pdf/renderer';
import type { AccountStatement } from '@aibrains/shared-types';
import { renderStatementToPdfBuffer } from './statement-pdf.renderer';

function line(overrides: Partial<AccountStatement['lines'][number]>): AccountStatement['lines'][number] {
  return {
    date: '2026-11-11',
    entryType: 'invoice',
    referenceId: 'ref',
    description: 'entry',
    debit: 0,
    credit: 0,
    balance: 0,
    ...overrides,
  };
}

const statement: AccountStatement = {
  accountId: 'acc-1',
  studentId: 'stu-1',
  schoolId: 'school-a',
  studentName: 'Aarohi Jaiswal',
  currency: 'NPR',
  periodFrom: '2026-11-01',
  periodTo: '2026-11-30',
  previousBalance: 20000,
  lines: [
    line({ debit: 4000, balance: 24000 }),
    line({ entryType: 'payment', credit: 4000, balance: 20000 }),
    line({ entryType: 'refund', credit: -1000, balance: 21000 }),
    line({ entryType: 'write_off', debit: -1500, balance: 19500 }),
  ],
  periodCharges: 2500,
  periodPayments: 3000,
  closingBalance: 19500,
  truncated: false,
  generatedAt: '2026-11-12T00:00:00Z',
};

describe('renderStatementToPdfBuffer', () => {
  it('prints reversals as positive amounts on the other side, with totals to match', async () => {
    await renderStatementToPdfBuffer({
      statement,
      schoolName: 'Scoggins Middle School',
      branding: null,
      templateConfig: { dateFormat: 'bikram_sambat' } as any,
      locale: 'en',
    });

    const element = (renderToBuffer as jest.Mock).mock.calls[0][0];
    const { data } = element.props;
    expect(data.lines.map((l: { debit: number; credit: number }) => [l.debit, l.credit])).toEqual([
      [4000, 0],
      [0, 4000],
      [1000, 0],
      [0, 1500],
    ]);
    expect(data.periodCharges).toBe(5000);
    expect(data.periodPayments).toBe(5500);
    expect(data.previousBalance + data.periodCharges - data.periodPayments).toBe(data.closingBalance);
  });
});
