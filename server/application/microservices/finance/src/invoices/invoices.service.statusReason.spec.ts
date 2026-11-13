/**
 * FIN-5.2 — a cancel or write-off carries its reason in the status-history
 * entry and the audit row. `notes` changes only when `notes` is sent, so a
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

  it('without a reason the history entry carries none, and the change is logged for FIN-5.3', async () => {
    const { service, dynamoDBClient } = makeService('draft');
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

    await service.update('school-1', 'inv-1', { status: 'cancelled' } as any, ctx);

    const values = dynamoDBClient.updateItem.mock.calls[0][4];
    expect(values[':historyEntry'][0]).not.toHaveProperty('reason');
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ action: 'invoice.status_change_without_reason', to: 'cancelled' }));
  });

  it('issued → overdue needs no reason and logs nothing', async () => {
    const { service } = makeService('issued');
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

    await service.update('school-1', 'inv-1', { status: 'overdue' } as any, ctx);

    expect(warn).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'invoice.status_change_without_reason' }));
  });
});
