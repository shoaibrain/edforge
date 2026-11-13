/**
 * FIN-5.2 — a cancel or write-off carries its reason in the status-history
 * entry and the audit row. FIN-5.3 — and cannot be made without one. `notes` changes only when `notes` is sent, so a
 * reason never overwrites what the operator wrote there (S-06).
 */

import { InvoicesService } from './invoices.service';
import { updateInvoiceSchema } from '@aibrains/shared-types';

const ctx = { tenantId: 'tenant-1', userId: 'op-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

function makeService(status: string, extra: Record<string, unknown> = {}) {
  const invoice = {
    tenantId: 'tenant-1',
    entityKey: 'INVOICE#school-1#inv-1',
    invoiceId: 'inv-1',
    invoiceNumber: 'INV-1',
    studentId: 'stu-1',
    schoolId: 'school-1',
    status,
    amountDue: 0,
    amountPaid: 0,
    grandTotal: 4100,
    dueDate: '2026-10-15',
    notes: 'original note',
    version: 1,
    ...extra,
  };
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('t'),
    getItem: jest.fn().mockResolvedValue(invoice),
    updateItem: jest.fn().mockResolvedValue({ ...invoice, lineItems: [] }),
    transactWrite: jest.fn().mockResolvedValue(undefined),
  };
  const service = new InvoicesService(
    dynamoDBClient as any,
    { publishInvoiceStatusChanged: jest.fn().mockResolvedValue(undefined) } as any,
    {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
  );
  return { service, dynamoDBClient };
}

describe('updateInvoiceSchema — reason', () => {
  it('accepts an optional reason and refuses a blank one', () => {
    expect(updateInvoiceSchema.safeParse({ status: 'cancelled', reason: 'Duplicate invoice' }).success).toBe(true);
    expect(updateInvoiceSchema.safeParse({ status: 'cancelled' }).success).toBe(true);
    expect(updateInvoiceSchema.safeParse({ status: 'cancelled', reason: '   ' }).success).toBe(false);
  });
});

describe('InvoicesService.update — reason (FIN-5.2)', () => {
  it('stores the reason in the status-history entry and leaves notes alone', async () => {
    const { service, dynamoDBClient } = makeService('draft');

    await service.update('school-1', 'inv-1', { status: 'cancelled', reason: 'Raised twice' } as any, ctx);

    const [, , , expr, values] = dynamoDBClient.updateItem.mock.calls[0];
    expect(values[':historyEntry'][0]).toMatchObject({ from: 'draft', to: 'cancelled', reason: 'Raised twice' });
    expect(expr).not.toContain('notes =');
    expect(values[':notes']).toBeUndefined();
  });

  it('a posted invoice puts the reason on its audit row, not the notes', async () => {
    const { service, dynamoDBClient } = makeService('issued', { amountDue: 0 });

    await service.update(
      'school-1',
      'inv-1',
      { status: 'cancelled', reason: 'Wrong student', notes: 'kept' } as any,
      ctx,
    );

    const items = dynamoDBClient.transactWrite.mock.calls[0][1];
    const audit = items.find((i: any) => i.Put?.Item?.entityType === 'FINANCE_AUDIT');
    expect(audit.Put.Item).toMatchObject({ action: 'invoice.cancelled', reason: 'Wrong student' });
    const update = items[0].Update;
    expect(update.ExpressionAttributeValues[':notes']).toBe('kept');
    expect(update.ExpressionAttributeValues[':historyEntry'][0].reason).toBe('Wrong student');
  });

  it.each([
    ['draft', 'cancelled'],
    ['issued', 'cancelled'],
    ['overdue', 'written_off'],
  ])('FIN-5.3: %s → %s without a reason is refused with 400 and nothing is written', async (from, to) => {
    const { service, dynamoDBClient } = makeService(from);

    await expect(service.update('school-1', 'inv-1', { status: to } as any, ctx)).rejects.toMatchObject({
      status: 400,
      response: { code: 'STATUS_CHANGE_REASON_REQUIRED' },
    });
    expect(dynamoDBClient.updateItem).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('issued → overdue needs no reason', async () => {
    const { service, dynamoDBClient } = makeService('issued');

    await service.update('school-1', 'inv-1', { status: 'overdue' } as any, ctx);

    expect(dynamoDBClient.updateItem).toHaveBeenCalledTimes(1);
  });
});
