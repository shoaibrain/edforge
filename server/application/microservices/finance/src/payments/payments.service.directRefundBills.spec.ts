/** #2672 — a direct refund names its bills and how the money goes back, as a refund request does. */

import { Logger } from '@nestjs/common';
import { createRefundWithModeSchema } from '@aibrains/shared-types';
import { PaymentsService, refundRequestHash } from './payments.service';
import { paymentEntityToDto } from '../common/mappers/payment.mapper';
import { FinanceErrors } from '../common/errors/finance-errors';
import { InvoicesService } from '../invoices/invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import type { PaymentEntity } from '../common/entities/payment.entity';

const SCHOOL = 'school-1';
const KEY = '33333333-3333-4333-8333-333333333333';
const INV_1 = '11111111-1111-4111-8111-111111111111';
const INV_2 = '22222222-2222-4222-8222-222222222222';
const ctx = { tenantId: 'tenant-1', userId: 'op-1', jwtToken: 'jwt', role: 'TenantAdmin', schoolId: SCHOOL } as any;

const invoice = (invoiceId: string, amount: number) => ({
  tenantId: 'tenant-1', entityKey: `INVOICE#${SCHOOL}#${invoiceId}`, entityType: 'INVOICE', invoiceId,
  invoiceNumber: invoiceId.slice(0, 4), studentId: 'stu-1', schoolId: SCHOOL, lineItems: [], grandTotal: amount,
  amountPaid: amount, amountDue: 0, dueDate: '2026-12-15', status: 'paid', version: 4,
});
const account = { tenantId: 'tenant-1', entityKey: `BILLING_ACCOUNT#${SCHOOL}#stu-1`, accountId: 'acct-1', studentId: 'stu-1', balance: 0, totalPaid: 4000, version: 9 };

const familyPayment = () => ({
  tenantId: 'tenant-1', entityKey: `PAYMENT#${SCHOOL}#pay-1`, entityType: 'PAYMENT', paymentId: 'pay-1',
  invoiceId: '', studentId: 'stu-1', schoolId: SCHOOL, amount: 4000, currency: 'NPR', gateway: 'cash',
  status: 'completed', receiptNumber: 'RCP-1', refunds: [], version: 2,
  applications: [
    { targetType: 'invoice', invoiceId: INV_1, amount: 3000 },
    { targetType: 'invoice', invoiceId: INV_2, amount: 1000 },
  ],
}) as unknown as PaymentEntity;

const rules = (on: boolean) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: on ? { 'finMoneyApprovals@tenant:tenant-1': 'on' } : {} });
};
const saved = process.env.CORE_FLAGS_JSON;

function make(pay: PaymentEntity = familyPayment()) {
  const rows = [pay, invoice(INV_1, 3000), invoice(INV_2, 1000), account];
  const store = new Map<string, unknown>(rows.map((r) => [r.entityKey, r]));
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('t'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => store.get(key) ?? null),
    batchGetItems: jest.fn(async (_c: unknown, keys: { entityKey: string }[]) => keys.map((k) => store.get(k.entityKey)).filter(Boolean)),
    transactWrite: jest.fn(async (..._a: unknown[]) => undefined),
    queryGSI: jest.fn(async () => ({ items: [], hasMore: false })),
  };
  const accounts = new StudentAccountsService(ddb as any, { getTenantTimezone: jest.fn().mockResolvedValue(null) } as any);
  const invoices = new InvoicesService(ddb as any, {} as any, {} as any, {} as any, {} as any, {} as any, accounts, {} as any);
  const service = new PaymentsService(
    ddb as any,
    { publishRefundProcessed: jest.fn().mockResolvedValue(undefined) } as any,
    {} as any, invoices, accounts, {} as any, {} as any,
    { getSchoolRoles: jest.fn().mockResolvedValue(['Principal']) } as any,
    {} as any,
  );
  return { service, ddb };
}

const body = (extra: Record<string, unknown> = {}) => ({ amount: 500, reason: 'fee removed', idempotencyKey: KEY, ...extra }) as any;
const refundWritten = (ddb: { transactWrite: jest.Mock }) => {
  const items = ddb.transactWrite.mock.calls.at(-1)![1] as any[];
  return { items, refund: items[0].Update.ExpressionAttributeValues[':refunds'].at(-1) };
};

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
});
afterAll(() => { process.env.CORE_FLAGS_JSON = saved; });

