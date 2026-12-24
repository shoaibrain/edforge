/**
 * Completing a refund request records that the money was returned; it never
 * returns it. The refund is made on the payment, so completion is allowed
 * only once the payment's completed refunds cover the request.
 */

import { Logger } from '@nestjs/common';
import { RefundsService } from './refunds.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import { EntityKeyBuilder } from '../common/entities/base.entity';

const SCHOOL = 'school-1';
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'jwt', email: 'e', role: 'Accountant' } as any;

function build(opts: { requestStatus?: string; payment?: Record<string, unknown> | null; closed?: Array<Record<string, unknown>>; afterRefund?: Record<string, unknown> } = {}) {
  const request = {
    tenantId: 't',
    entityKey: EntityKeyBuilder.refundRequest(SCHOOL, 'refund-1'),
    refundId: 'refund-1',
    paymentId: 'pay-1',
    studentId: 'stu-1',
    amount: 1000,
    currency: 'NPR',
    reason: 'overcharged',
    status: opts.requestStatus ?? 'processing',
    requestedAt: '2026-11-11T00:00:00Z',
    version: 4,
  };
  const payment = opts.payment === undefined ? { paymentId: 'pay-1', amount: 4100, refunds: [] } : opts.payment;
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-finance-test',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) =>
      key === request.entityKey ? request : key === EntityKeyBuilder.payment(SCHOOL, 'pay-1') ? payment : null,
    ),
    queryGSI: jest.fn(async () => ({ items: opts.closed ?? [], hasMore: false })),
    updateItemWithAudit: jest.fn(async (..._args: any[]) => ({ ...request, status: 'completed' })),
    putItemWithAudit: jest.fn(),
    transactWrite: jest.fn(),
  };
  const payments = { refund: jest.fn(async () => opts.afterRefund ?? { refunds: [] }) };
  return { service: new RefundsService(dynamoDBClient as any, payments as any, {} as any), dynamoDBClient, payments };
}

