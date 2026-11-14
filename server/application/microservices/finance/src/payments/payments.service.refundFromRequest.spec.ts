/**
 * FIN-7.2 — a refund made from a refund request: the request must be
 * approved (or processing), for this payment and for at least the amount, and
 * it is completed in the refund's own transaction.
 * FIN-7.3 — with refund approval on, a refund above the threshold needs such
 * a request, approved by someone other than the requester and the refunder.
 */

import { Logger } from '@nestjs/common';
import { createRefundSchema, createRefundWithModeSchema } from '@aibrains/shared-types';
import { PaymentsService, refundRequestHash } from './payments.service';
import { InvoicesService } from '../invoices/invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import type { PaymentEntity } from '../common/entities/payment.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import type { RefundRequestEntity } from '../common/entities/refund-request.entity';

const SCHOOL = 'school-1';
const KEY = '3f1d0a34-9f47-4a3b-8b3c-2f4f4d1c9e01';
const REQUEST_ID = '9b2f1c0e-6a7d-4c1e-9f3b-1d2e3f4a5b6c';
const ctx = { tenantId: 'tenant-1', userId: 'refunder-1', jwtToken: 'jwt', role: 'Accountant', schoolId: SCHOOL } as any;

const invoice = {
  tenantId: 'tenant-1', entityKey: `INVOICE#${SCHOOL}#inv-1`, entityType: 'INVOICE', invoiceId: 'inv-1', invoiceNumber: 'INV-1',
  studentId: 'stu-1', schoolId: SCHOOL, lineItems: [], grandTotal: 4000, amountPaid: 4000, amountDue: 0,
  dueDate: '2026-12-15', status: 'paid', version: 4,
} as unknown as InvoiceEntity;

const payment = (overrides: Partial<PaymentEntity> = {}) => ({
  tenantId: 'tenant-1', entityKey: `PAYMENT#${SCHOOL}#pay-1`, entityType: 'PAYMENT', paymentId: 'pay-1', invoiceId: 'inv-1',
  studentId: 'stu-1', schoolId: SCHOOL, amount: 4000, currency: 'NPR', gateway: 'cash', status: 'completed',
  receiptNumber: 'RCP-1', refunds: [], version: 2, ...overrides,
}) as PaymentEntity;

const request = (overrides: Partial<RefundRequestEntity> = {}) => ({
  tenantId: 'tenant-1', entityKey: `REFUND#${SCHOOL}#${REQUEST_ID}`, entityType: 'REFUND_REQUEST', refundId: REQUEST_ID,
  paymentId: 'pay-1', invoiceId: 'inv-1', studentId: 'stu-1', schoolId: SCHOOL, amount: 1500, currency: 'NPR',
  reason: 'overcharged', requestedBy: 'requester-1', requestedAt: '2026-11-11T00:00:00Z', status: 'approved',
  approvedBy: 'approver-1', version: 2, ...overrides,
}) as RefundRequestEntity;

const account = { tenantId: 'tenant-1', entityKey: `BILLING_ACCOUNT#${SCHOOL}#stu-1`, accountId: 'acct-1', studentId: 'stu-1', balance: 0, totalPaid: 4000, version: 9 } as BillingAccountEntity;

function makeService(
  req: RefundRequestEntity | null = request(),
  pay: PaymentEntity = payment(),
  policy = { enabled: false, threshold: 0 },
) {
  const store = new Map<string, unknown>([[pay.entityKey, pay], [invoice.entityKey, invoice], [account.entityKey, account]]);
  if (req) store.set(`REFUND#${SCHOOL}#${REQUEST_ID}`, req);
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('t'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => store.get(key) ?? null),
    batchGetItems: jest.fn(async (_c: unknown, keys: { entityKey: string }[]) => keys.map(k => store.get(k.entityKey)).filter(Boolean)),
    transactWrite: jest.fn().mockResolvedValue(undefined),
  };
  const accounts = new StudentAccountsService(dynamoDBClient as any, { getTenantTimezone: jest.fn().mockResolvedValue(null) } as any);
  const invoices = new InvoicesService(dynamoDBClient as any, {} as any, {} as any, {} as any, {} as any, {} as any, accounts, {} as any);
  const identity = {
    getSchoolRoles: jest.fn().mockResolvedValue([]),
    getRefundApprovalPolicy: jest.fn().mockResolvedValue(policy),
  };
  const service = new PaymentsService(
    dynamoDBClient as any,
    { publishRefundProcessed: jest.fn().mockResolvedValue(undefined) } as any,
    {} as any, invoices, accounts, {} as any, {} as any,
    identity as any,
    {} as any,
  );
  return { service, dynamoDBClient, identity };
}

