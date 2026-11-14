/**
 * Completing a refund request records that the money was returned; it never
 * returns it. It claims ONE completed refund on the payment that was made
 * without a request and covers this one, tags it with the request's id and
 * completes the request in the same transaction, so one refund closes at
 * most one request (#536).
 */

import { Logger } from '@nestjs/common';
import { RefundsService } from './refunds.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import { EntityKeyBuilder } from '../common/entities/base.entity';

const SCHOOL = 'school-1';
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'jwt', email: 'e', role: 'Accountant' } as any;

function build(opts: { requestStatus?: string; payment?: Record<string, unknown> | null } = {}) {
  const request = {
    tenantId: 't',
    entityKey: EntityKeyBuilder.refundRequest(SCHOOL, 'refund-1'),
    refundId: 'refund-1',
    paymentId: 'pay-1',
    invoiceId: 'inv-1',
    studentId: 'stu-1',
    amount: 1000,
    currency: 'NPR',
    reason: 'overcharged',
    status: opts.requestStatus ?? 'processing',
    requestedAt: '2026-11-11T00:00:00Z',
    version: 4,
  };
  const payment = opts.payment === undefined
    ? { tenantId: 't', entityKey: EntityKeyBuilder.payment(SCHOOL, 'pay-1'), paymentId: 'pay-1', amount: 4100, refunds: [], version: 7 }
    : opts.payment && { tenantId: 't', entityKey: EntityKeyBuilder.payment(SCHOOL, 'pay-1'), version: 7, ...opts.payment };
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-finance-test',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) =>
      key === request.entityKey ? request : key === EntityKeyBuilder.payment(SCHOOL, 'pay-1') ? payment : null,
    ),
    updateItemWithAudit: jest.fn(),
    putItemWithAudit: jest.fn(),
    transactWrite: jest.fn().mockResolvedValue(undefined),
  };
  return { service: new RefundsService(dynamoDBClient as any), dynamoDBClient };
}

const refund = (id: string, amount: number, status = 'completed', refundRequestId?: string) =>
  ({ id, amount, status, ...(refundRequestId ? { refundRequestId } : {}) });
const items = (ddb: { transactWrite: jest.Mock }) => ddb.transactWrite.mock.calls[0][1] as any[];

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('RefundsService.complete', () => {
  it('is refused while nothing has been refunded on the payment', async () => {
    const { service, dynamoDBClient } = build();

    await expect(service.complete(SCHOOL, 'refund-1', ctx)).rejects.toMatchObject({
      response: { code: FinanceErrors.REFUND_REQUEST_PAYMENT_NOT_REFUNDED, params: { requested: 1000, refunded: 0 } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('is refused when no single unclaimed refund covers the request', async () => {
    const { service, dynamoDBClient } = build({
      payment: { refunds: [refund('r-a', 600), refund('r-b', 600), refund('r-c', 900, 'failed')] },
    });

    await expect(service.complete(SCHOOL, 'refund-1', ctx)).rejects.toMatchObject({
      response: { params: { requested: 1000, refunded: 600 } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('#536 — refunds already tagged to this or another request are not claimed', async () => {
    const { service, dynamoDBClient } = build({
      payment: { refunds: [refund('r-a', 1000, 'completed', 'refund-2'), refund('r-b', 2000, 'completed', 'refund-1')] },
    });

    await expect(service.complete(SCHOOL, 'refund-1', ctx)).rejects.toMatchObject({
      response: { code: FinanceErrors.REFUND_REQUEST_PAYMENT_NOT_REFUNDED, params: { refunded: 0 } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it.each(['processing', 'approved'])('a %s request claims the smallest covering refund, in one transaction', async (status) => {
    const { service, dynamoDBClient } = build({
      requestStatus: status,
      payment: { refunds: [refund('r-big', 3500), refund('r-small', 600), refund('r-fit', 1000)] },
    });

    const result = await service.complete(SCHOOL, 'refund-1', ctx);

    expect(result).toMatchObject({ status: 'completed', paymentRefundId: 'r-fit' });
    const [paymentUpdate, requestUpdate, audit] = items(dynamoDBClient);
    expect(paymentUpdate.Update.UpdateExpression).toContain('refunds[2].refundRequestId = :requestId');
    expect(paymentUpdate.Update.ConditionExpression).toBe(
      '#v = :paymentVersion AND refunds[2].id = :claimedRefundId AND attribute_not_exists(refunds[2].refundRequestId)',
    );
    expect(paymentUpdate.Update.ExpressionAttributeValues).toMatchObject({
      ':requestId': 'refund-1', ':paymentVersion': 7, ':claimedRefundId': 'r-fit',
    });
    expect(requestUpdate.Update.ExpressionAttributeValues).toMatchObject({
      ':completed': 'completed', ':claimedRefundId': 'r-fit', ':requestVersion': 4, ':expectedStatus': status,
    });
    expect(audit.Put.Item).toMatchObject({
      entityType: 'FINANCE_AUDIT',
      action: 'refund_request.completed',
      subjectId: 'refund-1',
      actorId: ctx.userId,
      refs: { paymentId: 'pay-1', refundId: 'r-fit' },
      before: { status },
      after: { status: 'completed' },
    });
    expect(dynamoDBClient.updateItemWithAudit).not.toHaveBeenCalled();
    expect(dynamoDBClient.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('a race on the payment or the request rolls back with 409 CONCURRENT_UPDATE', async () => {
    const { service, dynamoDBClient } = build({ payment: { refunds: [refund('r-fit', 1000)] } });
    dynamoDBClient.transactWrite.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));

    await expect(service.complete(SCHOOL, 'refund-1', ctx)).rejects.toMatchObject({
      status: 409, response: { code: FinanceErrors.CONCURRENT_UPDATE },
    });
  });

  it.each(['pending_approval', 'rejected', 'completed'])('a %s request cannot be completed', async (status) => {
    const { service, dynamoDBClient } = build({ requestStatus: status, payment: { refunds: [refund('r-fit', 1000)] } });

    await expect(service.complete(SCHOOL, 'refund-1', ctx)).rejects.toThrow(/Cannot transition/);
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('a request whose payment is gone is a 404', async () => {
    const { service } = build({ payment: null });

    await expect(service.complete(SCHOOL, 'refund-1', ctx)).rejects.toMatchObject({
      response: { code: FinanceErrors.PAYMENT_NOT_FOUND },
    });
  });
});