const refund = (amount: number, status = 'completed') => ({ id: `r-${amount}`, amount, status });

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('RefundsService.complete', () => {
  it('makes the refund itself when the payment has not been refunded yet, then completes (#1879)', async () => {
    const { service, dynamoDBClient, payments } = build({ afterRefund: { refunds: [refund(1000)] } });

    await service.complete(SCHOOL, 'refund-1', ctx);

    expect(payments.refund).toHaveBeenCalledWith(
      SCHOOL, 'pay-1',
      expect.objectContaining({ amount: 1000, idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) }),
      ctx,
      expect.objectContaining({ closes: expect.objectContaining({ refundRequestId: 'refund-1' }) }),
    );
    expect(dynamoDBClient.updateItemWithAudit).toHaveBeenCalled();
  });

  it('does not refund again when the operator already refunded the payment', async () => {
    const { service, payments } = build({ payment: { refunds: [refund(1000)] } });
    await service.complete(SCHOOL, 'refund-1', ctx);
    expect(payments.refund).not.toHaveBeenCalled();
  });

  it('is refused while nothing has been refunded on the payment', async () => {
    const { service, dynamoDBClient } = build();

    await expect(service.complete(SCHOOL, 'refund-1', ctx)).rejects.toMatchObject({
      response: {
        code: FinanceErrors.REFUND_REQUEST_PAYMENT_NOT_REFUNDED,
        params: { requested: 1000, refunded: 0 },
      },
    });
    expect(dynamoDBClient.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('is refused when the payment was refunded for less than the request', async () => {
    const { service, dynamoDBClient } = build({ payment: { refunds: [refund(600), refund(900, 'failed')] }, afterRefund: { refunds: [refund(600)] } });

    await expect(service.complete(SCHOOL, 'refund-1', ctx)).rejects.toMatchObject({
      response: { params: { requested: 1000, refunded: 600 } },
    });
    expect(dynamoDBClient.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('is refused when another completed request already claimed the payment\'s refund', async () => {
    const { service, dynamoDBClient } = build({
      payment: { refunds: [refund(1000)] },
      afterRefund: { refunds: [refund(1000)] },
      closed: [{ refundId: 'refund-0', paymentId: 'pay-1', amount: 1000, status: 'completed' }],
    });

    await expect(service.complete(SCHOOL, 'refund-1', ctx)).rejects.toMatchObject({
      response: { params: { requested: 1000, refunded: 0 } },
    });
    expect(dynamoDBClient.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('ignores completed requests on other payments', async () => {
    const { service } = build({
      payment: { refunds: [refund(1000)] },
      closed: [{ refundId: 'refund-9', paymentId: 'pay-2', amount: 1000, status: 'completed' }],
    });

    await expect(service.complete(SCHOOL, 'refund-1', ctx)).resolves.toBeDefined();
  });

  it.each([
    ['exactly the request', [refund(1000)]],
    ['more than the request, over two refunds', [refund(600), refund(3500)]],
  ])('closes the request when the payment was refunded for %s', async (_label, refunds) => {
    const { service, dynamoDBClient } = build({ payment: { refunds } });

    const result = await service.complete(SCHOOL, 'refund-1', ctx);

    expect(result.status).toBe('completed');
    expect(dynamoDBClient.updateItemWithAudit).toHaveBeenCalledTimes(1);
    const values = dynamoDBClient.updateItemWithAudit.mock.calls[0][4] as Record<string, unknown>;
    expect(values[':newStatus']).toBe('completed');
    expect(values[':expectedStatus']).toBe('processing');
    const audit = dynamoDBClient.updateItemWithAudit.mock.calls[0][7] as any;
    expect(audit.Put.Item).toMatchObject({
      entityType: 'FINANCE_AUDIT',
      action: 'refund_request.completed',
      subjectType: 'REFUND_REQUEST',
      subjectId: 'refund-1',
      actorId: ctx.userId,
      before: { status: 'processing' },
      after: { status: 'completed' },
    });
  });

  it('writes only the request: no credit note, no money moved', async () => {
    const { service, dynamoDBClient } = build({ payment: { refunds: [refund(1000)] } });

    await service.complete(SCHOOL, 'refund-1', ctx);

    expect(dynamoDBClient.putItemWithAudit).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('a request that is not being processed cannot be completed', async () => {
    const { service, dynamoDBClient } = build({ requestStatus: 'approved', payment: { refunds: [refund(1000)] } });

    await expect(service.complete(SCHOOL, 'refund-1', ctx)).rejects.toThrow(/Cannot transition/);
    expect(dynamoDBClient.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('a request whose payment is gone is a 404', async () => {
    const { service } = build({ payment: null });

    await expect(service.complete(SCHOOL, 'refund-1', ctx)).rejects.toMatchObject({
      response: { code: FinanceErrors.PAYMENT_NOT_FOUND },
    });
  });
});

describe('RefundsService.complete — one refund closes one request (#536)', () => {
  const claimOf = (dynamoDBClient: any) => {
    const also = dynamoDBClient.updateItemWithAudit.mock.calls[0][8] as any[];
    expect(also).toHaveLength(1);
    return also[0].Update;
  };

  it('a payment with no count yet: counts the closed requests once and claims only if no one else counted first', async () => {
    const { service, dynamoDBClient } = build({
      payment: { refunds: [refund(1500)] },
      closed: [{ refundId: 'refund-0', paymentId: 'pay-1', amount: 500, status: 'completed' }],
    });
    await service.complete(SCHOOL, 'refund-1', ctx);
    const claim = claimOf(dynamoDBClient);
    expect(claim.Key).toEqual({ tenantId: 't', entityKey: EntityKeyBuilder.payment(SCHOOL, 'pay-1') });
    expect(claim.ConditionExpression).toBe('attribute_exists(entityKey) AND attribute_not_exists(refundRequestsClosedPaisa)');
    expect(claim.ExpressionAttributeValues).toEqual({ ':closed': 150000 });
  });

  it('a counted payment: uses the count, not a scan, and conditions on the value it read', async () => {
    const { service, dynamoDBClient } = build({ payment: { refunds: [refund(600), refund(900)], refundRequestsClosedPaisa: 50000 } });
    await service.complete(SCHOOL, 'refund-1', ctx);
    expect(dynamoDBClient.queryGSI).not.toHaveBeenCalled();
    const claim = claimOf(dynamoDBClient);
    expect(claim.ConditionExpression).toBe('attribute_exists(entityKey) AND refundRequestsClosedPaisa = :before');
    expect(claim.ExpressionAttributeValues).toEqual({ ':closed': 150000, ':before': 50000 });
  });

  it('the count already covers the refunds: no second close, and the refund made is only the shortfall', async () => {
    const { service, dynamoDBClient, payments } = build({
      payment: { refunds: [refund(1000)], refundRequestsClosedPaisa: 100000 },
      afterRefund: { refunds: [refund(1000), refund(1000)] },
    });
    await service.complete(SCHOOL, 'refund-1', ctx);
    expect(payments.refund).toHaveBeenCalledWith(SCHOOL, 'pay-1', expect.objectContaining({ amount: 1000 }), ctx,
      { closes: expect.objectContaining({ refundRequestId: 'refund-1' }) });
    expect(claimOf(dynamoDBClient).ExpressionAttributeValues).toEqual({ ':closed': 200000, ':before': 100000 });
  });

  it('two requests closed at once on one refund: the loser of the condition gets a 409 and nothing is written', async () => {
    const { service, dynamoDBClient } = build({ payment: { refunds: [refund(1000)] } });
    const { ConflictException } = await import('@nestjs/common');
    dynamoDBClient.updateItemWithAudit
      .mockResolvedValueOnce({ status: 'completed' } as any)
      .mockRejectedValueOnce(new ConflictException('Record was modified by another request. Please retry.'));
    await expect(service.complete(SCHOOL, 'refund-1', ctx)).resolves.toBeDefined();
    await expect(service.complete(SCHOOL, 'refund-1', ctx)).rejects.toBeInstanceOf(ConflictException);
    const [first, second] = dynamoDBClient.updateItemWithAudit.mock.calls.map((c: any[]) => c[8][0].Update);
    expect(first.ConditionExpression).toBe(second.ConditionExpression);
    expect(first.ExpressionAttributeValues).toEqual(second.ExpressionAttributeValues);
  });
});
