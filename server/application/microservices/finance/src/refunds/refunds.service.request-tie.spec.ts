/**
 * #655 — a refund made for a refund request carries the request's id, closes
 * it in the same transaction, and (while finMoneyApprovals is on) a request is
 * never closed by a refund that was not made for it.
 */

import { Logger } from '@nestjs/common';
import { PaymentsService } from '../payments/payments.service';
import { RefundsService } from './refunds.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import { InvoicesService } from '../invoices/invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import type { PaymentEntity } from '../common/entities/payment.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';

const SCHOOL = 'school-1';
const KEY = '3f1d0a34-9f47-4a3b-8b3c-2f4f4d1c9e01';
const ctx = { tenantId: 'tenant-1', userId: 'op-1', jwtToken: 'jwt', role: 'Accountant', schoolId: SCHOOL } as any;

function invoice(overrides: Partial<InvoiceEntity> = {}): InvoiceEntity {
  return {
    tenantId: 'tenant-1',
    entityKey: `INVOICE#${SCHOOL}#inv-1`,
    entityType: 'INVOICE',
    invoiceId: 'inv-1',
    invoiceNumber: 'INV-1',
    studentId: 'stu-1',
    schoolId: SCHOOL,
    lineItems: [],
    grandTotal: 4000,
    amountPaid: 4000,
    amountDue: 0,
    dueDate: '2026-12-15',
    status: 'paid',
    version: 4,
    ...overrides,
  } as InvoiceEntity;
}

function payment(overrides: Partial<PaymentEntity> = {}): PaymentEntity {
  return {
    tenantId: 'tenant-1',
    entityKey: `PAYMENT#${SCHOOL}#pay-1`,
    entityType: 'PAYMENT',
    paymentId: 'pay-1',
    invoiceId: 'inv-1',
    studentId: 'stu-1',
    schoolId: SCHOOL,
    amount: 4000,
    currency: 'NPR',
    gateway: 'cash',
    status: 'completed',
    receiptNumber: 'RCP-1',
    refunds: [],
    version: 2,
    ...overrides,
  } as PaymentEntity;
}

const approved = (overrides: Record<string, unknown> = {}) => ({
  tenantId: 'tenant-1',
  entityKey: `REFUND#${SCHOOL}#refund-1`,
  entityType: 'REFUND_REQUEST',
  refundId: 'refund-1',
  paymentId: 'pay-1',
  invoiceId: 'inv-1',
  studentId: 'stu-1',
  schoolId: SCHOOL,
  amount: 1000,
  currency: 'NPR',
  reason: 'overcharged',
  requestedBy: 'acct-1',
  requestedAt: '2026-12-01T00:00:00Z',
  status: 'processing',
  version: 2,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  ...overrides,
}) as Record<string, unknown>;

const rules = (on: boolean) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: on ? { 'finMoneyApprovals@tenant:tenant-1': 'on' } : {} });
};
const saved = process.env.CORE_FLAGS_JSON;
const handRefund = { id: 'hand-1', paymentId: 'pay-1', amount: 1000, reason: 'by hand', status: 'completed' as const, refundedAt: null, createdAt: '2026-12-02T00:00:00Z' };

const account = { tenantId: 'tenant-1', entityKey: `BILLING_ACCOUNT#${SCHOOL}#stu-1`, accountId: 'acct-1', studentId: 'stu-1', balance: 0, totalPaid: 4000, version: 9 } as BillingAccountEntity;

function makeService(pay: PaymentEntity = payment(), request: Record<string, unknown> = approved(), extra: Array<[string, unknown]> = []) {
  const inv = invoice();
  const roles = ['Principal'];
  const store = new Map<string, unknown>([[pay.entityKey, pay], [inv.entityKey, inv], [account.entityKey, account], [request.entityKey as string, request], ...extra]);
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('t'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => store.get(key) ?? null),
    batchGetItems: jest.fn(async (_c: unknown, keys: { entityKey: string }[]) => keys.map(k => store.get(k.entityKey)).filter(Boolean)),
    transactWrite: jest.fn(async (_c: unknown, items: any[]) => {
      if (items.some((i) => i.Update?.Key.entityKey === request.entityKey)) {
        store.set(request.entityKey as string, { ...request, status: 'completed' });
      }
    }),
    updateItemWithAudit: jest.fn(async (..._a: unknown[]) => ({ ...request, status: 'completed' })),
    queryGSI: jest.fn(async () => ({ items: [request], hasMore: false })),
  };
  const accounts = new StudentAccountsService(dynamoDBClient as any, { getTenantTimezone: jest.fn().mockResolvedValue(null) } as any);
  const invoices = new InvoicesService(dynamoDBClient as any, {} as any, {} as any, {} as any, {} as any, {} as any, accounts, {} as any);
  const identity = { getSchoolRoles: jest.fn().mockResolvedValue(roles) };
  const service = new PaymentsService(
    dynamoDBClient as any,
    { publishRefundProcessed: jest.fn().mockResolvedValue(undefined) } as any,
    {} as any,
    invoices,
    accounts,
    {} as any,
    {} as any,
    identity as any,
    {} as any,
  );
  const refunds = new RefundsService(dynamoDBClient as any, service, identity as any);
  return { service, refunds, dynamoDBClient };
}

