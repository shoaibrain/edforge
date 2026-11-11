/**
 * Completing a refund request is refused before anything is read or written.
 * It used to mark the request completed and write a credit note while the
 * payment, the invoice and the ledger stayed untouched.
 */

import { Logger } from '@nestjs/common';
import { RefundsService } from './refunds.service';
import { FinanceErrors } from '../common/errors/finance-errors';

describe('RefundsService.complete', () => {
  it('is refused, and touches nothing', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const dynamoDBClient = {
      getClient: jest.fn(),
      getItem: jest.fn(),
      putItem: jest.fn(),
      updateItem: jest.fn(),
      transactWrite: jest.fn(),
    };
    const service = new RefundsService(dynamoDBClient as any);

    await expect(
      service.complete('school-1', 'refund-1', { tenantId: 't', userId: 'u' } as any),
    ).rejects.toMatchObject({ response: { code: FinanceErrors.REFUND_REQUEST_COMPLETE_DISABLED } });

    for (const fn of Object.values(dynamoDBClient)) expect(fn).not.toHaveBeenCalled();
  });
});
