/**
 * FIN-7.1 — a refund request is approved by someone other than its requester.
 */

import { ForbiddenException, Logger } from '@nestjs/common';
import { RefundsService } from './refunds.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import { EntityKeyBuilder } from '../common/entities/base.entity';

const SCHOOL = 'school-1';
const as = (userId: string) => ({ tenantId: 't', userId, jwtToken: 'jwt', email: 'e', role: 'Accountant' }) as any;

function build() {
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
    requestedBy: 'requester-1',
    status: 'pending_approval',
    requestedAt: '2026-11-11T00:00:00Z',
    version: 1,
  };
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-finance-test',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === request.entityKey ? request : null)),
    updateItemWithAudit: jest.fn(async (..._args: any[]) => ({ ...request, status: 'approved' })),
  };
  return { service: new RefundsService(dynamoDBClient as any, { refund: jest.fn() } as any, {} as any), dynamoDBClient };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('RefundsService.approve (FIN-7.1)', () => {
  it('the requester approving their own request ⇒ 403 SELF_APPROVAL; nothing written', async () => {
    const { service, dynamoDBClient } = build();

    const err = await service.approve(SCHOOL, 'refund-1', as('requester-1'), 'ok').catch(e => e);

    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toMatchObject({
      code: FinanceErrors.SELF_APPROVAL,
      params: { refundRequestId: 'refund-1', conflict: 'requester' },
    });
    expect(dynamoDBClient.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('another user approves it and is recorded as the approver', async () => {
    const { service, dynamoDBClient } = build();

    const result = await service.approve(SCHOOL, 'refund-1', as('approver-1'));

    expect(result.status).toBe('approved');
    const values = dynamoDBClient.updateItemWithAudit.mock.calls[0][4] as Record<string, unknown>;
    expect(values[':newStatus']).toBe('approved');
    expect(values[':f_approvedBy']).toBe('approver-1');
  });

  it('the requester may still reject (withdraw) their own request', async () => {
    const { service, dynamoDBClient } = build();
    dynamoDBClient.updateItemWithAudit.mockResolvedValueOnce({ status: 'rejected' } as any);

    await expect(service.reject(SCHOOL, 'refund-1', 'raised in error', as('requester-1'))).resolves.toMatchObject({
      status: 'rejected',
    });
  });
});