const tx = (ddb: { transactWrite: jest.Mock }) => ddb.transactWrite.mock.calls.at(-1)![1] as any[];
const body = (extra: Record<string, unknown> = {}) =>
  ({ amount: 1500, reason: 'overcharged', idempotencyKey: KEY, refundRequestId: REQUEST_ID, ...extra }) as any;

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('refundRequestId — schema and key (FIN-7.2)', () => {
  it('is optional and must be a uuid; createRefundSchema is unchanged', () => {
    expect(createRefundWithModeSchema.parse(body()).refundRequestId).toBe(REQUEST_ID);
    expect(createRefundWithModeSchema.parse(body({ refundRequestId: undefined })).refundRequestId).toBeUndefined();
    expect(createRefundWithModeSchema.safeParse(body({ refundRequestId: 'nope' })).success).toBe(false);
    expect(createRefundSchema.parse(body())).not.toHaveProperty('refundRequestId');
  });

  it('a refund without a request hashes as before; with one it does not', () => {
    const base = refundRequestHash('pay-1', { amount: 1500, reason: 'r' });
    expect(refundRequestHash('pay-1', { amount: 1500, reason: 'r', refundRequestId: undefined })).toBe(base);
    expect(refundRequestHash('pay-1', { amount: 1500, reason: 'r', refundRequestId: REQUEST_ID })).not.toBe(base);
  });
});

