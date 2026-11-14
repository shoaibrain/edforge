/**
 * Concessions policy — voiding or refunding money that sits on a written-off
 * invoice also takes that money off the family's balance (the leg posts a
 * negative debit), so it needs a Principal or TenantAdmin. The same reversal
 * on a live invoice stays with finance staff.
 */

import { Logger } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { InvoicesService } from '../invoices/invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import type { PaymentEntity } from '../common/entities/payment.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const STUDENT = 'student-1';
const KEY = '7b3e1c2a-4d5f-4a6b-9c8d-0e1f2a3b4c5d';

const ctx = (role = 'Accountant') => ({ tenantId: TENANT, userId: 'user-1', jwtToken: 'jwt', role, schoolId: SCHOOL }) as any;

function payment(): PaymentEntity {
  return {
    tenantId: TENANT,
    entityKey: `PAYMENT#${SCHOOL}#pay-1`,
    entityType: 'PAYMENT',
    paymentId: 'pay-1',
    invoiceId: 'inv-1',
    studentAccountId: `acct-${STUDENT}`,
    schoolId: SCHOOL,
    studentId: STUDENT,
    amount: 1500,
    currency: 'NPR',
    gateway: 'cash',
    status: 'completed',
    receiptNumber: 'RCP-0001',
    metadata: {},
    refunds: [],
    version: 3,
  } as PaymentEntity;
}

function invoice(status: InvoiceEntity['status']): InvoiceEntity {
  const dead = status === 'written_off';
  return {
    tenantId: TENANT,
    entityKey: `INVOICE#${SCHOOL}#inv-1`,
    entityType: 'INVOICE',
    invoiceId: 'inv-1',
    invoiceNumber: 'INV-1',
    studentId: STUDENT,
    schoolId: SCHOOL,
    grandTotal: 4000,
    amountPaid: 1500,
    amountDue: dead ? 0 : 2500,
    dueDate: '2026-08-15',
    status,
    version: 2,
  } as InvoiceEntity;
}

const account = {
  tenantId: TENANT,
  entityKey: `BILLING_ACCOUNT#${SCHOOL}#${STUDENT}`,
  entityType: 'BILLING_ACCOUNT',
  accountId: `acct-${STUDENT}`,
  schoolId: SCHOOL,
  studentId: STUDENT,
  balance: 0,
  totalPaid: 1500,
  version: 7,
};

function build(status: InvoiceEntity['status'], roles: string[]) {
  const rows = [payment(), invoice(status), account];
  const byKey = new Map<string, unknown>(rows.map(r => [r.entityKey, r]));
  const dynamoDBClient: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => byKey.get(key) ?? null),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) =>
      keys.map(k => byKey.get(k.entityKey)).filter(Boolean),
    ),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn(),
    getTableName: jest.fn().mockReturnValue('t'),
  };
  const accounts = new StudentAccountsService(dynamoDBClient, { getTenantTimezone: jest.fn().mockResolvedValue(null) } as any);
  const invoices = new InvoicesService(dynamoDBClient, {} as any, {} as any, {} as any, {} as any, {} as any, accounts, {} as any);
  const identity = { getSchoolRoles: jest.fn().mockResolvedValue(roles), getRefundApprovalPolicy: jest.fn().mockResolvedValue({ enabled: false, threshold: 0 }) };
  const service = new PaymentsService(
    dynamoDBClient,
    { publishRefundProcessed: jest.fn().mockResolvedValue(undefined), publishPaymentVoided: jest.fn() } as any,
    {} as any,
    invoices,
    accounts,
    {} as any,
    {} as any,
    identity as any,
    {} as any,
  );
  return { service, dynamoDBClient, identity };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('reversal on a written-off invoice needs an approver', () => {
  const refund = { amount: 500, reason: 'Overpaid', idempotencyKey: KEY } as any;

  it.each([
    ['void', (s: PaymentsService, c: any) => s.voidPayment(SCHOOL, 'pay-1', 'bounced cheque', c)],
    ['refund', (s: PaymentsService, c: any) => s.refund(SCHOOL, 'pay-1', refund, c)],
  ])('an Accountant %s is refused with 403 APPROVER_REQUIRED and nothing is written', async (_name, act) => {
    const { service, dynamoDBClient } = build('written_off', ['Accountant']);
    await expect(act(service, ctx())).rejects.toMatchObject({
      status: 403,
      response: { code: 'APPROVER_REQUIRED', params: { action: 'reversal_on_written_off' } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('a Principal voids it; the leg posts the write_off negative debit', async () => {
    const { service, dynamoDBClient } = build('written_off', ['Principal']);
    await service.voidPayment(SCHOOL, 'pay-1', 'bounced cheque', ctx('Principal'));
    const items = dynamoDBClient.transactWrite.mock.calls[0][1] as any[];
    const ledger = items.filter(i => i.Put?.Item?.entityType === 'LEDGER_ENTRY').map(i => i.Put.Item);
    expect(ledger.map(e => [e.entryType, e.debit])).toContainEqual(['write_off', -1500]);
  });

  it('a TenantAdmin needs no school role', async () => {
    const { service, dynamoDBClient, identity } = build('written_off', []);
    await service.voidPayment(SCHOOL, 'pay-1', 'bounced cheque', ctx('TenantAdmin'));
    expect(identity.getSchoolRoles).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
  });

  it('an Accountant still voids a payment on a live invoice, with no role lookup', async () => {
    const { service, dynamoDBClient, identity } = build('partially_paid', ['Accountant']);
    await service.voidPayment(SCHOOL, 'pay-1', 'bounced cheque', ctx());
    expect(identity.getSchoolRoles).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
  });
});
