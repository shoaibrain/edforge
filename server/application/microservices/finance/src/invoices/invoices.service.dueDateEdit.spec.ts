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
  return { expression: expression as string, values: values as Record<string, any> };
}

describe('InvoicesService.update — due date edits', () => {
  it('moves the key to the new date under the same status', async () => {
    const { expression, values } = await edit({}, { dueDate: '2026-08-01' });
    expect(expression).toContain('gsi1sk = :gsi1sk');
    expect(values[':gsi1sk']).toBe('INVOICE#issued#2026-08-01');
    expect(values[':newStatus']).toBeUndefined();
  });

  it.each([
    [0, 'issued'],
    [3000, 'partially_paid'],
  ])('an overdue bill with %s paid, moved to today or later, becomes %s', async (amountPaid, status) => {
    const { values } = await edit({ status: 'overdue', amountPaid }, { dueDate: '2026-07-10' });
    expect(values[':newStatus']).toBe(status);
    expect(values[':gsi1sk']).toBe(`INVOICE#${status}#2026-07-10`);
    expect(values[':historyEntry']).toMatchObject([{ from: 'overdue', to: status }]);
  });

  it('an overdue bill moved to a date already past stays overdue', async () => {
    const { values } = await edit({ status: 'overdue' }, { dueDate: '2026-07-09' });
    expect(values[':newStatus']).toBeUndefined();
    expect(values[':gsi1sk']).toBe('INVOICE#overdue#2026-07-09');
  });

  it('leaves the key alone when only notes change', async () => {
    const { expression } = await edit({}, { notes: 'called the family' });
    expect(expression).not.toContain('gsi1sk');
  });
});