describe('PaymentsService.refund from a refund request (FIN-7.2)', () => {
  it.each(['approved', 'processing'] as const)('a %s request is completed in the refund transaction', async (status) => {
    const { service, dynamoDBClient } = makeService(request({ status }));

    const result = await service.refund(SCHOOL, 'pay-1', body(), ctx);

    const items = tx(dynamoDBClient);
    expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
    const paymentUpdate = items[0].Update;
    const refundRow = paymentUpdate.ExpressionAttributeValues[':refunds'][0];
    expect(refundRow).toMatchObject({ amount: 1500, refundRequestId: REQUEST_ID, status: 'completed' });

    const requestUpdate = items.find(i => i.Update?.Key?.entityKey === `REFUND#${SCHOOL}#${REQUEST_ID}`).Update;
    expect(requestUpdate.ConditionExpression).toBe('#v = :currentVersion AND #s = :expectedStatus');
    expect(requestUpdate.ExpressionAttributeValues).toMatchObject({
      ':completed': 'completed', ':refundId': refundRow.id, ':currentVersion': 2, ':expectedStatus': status,
      ':gsi1sk': 'REFUND#completed#2026-11-11T00:00:00Z', ':userId': 'refunder-1',
    });

    const audits = items.filter(i => i.Put?.Item?.entityType === 'FINANCE_AUDIT').map(i => i.Put.Item);
    expect(audits.map(a => a.action)).toEqual(['payment.refunded', 'refund_request.completed']);
    expect(audits[1]).toMatchObject({
      subjectType: 'REFUND_REQUEST', subjectId: REQUEST_ID, amount: 1500,
      refs: { paymentId: 'pay-1', refundId: refundRow.id }, before: { status }, after: { status: 'completed' },
    });
    expect(items.at(-1).Put.Item.entityKey).toBe(`REFUND_IDEMPOTENCY#${SCHOOL}#${KEY}`);
    expect(result.refunds[0]).toMatchObject({ refundRequestId: REQUEST_ID });
  });

  it('a refund for less than the approved amount is allowed and completes the request', async () => {
    const { service, dynamoDBClient } = makeService();
    await service.refund(SCHOOL, 'pay-1', body({ amount: 1000 }), ctx);
    expect(tx(dynamoDBClient).some(i => i.Update?.Key?.entityKey === `REFUND#${SCHOOL}#${REQUEST_ID}`)).toBe(true);
  });

  it('without a refundRequestId nothing about requests is read or written', async () => {
    const { service, dynamoDBClient } = makeService();
    await service.refund(SCHOOL, 'pay-1', body({ refundRequestId: undefined }), ctx);
    expect(dynamoDBClient.getItem.mock.calls.map(c => c[2])).not.toContain(`REFUND#${SCHOOL}#${REQUEST_ID}`);
    const items = tx(dynamoDBClient);
    expect(items.some(i => i.Update?.Key?.entityKey?.startsWith('REFUND#'))).toBe(false);
    expect(items[0].Update.ExpressionAttributeValues[':refunds'][0]).not.toHaveProperty('refundRequestId');
  });

  it('an unknown request ⇒ 404 REFUND_REQUEST_NOT_FOUND', async () => {
    const { service, dynamoDBClient } = makeService(null);
    await expect(service.refund(SCHOOL, 'pay-1', body(), ctx)).rejects.toMatchObject({
      status: 404, response: { code: 'REFUND_REQUEST_NOT_FOUND', params: { refundRequestId: REQUEST_ID } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it.each(['pending_approval', 'rejected', 'completed'] as const)('a %s request ⇒ 409 REFUND_REQUEST_NOT_APPROVED', async (status) => {
    const { service, dynamoDBClient } = makeService(request({ status }));
    await expect(service.refund(SCHOOL, 'pay-1', body(), ctx)).rejects.toMatchObject({
      status: 409, response: { code: 'REFUND_REQUEST_NOT_APPROVED', params: { refundRequestId: REQUEST_ID, status } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('a request for another payment ⇒ 400 REFUND_REQUEST_PAYMENT_MISMATCH', async () => {
    const { service, dynamoDBClient } = makeService(request({ paymentId: 'pay-2' }));
    await expect(service.refund(SCHOOL, 'pay-1', body(), ctx)).rejects.toMatchObject({
      status: 400,
      response: { code: 'REFUND_REQUEST_PAYMENT_MISMATCH', params: { requestPaymentId: 'pay-2', paymentId: 'pay-1' } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('a refund above the approved amount ⇒ 400 REFUND_REQUEST_AMOUNT_EXCEEDED', async () => {
    const { service, dynamoDBClient } = makeService();
    await expect(service.refund(SCHOOL, 'pay-1', body({ amount: 1500.01 }), ctx)).rejects.toMatchObject({
      status: 400,
      response: { code: 'REFUND_REQUEST_AMOUNT_EXCEEDED', params: { approvedAmount: 1500, refundAmount: 1500.01 } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('a request completed by a racing refund rolls the whole refund back (409 CONCURRENT_UPDATE)', async () => {
    const { service, dynamoDBClient } = makeService();
    dynamoDBClient.transactWrite.mockImplementationOnce(async (_c: unknown, items: any[]) => {
      const idx = items.findIndex(i => i.Update?.Key?.entityKey === `REFUND#${SCHOOL}#${REQUEST_ID}`);
      throw Object.assign(new Error('cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: items.map((_i, n) => ({ Code: n === idx ? 'ConditionalCheckFailed' : 'None' })),
      });
    });
    await expect(service.refund(SCHOOL, 'pay-1', body(), ctx)).rejects.toMatchObject({
      status: 409, response: { code: 'CONCURRENT_UPDATE' },
    });
  });
});

describe('PaymentsService.refund with refund approval (FIN-7.3)', () => {
  const ON = { enabled: true, threshold: 1000 };

  it('setting off: a large refund without a request goes through', async () => {
    const { service, dynamoDBClient, identity } = makeService(null, payment(), { enabled: false, threshold: 1000 });
    await service.refund(SCHOOL, 'pay-1', body({ amount: 4000, refundRequestId: undefined }), ctx);
    expect(identity.getRefundApprovalPolicy).toHaveBeenCalledTimes(1);
    expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
  });

  it.each([500, 1000])('setting on, threshold 1,000: a %s refund without a request passes', async (amount) => {
    const { service, dynamoDBClient } = makeService(null, payment(), ON);
    await service.refund(SCHOOL, 'pay-1', body({ amount, refundRequestId: undefined }), ctx);
    expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
  });

  it('setting on, threshold 1,000: a 1,500 refund without a request ⇒ 403 REFUND_APPROVAL_REQUIRED; nothing written', async () => {
    const { service, dynamoDBClient } = makeService(null, payment(), ON);
    await expect(
      service.refund(SCHOOL, 'pay-1', body({ amount: 1500, refundRequestId: undefined }), ctx),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'REFUND_APPROVAL_REQUIRED', params: { amount: 1500, threshold: 1000, currency: 'NPR' } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('setting on: a 1,500 refund from a request another user approved passes, without reading the setting', async () => {
    const { service, dynamoDBClient, identity } = makeService(request(), payment(), ON);
    await service.refund(SCHOOL, 'pay-1', body({ amount: 1500 }), ctx);
    expect(identity.getRefundApprovalPolicy).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
  });

  it('a request approved by its requester ⇒ 403 SELF_APPROVAL (requester)', async () => {
    const { service, dynamoDBClient } = makeService(request({ approvedBy: 'requester-1' }), payment(), ON);
    await expect(service.refund(SCHOOL, 'pay-1', body(), ctx)).rejects.toMatchObject({
      status: 403, response: { code: 'SELF_APPROVAL', params: { refundRequestId: REQUEST_ID, conflict: 'requester' } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('the approver making the refund ⇒ 403 SELF_APPROVAL (refunder), whatever the setting', async () => {
    const { service, dynamoDBClient } = makeService(request({ approvedBy: 'refunder-1' }));
    await expect(service.refund(SCHOOL, 'pay-1', body(), ctx)).rejects.toMatchObject({
      status: 403, response: { code: 'SELF_APPROVAL', params: { conflict: 'refunder' } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('the requester may make the refund once someone else approved it', async () => {
    const { service, dynamoDBClient } = makeService(request(), payment(), ON);
    await service.refund(SCHOOL, 'pay-1', body(), { ...ctx, userId: 'requester-1' });
    expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
  });

  it('review HIGH-1 — counted per payment: 600 then 600 under a 1,000 threshold, the second is refused', async () => {
    const paid = payment({ status: 'partially_refunded', refunds: [{ id: 'r-1', paymentId: 'pay-1', amount: 600, reason: 'x', status: 'completed', refundedAt: 'x', createdAt: 'x' }] });
    const { service, dynamoDBClient } = makeService(null, paid, ON);
    await expect(
      service.refund(SCHOOL, 'pay-1', body({ amount: 600, refundRequestId: undefined }), ctx),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'REFUND_APPROVAL_REQUIRED', params: { amount: 600, threshold: 1000, refundedWithoutRequest: 600 } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('refunds made from requests and failed refunds do not count toward the threshold', async () => {
    const paid = payment({
      status: 'partially_refunded',
      refunds: [
        { id: 'r-1', paymentId: 'pay-1', amount: 2000, reason: 'x', status: 'completed', refundRequestId: 'req-0', refundedAt: 'x', createdAt: 'x' },
        { id: 'r-2', paymentId: 'pay-1', amount: 900, reason: 'x', status: 'failed', refundedAt: null, createdAt: 'x' },
      ],
    });
    const { service, dynamoDBClient } = makeService(null, paid, ON);
    await service.refund(SCHOOL, 'pay-1', body({ amount: 1000, refundRequestId: undefined }), ctx);
    expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
  });

  it('a request whose money a direct refund already returned ⇒ 409 REFUND_REQUEST_ALREADY_REFUNDED', async () => {
    const paid = payment({ status: 'partially_refunded', refunds: [{ id: 'r-1', paymentId: 'pay-1', amount: 1500, reason: 'x', status: 'completed', refundedAt: 'x', createdAt: 'x' }] });
    const { service, dynamoDBClient } = makeService(request(), paid, ON);
    await expect(service.refund(SCHOOL, 'pay-1', body(), ctx)).rejects.toMatchObject({
      status: 409,
      response: { code: 'REFUND_REQUEST_ALREADY_REFUNDED', params: { refundRequestId: REQUEST_ID, paymentRefundId: 'r-1', refundedAmount: 1500 } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('an approved request with no approver recorded ⇒ 409 REFUND_REQUEST_APPROVER_MISSING', async () => {
    const { service, dynamoDBClient } = makeService(request({ approvedBy: undefined }), payment(), ON);
    await expect(service.refund(SCHOOL, 'pay-1', body(), ctx)).rejects.toMatchObject({
      status: 409, response: { code: 'REFUND_REQUEST_APPROVER_MISSING', params: { refundRequestId: REQUEST_ID, status: 'approved' } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  describe('setting unknown (identity down, never read in this instance)', () => {
    it('up to the NPR 5,000 floor on the payment passes', async () => {
      const { service, dynamoDBClient, identity } = makeService(null, payment(), ON);
      identity.getRefundApprovalPolicy.mockResolvedValueOnce(null);
      await service.refund(SCHOOL, 'pay-1', body({ amount: 4000, refundRequestId: undefined }), ctx);
      expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
    });

    it('above the floor (with earlier refunds counted) ⇒ 503 REFUND_APPROVAL_POLICY_UNAVAILABLE', async () => {
      const paid = payment({ amount: 8000, status: 'partially_refunded', refunds: [{ id: 'r-1', paymentId: 'pay-1', amount: 3000, reason: 'x', status: 'completed', refundedAt: 'x', createdAt: 'x' }] });
      const { service, dynamoDBClient, identity } = makeService(null, paid, ON);
      identity.getRefundApprovalPolicy.mockResolvedValueOnce(null);
      await expect(
        service.refund(SCHOOL, 'pay-1', body({ amount: 2500, refundRequestId: undefined }), ctx),
      ).rejects.toMatchObject({ status: 503, response: { code: 'REFUND_APPROVAL_POLICY_UNAVAILABLE', params: { amount: 2500, floor: 5000 } } });
      expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    });
  });
});