describe('direct refund with named bills (#2672)', () => {
  it('the route body keeps bills and returnMethod', () => {
    const parsed = createRefundWithModeSchema.parse(body({ bills: [{ invoiceId: INV_2, amount: 500 }], returnMethod: 'cash' }));
    expect(parsed).toMatchObject({ bills: [{ invoiceId: INV_2, amount: 500 }], returnMethod: 'cash' });
  });

  it('returns part of one bill of a family payment and records how the money went back', async () => {
    rules(true);
    const { service, ddb } = make();
    await service.refundDirectly(SCHOOL, 'pay-1', body({ bills: [{ invoiceId: INV_2, amount: 500 }], returnMethod: 'bank_transfer' }), ctx);
    const { items, refund } = refundWritten(ddb);
    expect(refund).toMatchObject({ amount: 500, legs: [{ invoiceId: INV_2, amount: 500 }], returnMethod: 'bank_transfer' });
    const keys = items.map((i) => i.Update?.Key.entityKey).filter(Boolean);
    expect(keys).toContain(`INVOICE#${SCHOOL}#${INV_2}`);
    expect(keys).not.toContain(`INVOICE#${SCHOOL}#${INV_1}`);
    expect(paymentEntityToDto({ ...familyPayment(), refunds: [refund] } as any).refunds[0]).toMatchObject({ returnMethod: 'bank_transfer' });
  });

  it.each([
    ['bills without a return method', { bills: [{ invoiceId: INV_2, amount: 500 }] }, FinanceErrors.REFUND_REQUEST_SHAPE_INVALID],
    ['a bill named twice', { returnMethod: 'cash', bills: [{ invoiceId: INV_2, amount: 250 }, { invoiceId: INV_2, amount: 250 }] }, FinanceErrors.REFUND_REQUEST_SHAPE_INVALID],
    ['bills that do not add up to the amount', { returnMethod: 'cash', bills: [{ invoiceId: INV_2, amount: 400 }] }, FinanceErrors.REFUND_REQUEST_SHAPE_INVALID],
    ['a bill the payment did not pay', { returnMethod: 'cash', bills: [{ invoiceId: KEY, amount: 500 }] }, FinanceErrors.PAYMENT_REFUND_LEGS_INVALID],
  ])('refuses %s', async (_name, extra, code) => {
    rules(true);
    const { service, ddb } = make();
    await expect(service.refundDirectly(SCHOOL, 'pay-1', body(extra), ctx)).rejects.toMatchObject({ response: { code } });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('refuses more than a bill has left', async () => {
    rules(true);
    const { service, ddb } = make();
    await expect(
      service.refundDirectly(SCHOOL, 'pay-1', body({ amount: 1200, returnMethod: 'cash', bills: [{ invoiceId: INV_2, amount: 1200 }] }), ctx),
    ).rejects.toMatchObject({ response: { code: FinanceErrors.PAYMENT_REFUND_LEGS_INVALID } });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it.each([{ bills: [{ invoiceId: INV_2, amount: 500 }], returnMethod: 'cash' }, { returnMethod: 'cash' }])(
    'with the switch off, %o is refused and nothing is written',
    async (extra) => {
      rules(false);
      const { service, ddb } = make();
      await expect(service.refundDirectly(SCHOOL, 'pay-1', body(extra), ctx)).rejects.toMatchObject({ response: { code: FinanceErrors.FEATURE_DISABLED } });
      expect(ddb.transactWrite).not.toHaveBeenCalled();
    },
  );

  it('a resend that says the money went back another way is not the same request', () => {
    const bills = [{ invoiceId: INV_1, amount: 500 }];
    expect(refundRequestHash('pay-1', body({ bills, returnMethod: 'cash' })))
      .not.toBe(refundRequestHash('pay-1', body({ bills, returnMethod: 'bank_transfer' })));
    expect(refundRequestHash('pay-1', body({ returnMethod: 'cash' }))).not.toBe(refundRequestHash('pay-1', body()));
  });

  it('a resend that names other bills is not the same request; a plain resend hashes as before', () => {
    const plain = refundRequestHash('pay-1', body());
    expect(refundRequestHash('pay-1', body({ bills: undefined, returnMethod: undefined }))).toBe(plain);
    expect(refundRequestHash('pay-1', body({ bills: [{ invoiceId: INV_1, amount: 500 }], returnMethod: 'cash' })))
      .not.toBe(refundRequestHash('pay-1', body({ bills: [{ invoiceId: INV_2, amount: 500 }], returnMethod: 'cash' })));
  });

  const partly = () => ({
    ...familyPayment(), status: 'partially_refunded',
    refunds: [{ id: 'r-1', amount: 500, status: 'completed', legs: [{ invoiceId: INV_2, amount: 500 }] }],
  }) as unknown as PaymentEntity;

  it('with the switch off, the rest after a part refund still returns only what is left', async () => {
    rules(false);
    const { service, ddb } = make(partly());
    await service.refundDirectly(SCHOOL, 'pay-1', body({ amount: 3500 }), ctx);
    expect(refundWritten(ddb).refund.legs).toEqual([{ invoiceId: INV_1, amount: 3000 }, { invoiceId: INV_2, amount: 500 }]);
  });

  it('a bill already returned in full is left out of the rest', async () => {
    rules(true);
    const pay = { ...partly(), refunds: [{ id: 'r-1', amount: 1000, status: 'completed', legs: [{ invoiceId: INV_2, amount: 1000 }] }] } as unknown as PaymentEntity;
    const { service, ddb } = make(pay);
    await service.refundDirectly(SCHOOL, 'pay-1', body({ amount: 3000 }), ctx);
    expect(refundWritten(ddb).refund.legs).toEqual([{ invoiceId: INV_1, amount: 3000 }]);
  });

  it.each([
    ['naming no bills', {}],
    ['naming the bills', { returnMethod: 'cash', bills: [{ invoiceId: INV_1, amount: 3000 }, { invoiceId: INV_2, amount: 500 }] }],
  ])('after part of one bill went back, refunding the rest %s returns only what is left', async (_name, extra) => {
    rules(true);
    const { service, ddb } = make(partly());
    await service.refundDirectly(SCHOOL, 'pay-1', body({ amount: 3500, ...extra }), ctx);
    const { items, refund } = refundWritten(ddb);
    expect(refund.legs).toEqual([{ invoiceId: INV_1, amount: 3000 }, { invoiceId: INV_2, amount: 500 }]);
    const moved = items.find((i) => i.Update?.Key.entityKey === `BILLING_ACCOUNT#${SCHOOL}#stu-1`).Update.ExpressionAttributeValues;
    expect(moved).toMatchObject({ ':newBalance': account.balance + 3500, ':newTotalPaid': account.totalPaid - 3500 });
  });

});
