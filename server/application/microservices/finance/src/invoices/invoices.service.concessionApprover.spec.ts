/**
 * Concessions policy (owner, 2026-11-13) on a plain status change: every
 * write-off and every cancel of an OVERDUE invoice needs a Principal or
 * TenantAdmin. Cancelling an issued, not-yet-due invoice stays with finance
 * staff.
 */

import { InvoicesService } from './invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import { assertConcessionApprover } from '../common/utils/concession-approver';

const SCHOOL = 'school-1';
const INVOICE_KEY = `INVOICE#${SCHOOL}#inv-1`;
const ACCOUNT_KEY = `BILLING_ACCOUNT#${SCHOOL}#stu-1`;

function makeService(status: string, roles: string[]) {
  const invoice = {
    tenantId: 'tenant-1', entityKey: INVOICE_KEY, invoiceId: 'inv-1', invoiceNumber: 'INV-1', studentId: 'stu-1',
    schoolId: SCHOOL, status, grandTotal: 4000, amountPaid: 0, amountDue: 4000,
    dueDate: '2026-10-15', version: 5, lineItems: [],
  };
  const account = { tenantId: 'tenant-1', entityKey: ACCOUNT_KEY, accountId: 'acct-1', studentId: 'stu-1', balance: 4000, totalPaid: 0, version: 2 };
  const store = new Map<string, unknown>([[INVOICE_KEY, invoice], [ACCOUNT_KEY, account]]);
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('t'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => store.get(key) ?? null),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn().mockResolvedValue({ Attributes: invoice }),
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
const wrote = (ddb: { transactWrite: jest.Mock; updateItem: jest.Mock }) =>
  ddb.transactWrite.mock.calls.length + ddb.updateItem.mock.calls.length;

describe('assertConcessionApprover', () => {
  const identity = (roles: string[]) => ({ getSchoolRoles: jest.fn().mockResolvedValue(roles) });

  it('admits a Principal at the school and a TenantAdmin without a lookup', async () => {
    await expect(assertConcessionApprover(identity(['Teacher', 'Principal']), SCHOOL, ctx(), 'write_off')).resolves.toBeUndefined();
    const none = identity([]);
    await expect(assertConcessionApprover(none, SCHOOL, ctx('TenantAdmin'), 'write_off')).resolves.toBeUndefined();
    expect(none.getSchoolRoles).not.toHaveBeenCalled();
  });

  it.each([[['Accountant']], [['VicePrincipal']], [[]]])('refuses %j with 403 APPROVER_REQUIRED naming the action', async (roles) => {
    await expect(assertConcessionApprover(identity(roles), SCHOOL, ctx(), 'credit_note_create')).rejects.toMatchObject({
      status: 403,
      response: { code: 'APPROVER_REQUIRED', params: { action: 'credit_note_create' } },
    });
  });

  it('passes an identity outage through (503), never treating it as approval', async () => {
    const outage = Object.assign(new Error('down'), { status: 503 });
    const failing = { getSchoolRoles: jest.fn().mockRejectedValue(outage) };
    await expect(assertConcessionApprover(failing, SCHOOL, ctx(), 'write_off')).rejects.toBe(outage);
  });
});

describe('InvoicesService.update — concessions', () => {
  it('an Accountant cannot write off an overdue invoice', async () => {
    const { service, dynamoDBClient } = makeService('overdue', ['Accountant']);
    await expect(
      service.update(SCHOOL, 'inv-1', { status: 'written_off', reason: 'Bad debt' } as any, ctx()),
    ).rejects.toMatchObject({ status: 403, response: { code: 'APPROVER_REQUIRED', params: { action: 'write_off' } } });
    expect(wrote(dynamoDBClient)).toBe(0);
  });

  it('a Principal writes off an overdue invoice', async () => {
    const { service, dynamoDBClient } = makeService('overdue', ['Principal']);
    await service.update(SCHOOL, 'inv-1', { status: 'written_off', reason: 'Bad debt' } as any, ctx());
    expect(wrote(dynamoDBClient)).toBe(1);
  });

  it('an Accountant cannot cancel an overdue invoice (the bypass of the write-off rule)', async () => {
    const { service, dynamoDBClient } = makeService('overdue', ['Accountant']);
    await expect(
      service.update(SCHOOL, 'inv-1', { status: 'cancelled', reason: 'Raised in error' } as any, ctx()),
    ).rejects.toMatchObject({ status: 403, response: { code: 'APPROVER_REQUIRED', params: { action: 'cancel_overdue' } } });
    expect(wrote(dynamoDBClient)).toBe(0);
  });

  it('a Principal cancels an overdue invoice', async () => {
    const { service, dynamoDBClient } = makeService('overdue', ['Principal']);
    await service.update(SCHOOL, 'inv-1', { status: 'cancelled', reason: 'Raised in error' } as any, ctx());
    expect(wrote(dynamoDBClient)).toBe(1);
  });

  it('an Accountant still cancels an issued, not-yet-due invoice, with no role lookup', async () => {
    const { service, dynamoDBClient, identity } = makeService('issued', ['Accountant']);
    await service.update(SCHOOL, 'inv-1', { status: 'cancelled', reason: 'Raised in error' } as any, ctx());
    expect(identity.getSchoolRoles).not.toHaveBeenCalled();
    expect(wrote(dynamoDBClient)).toBe(1);
  });
});
