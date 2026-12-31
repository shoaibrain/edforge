/**
 * GSI1SK is INVOICE#{status}#{dueDate}: a due-date edit has to move it, and an
 * overdue bill given a later date stops being marked overdue.
 */
import { InvoicesService } from './invoices.service';

const SCHOOL = 'school-1';
const ctx = { tenantId: 'tenant-1', userId: 'operator-9', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

async function edit(invoice: Record<string, unknown>, dto: Record<string, unknown>) {
  const existing = {
    tenantId: 'tenant-1', invoiceId: 'inv-1', schoolId: SCHOOL, version: 3,
    status: 'issued', dueDate: '2026-06-01', amountPaid: 0, amountDue: 8800, lineItems: [], ...invoice,
  };
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(existing),
    updateItem: jest.fn().mockResolvedValue(existing),
    getTableName: jest.fn().mockReturnValue('table'),
    transactWrite: jest.fn().mockResolvedValue(undefined),
  };
  const none = { getSchoolName: jest.fn().mockResolvedValue(null), publishInvoiceStatusChanged: jest.fn().mockResolvedValue(undefined) };
  const service = new InvoicesService(
    dynamoDBClient as any, none as any, none as any, {} as any, {} as any, {} as any, {} as any, {} as any,
  );
  jest.spyOn(service as any, 'schoolToday').mockResolvedValue('2026-07-10');
  await service.update(SCHOOL, 'inv-1', dto as any, ctx);
  expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  const [, , , expression, values] = dynamoDBClient.updateItem.mock.calls[0];
  return {
    expression: expression as string,
    values: values as Record<string, any>,
    publishInvoiceStatusChanged: none.publishInvoiceStatusChanged,
  };
}

describe('InvoicesService.update — due date edits', () => {
  it('moves the key to the new date under the same status', async () => {
    const { expression, values, publishInvoiceStatusChanged } = await edit({}, { dueDate: '2026-08-01' });
    expect(expression).toContain('gsi1sk = :gsi1sk');
    expect(values[':gsi1sk']).toBe('INVOICE#issued#2026-08-01');
    expect(values[':newStatus']).toBeUndefined();
    expect(publishInvoiceStatusChanged).not.toHaveBeenCalled();
  });

  it.each([
    [0, 'issued', '2026-07-10'],
    [3000, 'partially_paid', '2026-08-01'],
  ])('an overdue bill with %s paid, moved to %s, becomes %s and publishes InvoiceStatusChanged (#2841)', async (amountPaid, status, dueDate) => {
    const { values, publishInvoiceStatusChanged } = await edit({ status: 'overdue', amountPaid }, { dueDate });
    expect(values[':newStatus']).toBe(status);
    expect(values[':gsi1sk']).toBe(`INVOICE#${status}#${dueDate}`);
    expect(values[':historyEntry']).toMatchObject([{ from: 'overdue', to: status }]);
    expect(publishInvoiceStatusChanged).toHaveBeenCalledTimes(1);
    expect(publishInvoiceStatusChanged).toHaveBeenCalledWith('tenant-1', SCHOOL, 'inv-1', 'overdue', status);
  });

  it('an overdue bill moved to a date already past stays overdue and publishes no status event', async () => {
    const { values, publishInvoiceStatusChanged } = await edit({ status: 'overdue' }, { dueDate: '2026-07-09' });
    expect(values[':newStatus']).toBeUndefined();
    expect(values[':gsi1sk']).toBe('INVOICE#overdue#2026-07-09');
    expect(publishInvoiceStatusChanged).not.toHaveBeenCalled();
  });

  it('leaves the key alone when only notes change and publishes no status event', async () => {
    const { expression, publishInvoiceStatusChanged } = await edit({}, { notes: 'called the family' });
    expect(expression).not.toContain('gsi1sk');
    expect(publishInvoiceStatusChanged).not.toHaveBeenCalled();
  });

  it('publishes InvoiceStatusChanged once on an explicit status transition', async () => {
    const { publishInvoiceStatusChanged } = await edit({ status: 'issued' }, { status: 'overdue' });
    expect(publishInvoiceStatusChanged).toHaveBeenCalledTimes(1);
    expect(publishInvoiceStatusChanged).toHaveBeenCalledWith('tenant-1', SCHOOL, 'inv-1', 'issued', 'overdue');
  });
});
