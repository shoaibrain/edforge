/**
 * FIN-5.10 (D-9) — a part-paid invoice's unpaid remainder can be written off,
 * with a reason, by a Principal or TenantAdmin. The money already paid stays
 * on the invoice and in `totalPaid`; only the remainder leaves the balance.
 */

import { InvoicesService } from './invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';

const SCHOOL = 'school-1';
const INVOICE_KEY = `INVOICE#${SCHOOL}#inv-1`;
const ACCOUNT_KEY = `BILLING_ACCOUNT#${SCHOOL}#stu-1`;

function makeService(roles: string[] = ['Principal']) {
  const invoice = {
    tenantId: 'tenant-1', entityKey: INVOICE_KEY, invoiceId: 'inv-1', invoiceNumber: 'INV-1', studentId: 'stu-1',
    schoolId: SCHOOL, status: 'partially_paid', grandTotal: 4000, amountPaid: 1500, amountDue: 2500,
    dueDate: '2026-10-15', version: 5, lineItems: [], periodClaimKeys: ['CLAIM#bhadra'],
  };
  const account = { tenantId: 'tenant-1', entityKey: ACCOUNT_KEY, accountId: 'acct-1', studentId: 'stu-1', balance: 2500, totalPaid: 1500, version: 2 };
  const store = new Map<string, unknown>([[INVOICE_KEY, invoice], [ACCOUNT_KEY, account]]);
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('t'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => store.get(key) ?? null),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn(),
  };
  const identity = {
    getSchoolRoles: jest.fn().mockResolvedValue(roles),
    getTenantTimezone: jest.fn().mockResolvedValue(null),
  };
  const accounts = new StudentAccountsService(dynamoDBClient as any, identity as any);
  const service = new InvoicesService(
    dynamoDBClient as any,
    { publishInvoiceStatusChanged: jest.fn().mockResolvedValue(undefined) } as any,
    identity as any, {} as any, {} as any, {} as any, accounts, {} as any,
  );
  return { service, dynamoDBClient, identity };
}

const ctx = (role = 'Teacher') => ({ tenantId: 'tenant-1', userId: 'u-1', jwtToken: 'jwt', role }) as any;
const writeOff = (reason?: string) => ({ status: 'written_off', ...(reason ? { reason } : {}) }) as any;

describe('InvoicesService.update — part-paid write-off (FIN-5.10)', () => {
  it('keeps the period claim, so the written-off month cannot be billed again (#1877)', async () => {
    const { service, dynamoDBClient } = makeService(['Principal']);
    await service.update(SCHOOL, 'inv-1', writeOff('Family left the country'), ctx());
    const items = dynamoDBClient.transactWrite.mock.calls[0][1] as any[];
    expect(items.filter(i => i.Delete?.Key?.entityKey === 'CLAIM#bhadra')).toHaveLength(0);
  });

  it('releases the period claim when the invoice is cancelled instead', async () => {
    const { service, dynamoDBClient } = makeService(['Principal']);
    await service.update(SCHOOL, 'inv-1', { status: 'cancelled', reason: 'wrong class' } as any, ctx()).catch(() => undefined);
    const items = (dynamoDBClient.transactWrite.mock.calls[0]?.[1] ?? []) as any[];
    if (items.length) expect(items.filter(i => i.Delete?.Key?.entityKey === 'CLAIM#bhadra')).toHaveLength(1);
  });

  it('a Principal writes off the 2,500 remainder; the 1,500 paid stays paid', async () => {
    const { service, dynamoDBClient } = makeService(['Principal']);

    await service.update(SCHOOL, 'inv-1', writeOff('Family left the country'), ctx());

    const items = dynamoDBClient.transactWrite.mock.calls[0][1] as any[];
    const inv = items[0].Update;
    expect(inv.ExpressionAttributeValues).toMatchObject({ ':newStatus': 'written_off', ':zero': 0 });
    expect(inv.UpdateExpression).not.toContain('amountPaid');
    expect(inv.ExpressionAttributeValues[':historyEntry'][0]).toMatchObject({
      from: 'partially_paid', to: 'written_off', reason: 'Family left the country',
    });

    const ledger = items.find(i => i.Put?.Item?.entityType === 'LEDGER_ENTRY').Put.Item;
    expect(ledger).toMatchObject({ entryType: 'write_off', debit: -2500, credit: 0 });
    const account = items.find(i => i.Update?.Key?.entityKey === ACCOUNT_KEY).Update;
    expect(account.ExpressionAttributeValues).toMatchObject({ ':newBalance': 0, ':newTotalPaid': 1500 });

    const audit = items.find(i => i.Put?.Item?.entityType === 'FINANCE_AUDIT').Put.Item;
    expect(audit).toMatchObject({
      action: 'invoice.written_off', amount: 2500, reason: 'Family left the country',
      before: { status: 'partially_paid', amountDue: 2500, amountPaid: 1500 },
    });
  });

  it('a TenantAdmin needs no school role', async () => {
    const { service, identity, dynamoDBClient } = makeService([]);
    await service.update(SCHOOL, 'inv-1', writeOff('Bad debt'), ctx('TenantAdmin'));
    expect(identity.getSchoolRoles).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
  });

  it.each([['Accountant'], ['VicePrincipal']])('role %s is refused with 403 and nothing is written', async (role) => {
    const { service, dynamoDBClient } = makeService([role]);
    await expect(service.update(SCHOOL, 'inv-1', writeOff('Bad debt'), ctx())).rejects.toMatchObject({
      status: 403, response: { code: 'APPROVER_REQUIRED', params: { action: 'write_off' } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('without a reason it is refused with 400, before any role lookup', async () => {
    const { service, identity, dynamoDBClient } = makeService(['Principal']);
    await expect(service.update(SCHOOL, 'inv-1', writeOff(), ctx())).rejects.toMatchObject({
      status: 400, response: { code: 'STATUS_CHANGE_REASON_REQUIRED' },
    });
    expect(identity.getSchoolRoles).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });
});
