/** #1879: a refund request is capped by what the payment can still give back. */
import { Logger } from '@nestjs/common';
import { RefundsService } from './refunds.service';
import { FinanceErrors } from '../common/errors/finance-errors';

const SCHOOL = 'school-1';
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'jwt', email: 'e', role: 'Accountant' } as any;

function build(open: Array<Record<string, unknown>> = [], refunds: Array<Record<string, unknown>> = []) {
  const payment = { paymentId: 'pay-1', invoiceId: 'inv-1', amount: 5700, currency: 'NPR', studentId: 'stu-1', refunds, applications: [{ targetType: 'invoice', invoiceId: 'inv-1', amount: 5700 }] };
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 't',
    getItem: jest.fn(async () => payment),
    queryGSI: jest.fn(async () => ({ items: open, hasMore: false })),
    putItemWithAudit: jest.fn(),
  };
  return { service: new RefundsService(dynamoDBClient as any, { refund: jest.fn() } as any, {} as any), dynamoDBClient };
}
const req = (amount: number) => ({ paymentId: 'pay-1', invoiceId: 'inv-1', amount, reason: 'x' }) as any;
const open = (amount: number, status = 'pending_approval') => ({ refundId: `r${amount}`, paymentId: 'pay-1', amount, status, entityType: 'REFUND_REQUEST' });

beforeEach(() => { jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

describe('RefundsService.create cap', () => {
  it('accepts a request within what is left', async () => {
    const { service, dynamoDBClient } = build([open(400)]);
    await service.create(SCHOOL, req(5300), ctx);
    expect(dynamoDBClient.putItemWithAudit).toHaveBeenCalled();
  });

  it('refuses a request beyond payment minus completed refunds minus open requests', async () => {
    const { service, dynamoDBClient } = build([open(400), open(900, 'rejected')], [{ id: 'a', amount: 300, status: 'completed' }]);
    await expect(service.create(SCHOOL, req(5001), ctx)).rejects.toMatchObject({
      response: { code: FinanceErrors.REFUND_REQUEST_EXCEEDS_REFUNDABLE, params: { refundable: 5000 } },
    });
    expect(dynamoDBClient.putItemWithAudit).not.toHaveBeenCalled();
  });
});