const tx = (ddb: { transactWrite: jest.Mock }) => ddb.transactWrite.mock.calls.at(-1)![1] as any[];

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved;
});

const paymentUpdate = (items: any[]) => items.find((i) => i.Update?.Key.entityKey === `PAYMENT#${SCHOOL}#pay-1`).Update;
const requestUpdate = (items: any[]) => items.find((i) => i.Update?.Key.entityKey === `REFUND#${SCHOOL}#refund-1`)?.Update;

describe('a refund is tied to its refund request (#655)', () => {
  it('completing writes the refund and closes the request in one transaction, the refund naming the request', async () => {
    rules(true);
    const { refunds, dynamoDBClient } = makeService();
    const result = await refunds.complete(SCHOOL, 'refund-1', ctx);
    expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
    expect(dynamoDBClient.updateItemWithAudit).not.toHaveBeenCalled();
    const items = tx(dynamoDBClient);
    expect(paymentUpdate(items).ExpressionAttributeValues[':refunds'][0]).toMatchObject({ amount: 1000, refundRequestId: 'refund-1' });
    expect(paymentUpdate(items).ExpressionAttributeValues[':closed']).toBe(100000);
    expect(paymentUpdate(items).ConditionExpression).toContain('attribute_not_exists(refundRequestsClosedPaisa)');
    expect(requestUpdate(items).ExpressionAttributeValues[':newStatus']).toBe('completed');
    expect(result).toMatchObject({ id: 'refund-1', status: 'completed' });
  });

  it('a later close is conditioned on the count it read', async () => {
    rules(true);
    const { refunds, dynamoDBClient } = makeService(payment({ refundRequestsClosedPaisa: 50000, refunds: [{ ...handRefund, amount: 500, refundRequestId: 'refund-0' }], status: 'partially_refunded' }));
    await refunds.complete(SCHOOL, 'refund-1', ctx);
    const update = paymentUpdate(tx(dynamoDBClient));
    expect(update.ConditionExpression).toContain('refundRequestsClosedPaisa = :before');
    expect(update.ExpressionAttributeValues).toMatchObject({ ':before': 50000, ':closed': 150000 });
  });

  it('a refund made before the request was raised does not close it', async () => {
    rules(true);
    const earlier = { ...handRefund, createdAt: '2026-11-01T00:00:00Z' };
    const { refunds, dynamoDBClient } = makeService(payment({ refunds: [earlier], status: 'partially_refunded' }));
    await refunds.complete(SCHOOL, 'refund-1', ctx);
    const written = paymentUpdate(tx(dynamoDBClient)).ExpressionAttributeValues[':refunds'];
    expect(written).toHaveLength(2);
    expect(written[1]).toMatchObject({ refundRequestId: 'refund-1' });
  });

  it.each([1000, 600])('refuses rather than pay twice when %d was refunded by hand after the request was raised and no record ties it', async (amount) => {
    rules(true);
    const { refunds, dynamoDBClient } = makeService(payment({ refunds: [{ ...handRefund, amount }], status: 'partially_refunded' }));
    await expect(refunds.complete(SCHOOL, 'refund-1', ctx)).rejects.toMatchObject({
      status: 409,
      response: { code: FinanceErrors.REFUND_REQUEST_UNTIED_REFUND, params: { untied: amount } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    expect(dynamoDBClient.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('a refund that completing already made before it carried the id is not made again', async () => {
    rules(true);
    const earlier = { ...handRefund, id: 'made-by-complete' };
    const { refunds, service, dynamoDBClient } = makeService(payment({ refunds: [earlier], status: 'partially_refunded' }));
    const key = (refunds as any).refundKeyFor('refund-1');
    const original = dynamoDBClient.getItem.getMockImplementation()!;
    dynamoDBClient.getItem.mockImplementation(async (c: unknown, t: string, k: string) =>
      k.includes(key) ? ({ refundId: 'made-by-complete', paymentId: 'pay-1' } as any) : original(c, t, k));
    const spy = jest.spyOn(service, 'refund');
    await refunds.complete(SCHOOL, 'refund-1', ctx);
    expect(spy).not.toHaveBeenCalled();
    expect(dynamoDBClient.updateItemWithAudit).toHaveBeenCalled();
  });

  it('a direct refund is refused while a request is open on the payment', async () => {
    rules(true);
    const { service, dynamoDBClient } = makeService();
    await expect(
      service.refundDirectly(SCHOOL, 'pay-1', { amount: 100, reason: 'x', idempotencyKey: KEY }, ctx),
    ).rejects.toMatchObject({ response: { code: FinanceErrors.REFUND_REQUEST_OPEN, params: { refundRequestId: 'refund-1' } } });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it.each(['completed', 'rejected', 'withdrawn'])('a direct refund is allowed once the request is %s', async (status) => {
    rules(true);
    const { service, dynamoDBClient } = makeService(payment(), approved({ status }));
    await service.refundDirectly(SCHOOL, 'pay-1', { amount: 100, reason: 'x', idempotencyKey: KEY }, ctx);
    expect(dynamoDBClient.transactWrite).toHaveBeenCalled();
  });

  it('with the switch off, a direct refund goes through while a request is open', async () => {
    rules(false);
    const { service, dynamoDBClient } = makeService();
    await service.refundDirectly(SCHOOL, 'pay-1', { amount: 100, reason: 'x', idempotencyKey: KEY }, ctx);
    expect(dynamoDBClient.transactWrite).toHaveBeenCalled();
  });
});

describe('closing a refund request that is not to be paid (#655)', () => {
  const principal = { ...ctx, userId: 'head-1' };
  const blocked = (amount = 1000) => payment({ refunds: [{ ...handRefund, amount }], status: 'partially_refunded' });

  function closable(pay: PaymentEntity = blocked(), request = approved()) {
    const made = makeService(pay, request);
    const original = made.dynamoDBClient.getItem.getMockImplementation()!;
    let status = request.status;
    made.dynamoDBClient.getItem.mockImplementation(async (c: unknown, t: string, k: string) =>
      k === request.entityKey ? ({ ...request, status } as any) : original(c, t, k));
    made.dynamoDBClient.updateItemWithAudit.mockImplementation(async (...args: unknown[]) => {
      status = (args[4] as Record<string, string>)[':newStatus'];
      return { ...request, status } as any;
    });
    return made;
  }

  it.each(['approved', 'processing'])('closes a blocked %s request with the reason, who and when, and moves no money', async (status) => {
    rules(true);
    const { refunds, dynamoDBClient } = closable(blocked(), approved({ status }));
    const result = await refunds.close(SCHOOL, 'refund-1', 'already returned in cash', principal);
    expect(result.status).toBe('closed');
    const [, , , , values, condition, , audit] = dynamoDBClient.updateItemWithAudit.mock.calls[0] as any[];
    expect(values).toMatchObject({ ':newStatus': 'closed', ':f_closedBy': 'head-1', ':f_closedReason': 'already returned in cash' });
    expect(condition).toContain('#s = :expectedStatus');
    expect(audit.Put.Item).toMatchObject({ action: 'refund_request.closed', actorId: 'head-1', reason: 'already returned in cash', before: { status } });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it.each([1000, 600])('a request closed after %d was refunded by hand can never be paid', async (amount) => {
    rules(true);
    const { refunds, dynamoDBClient } = closable(blocked(amount));
    await refunds.close(SCHOOL, 'refund-1', 'returned by hand', principal);
    await expect(refunds.complete(SCHOOL, 'refund-1', ctx)).rejects.toMatchObject({ status: 400 });
    await expect(refunds.process(SCHOOL, 'refund-1', ctx)).rejects.toMatchObject({ status: 400 });
    await expect(refunds.approve(SCHOOL, 'refund-1', principal)).rejects.toMatchObject({ status: 400 });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('a closed request no longer blocks a direct refund of what is left', async () => {
    rules(true);
    const { service, dynamoDBClient } = makeService(blocked(), approved({ status: 'closed' }));
    await service.refundDirectly(SCHOOL, 'pay-1', { amount: 100, reason: 'x', idempotencyKey: KEY }, ctx);
    expect(dynamoDBClient.transactWrite).toHaveBeenCalled();
  });

  it('a request whose money was returned for it is completed, not closed', async () => {
    rules(true);
    const { refunds, dynamoDBClient } = closable(payment({ refunds: [{ ...handRefund, refundRequestId: 'refund-1' }], status: 'partially_refunded' }));
    await expect(refunds.close(SCHOOL, 'refund-1', 'x', principal)).rejects.toMatchObject({
      status: 409,
      response: { code: FinanceErrors.REFUND_REQUEST_ALREADY_PAID },
    });
    expect(dynamoDBClient.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it.each(['pending_approval', 'completed', 'rejected', 'withdrawn', 'closed'])('a %s request cannot be closed', async (status) => {
    rules(true);
    const { refunds, dynamoDBClient } = closable(payment(), approved({ status }));
    await expect(refunds.close(SCHOOL, 'refund-1', 'x', principal)).rejects.toMatchObject({ status: 400 });
    expect(dynamoDBClient.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('the tenant admin closes one too, and someone who only asks cannot', async () => {
    rules(true);
    const admin = closable();
    await expect(admin.refunds.close(SCHOOL, 'refund-1', 'x', { ...ctx, userId: 'admin-1', role: 'TenantAdmin' })).resolves.toMatchObject({ status: 'closed' });
    const asker = closable();
    (asker.refunds as any).identityClient = { getSchoolRoles: jest.fn().mockResolvedValue(['Accountant']) };
    await expect(asker.refunds.close(SCHOOL, 'refund-1', 'x', ctx)).rejects.toMatchObject({ response: { code: FinanceErrors.APPROVER_REQUIRED } });
    expect(asker.dynamoDBClient.updateItemWithAudit).not.toHaveBeenCalled();
  });
});
