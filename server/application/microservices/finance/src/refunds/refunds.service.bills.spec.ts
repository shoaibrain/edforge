/** #2363: one refund request can cover several bills, says how the money goes back, and is sent once. */
import { Logger } from '@nestjs/common';
import { RefundsService } from './refunds.service';
import { FinanceErrors } from '../common/errors/finance-errors';

const SCHOOL = 'school-1';
const TENANT = 't-1';
const ctx = (userId = 'acct-1', role = 'Accountant') => ({ tenantId: TENANT, userId, jwtToken: 'jwt', email: 'e', role }) as any;
const KEY = '22222222-2222-4222-8222-222222222222';

const payment = {
  paymentId: 'pay-1',
  amount: 1200,
  currency: 'USD',
  studentId: null,
  status: 'completed',
  refunds: [] as Array<Record<string, unknown>>,
  applicationInvoiceIds: ['inv-1', 'inv-2'],
  applications: [
    { targetType: 'invoice', invoiceId: 'inv-1', amount: 500 },
    { targetType: 'invoice', invoiceId: 'inv-2', amount: 700 },
  ],
};

function build(opts: { flag?: boolean; open?: Array<Record<string, unknown>>; stored?: Record<string, unknown> } = {}) {
  process.env.CORE_FLAGS_JSON = JSON.stringify(opts.flag === false ? {} : { finance: { [`finMoneyApprovals@tenant:${TENANT}`]: 'on' } });
  const stored: Record<string, any> = opts.stored ? { [String(opts.stored.entityKey)]: opts.stored } : {};
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 't',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      if (key.startsWith('PAYMENT#')) return payment;
      if (key.startsWith('INVOICE#')) return { invoiceId: key.split('#').pop(), studentId: 'stu-1' };
      return stored[key] ?? null;
    }),
    queryGSI: jest.fn(async () => ({ items: opts.open ?? [], hasMore: false })),
    putItemWithAudit: jest.fn(async (_c: unknown, item: any) => { stored[item.entityKey] = item; }),
  };
  const identityClient = { getSchoolRoles: jest.fn(async (_u: string, _s: string, c: any) => [c.role]) };
  const paymentsService = { refund: jest.fn(async () => ({ refunds: [{ amount: 500, status: 'completed' }] })) };
  return {
    service: new RefundsService(dynamoDBClient as any, paymentsService as any, identityClient as any),
    dynamoDBClient,
    paymentsService,
    stored,
  };
}

const bills = (a = 300, b = 200) => [{ invoiceId: 'inv-1', amount: a }, { invoiceId: 'inv-2', amount: b }];
const ask = (over: Record<string, unknown> = {}) =>
  ({ paymentId: 'pay-1', bills: bills(), returnMethod: 'bank_transfer', reason: 'Left mid-term', ...over }) as any;

beforeEach(() => { jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); delete process.env.CORE_FLAGS_JSON; });

