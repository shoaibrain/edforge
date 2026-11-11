/**
 * A plain edit may not issue an invoice or mark it paid.
 *
 * `update()` writes no ledger entry for those changes, so allowing them
 * would change what a family owes with nothing behind it: an "issued"
 * invoice with no debit, or a "paid" invoice with no payment.
 */

import { InvoicesService } from './invoices.service';
import { FinanceErrors } from '../common/errors/finance-errors';

const ctx = { tenantId: 'tenant-1', userId: 'op-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

function makeService(status: string) {
  const invoice = {
    tenantId: 'tenant-1',
    entityKey: 'INVOICE#school-1#inv-1',
    invoiceId: 'inv-1',
    studentId: 'stu-1',
    status,
    amountDue: 4100,
    grandTotal: 4100,
    dueDate: '2026-10-15',
    version: 1,
  };
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('t'),
    getItem: jest.fn().mockResolvedValue(invoice),
    updateItem: jest.fn().mockResolvedValue({ ...invoice, lineItems: [] }),
    transactWrite: jest.fn(),
  };
  const service = new InvoicesService(
    dynamoDBClient as any,
    { publishInvoiceStatusChanged: jest.fn().mockResolvedValue(undefined) } as any,
    {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
  );
  return { service, dynamoDBClient };
}

describe('InvoicesService.update — status changes a plain edit may not make', () => {
  it.each([
    ['draft', 'issued'],
    ['draft', 'paid'],
    ['issued', 'paid'],
    ['issued', 'partially_paid'],
    ['partially_paid', 'paid'],
    ['overdue', 'paid'],
    ['overdue', 'partially_paid'],
  ])('refuses %s → %s and writes nothing', async (from, to) => {
    const { service, dynamoDBClient } = makeService(from);

    await expect(
      service.update('school-1', 'inv-1', { status: to } as any, ctx),
    ).rejects.toMatchObject({ response: { code: FinanceErrors.INVOICE_STATUS_TRANSITION } });

    expect(dynamoDBClient.updateItem).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('still allows issued → overdue, which moves no money', async () => {
    const { service, dynamoDBClient } = makeService('issued');

    await service.update('school-1', 'inv-1', { status: 'overdue' } as any, ctx);

    expect(dynamoDBClient.updateItem).toHaveBeenCalledTimes(1);
  });

  it('still allows notes and due date without a status', async () => {
    const { service, dynamoDBClient } = makeService('issued');

    await service.update('school-1', 'inv-1', { notes: 'call the family' } as any, ctx);

    expect(dynamoDBClient.updateItem).toHaveBeenCalledTimes(1);
  });
});
