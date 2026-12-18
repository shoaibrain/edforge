/**
 * The invoice CSV export carries credits and adjustments as their own
 * column, so Grand Total − Credits/Adjustments − Amount Paid = Amount Due on
 * every row.
 */

import { InvoicesService } from './invoices.service';

async function rows(items: Record<string, unknown>[]): Promise<string[]> {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn().mockResolvedValue({ items, hasMore: false }),
  };
  const service = new InvoicesService(ddb as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  const out: string[] = [];
  for await (const line of service.streamInvoicesCsvRows('school-1', { tenantId: 't', jwtToken: 'j' } as any)) out.push(line);
  return out;
}

const invoice = (over: Record<string, unknown>) => ({
  invoiceNumber: 'INV-1', studentName: 'Student', grandTotal: 4000, amountPaid: 1500, amountDue: 1500,
  status: 'partially_paid', dueDate: '2026-12-15', issuedDate: '2026-11-01', academicYear: '2083', ...over,
});

describe('InvoicesService.streamInvoicesCsvRows — credits', () => {
  it('has a Credits/Adjustments column after Grand Total', async () => {
    const [header] = await rows([]);
    expect(header.trim().split(',')).toEqual([
      'Invoice #', 'Student', 'Grand Total', 'Credits/Adjustments', 'Amount Paid', 'Amount Due',
      'Status', 'Due Date', 'Issued Date', 'Academic Year',
    ]);
  });

  it('a credited row adds up; an uncredited row shows 0', async () => {
    const [, credited, plain] = await rows([
      invoice({ amountCredited: 1000 }),
      invoice({ invoiceNumber: 'INV-2', amountDue: 2500 }),
    ]);
    const money = (line: string) => line.split(',').slice(2, 6).map(Number);
    expect(money(credited)).toEqual([4000, 1000, 1500, 1500]);
    expect(money(plain)).toEqual([4000, 0, 1500, 2500]);
    for (const [total, credit, paid, due] of [money(credited), money(plain)]) expect(total - credit - paid).toBe(due);
  });
});

describe('InvoicesService.streamInvoicesCsvRows — formula guard (#1549)', () => {
  it('a student name a spreadsheet would run is written as text', async () => {
    const [, line] = await rows([invoice({ studentName: '=HYPERLINK("http://x.test","click")' })]);
    expect(line).toContain(`,"'=HYPERLINK(""http://x.test"",""click"")",`);
  });

  it('amounts stay numbers, including a negative one', async () => {
    const [, line] = await rows([invoice({ amountDue: -250 })]);
    expect(line.split(',')[5]).toBe('-250');
  });
});

describe('InvoicesService.streamInvoicesCsvRows — saved group (#1948)', () => {
  it('keeps only the given students\' invoices', async () => {
    const ddb = { getClient: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items: [invoice({ studentId: 'a' }), invoice({ invoiceNumber: 'INV-2', studentId: 'b' })], hasMore: false }) };
    const service = new InvoicesService(ddb as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const out: string[] = [];
    for await (const line of service.streamInvoicesCsvRows('school-1', { tenantId: 't', jwtToken: 'j' } as any, new Set(['b']))) out.push(line);
    expect(out).toHaveLength(2);
    expect(out[1].startsWith('INV-2,')).toBe(true);
  });
});