describe('RefundsService.create with several bills (#2363)', () => {
  it('keeps every bill, the total and how the money goes back', async () => {
    const { service } = build();
    const r = await service.create(SCHOOL, ask(), ctx());
    expect(r).toMatchObject({ amount: 500, bills: bills(), returnMethod: 'bank_transfer', invoiceId: 'inv-1', studentId: 'stu-1', status: 'pending_approval' });
  });

  it('refuses a bill the payment did not pay', async () => {
    const { service, dynamoDBClient } = build();
    await expect(service.create(SCHOOL, ask({ bills: [{ invoiceId: 'inv-9', amount: 100 }] }), ctx()))
      .rejects.toMatchObject({ response: { code: FinanceErrors.INVALID_REFUND_TARGET } });
    expect(dynamoDBClient.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('refuses more from one bill than the payment put on it', async () => {
    const { service } = build();
    await expect(service.create(SCHOOL, ask({ bills: bills(501, 100) }), ctx()))
      .rejects.toMatchObject({ response: { code: FinanceErrors.REFUND_REQUEST_BILL_EXCEEDS, params: { invoiceId: 'inv-1', refundable: 500 } } });
  });

  it('counts what other open requests already ask of the same bill', async () => {
    const { service } = build({
      open: [{ refundId: 'r0', paymentId: 'pay-1', invoiceId: 'inv-2', amount: 650, status: 'pending_approval', entityType: 'REFUND_REQUEST' }],
    });
    await expect(service.create(SCHOOL, ask({ bills: bills(100, 100) }), ctx()))
      .rejects.toMatchObject({ response: { code: FinanceErrors.REFUND_REQUEST_BILL_EXCEEDS, params: { invoiceId: 'inv-2', refundable: 50 } } });
  });

  it('sent twice with the same key makes one request', async () => {
    const { service, dynamoDBClient } = build();
    const first = await service.create(SCHOOL, ask({ idempotencyKey: KEY }), ctx());
    const second = await service.create(SCHOOL, ask({ idempotencyKey: KEY }), ctx());
    expect(second.id).toBe(first.id);
    expect(dynamoDBClient.putItemWithAudit).toHaveBeenCalledTimes(1);
  });

  it('the same key for a different request is refused', async () => {
    const { service } = build();
    await service.create(SCHOOL, ask({ idempotencyKey: KEY }), ctx());
    await expect(service.create(SCHOOL, ask({ idempotencyKey: KEY, bills: bills(100, 100) }), ctx()))
      .rejects.toMatchObject({ response: { code: FinanceErrors.MONEY_REQUEST_KEY_REUSED } });
  });

  it('two people using the same key get two requests', async () => {
    const { service } = build();
    const a = await service.create(SCHOOL, ask({ idempotencyKey: KEY }), ctx('acct-1'));
    const b = await service.create(SCHOOL, ask({ idempotencyKey: KEY }), ctx('admin-1', 'TenantAdmin'));
    expect(a.id).not.toBe(b.id);
  });

  it.each([
    ['no bill at all', { bills: undefined, returnMethod: undefined }],
    ['one bill and several', { invoiceId: 'inv-1' }],
    ['no return method', { returnMethod: undefined }],
    ['the same bill twice', { bills: [{ invoiceId: 'inv-1', amount: 100 }, { invoiceId: 'inv-1', amount: 100 }] }],
    ['an amount that is not the bills added up', { amount: 499 }],
  ])('refuses %s', async (_what, over) => {
    const { service, dynamoDBClient } = build();
    await expect(service.create(SCHOOL, ask(over), ctx())).rejects.toMatchObject({ response: { code: FinanceErrors.REFUND_REQUEST_SHAPE_INVALID } });
    expect(dynamoDBClient.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('while the switch is off, several bills and a return method are not offered', async () => {
    const { service } = build({ flag: false });
    await expect(service.create(SCHOOL, ask(), ctx())).rejects.toMatchObject({ response: { code: FinanceErrors.FEATURE_DISABLED } });
  });

  it('the one-bill shape still works and carries the return method when sent', async () => {
    const { service } = build();
    const r = await service.create(SCHOOL, { paymentId: 'pay-1', invoiceId: 'inv-2', amount: 50, reason: 'x', returnMethod: 'cash' } as any, ctx());
    expect(r).toMatchObject({ amount: 50, invoiceId: 'inv-2', returnMethod: 'cash' });
    expect(r.bills).toBeUndefined();
  });
});

describe('RefundsService.complete with several bills (#2363)', () => {
  it('returns each bill its own amount in the one refund', async () => {
    const pending = {
      entityKey: `REFUND#${SCHOOL}#rf-1`, refundId: 'rf-1', paymentId: 'pay-1', invoiceId: 'inv-1', studentId: 'stu-1',
      amount: 500, bills: bills(), returnMethod: 'bank_transfer', reason: 'Left mid-term', requestedBy: 'acct-1',
      requestedAt: '2027-01-10T00:00:00.000Z', status: 'processing', version: 3,
    };
    const { service, paymentsService, dynamoDBClient } = build({ stored: pending });
    (dynamoDBClient as any).updateItemWithAudit = jest.fn(async () => ({ ...pending, status: 'completed' }));
    await service.complete(SCHOOL, 'rf-1', ctx('principal-1', 'Principal'));
    expect(paymentsService.refund).toHaveBeenCalledWith(
      SCHOOL,
      'pay-1',
      expect.objectContaining({ amount: 500 }),
      expect.anything(),
      { invoiceLegs: bills(), closes: expect.objectContaining({ refundRequestId: 'rf-1' }) },
    );
  });
});
