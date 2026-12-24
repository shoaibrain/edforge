/**
 * FIN-5.7 (D-3) — a `price_reduced` refund hands money back AND lowers the
 * charge by the same amount, in the refund's one transaction: the payment, a
 * single invoice Update (`amountPaid −= x`, `amountCredited += x`), a refund
 * credit −x and an adjustment debit −x on one account Update, and the audit
 * rows. The real invoice and ledger builders are used.
 */

import { Logger } from '@nestjs/common';
import { createRefundSchema, createRefundWithModeSchema } from '@aibrains/shared-types';
import { PaymentsService, refundRequestHash } from './payments.service';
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

const account = { tenantId: 'tenant-1', entityKey: `BILLING_ACCOUNT#${SCHOOL}#stu-1`, accountId: 'acct-1', studentId: 'stu-1', balance: 0, totalPaid: 4000, version: 9 } as BillingAccountEntity;

function makeService(pay: PaymentEntity = payment(), inv: InvoiceEntity = invoice(), roles: string[] = ['Principal']) {
  const store = new Map<string, unknown>([[pay.entityKey, pay], [inv.entityKey, inv], [account.entityKey, account]]);
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('t'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => store.get(key) ?? null),
    batchGetItems: jest.fn(async (_c: unknown, keys: { entityKey: string }[]) => keys.map(k => store.get(k.entityKey)).filter(Boolean)),
    transactWrite: jest.fn().mockResolvedValue(undefined),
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
  return { service, dynamoDBClient, identity };
}

const tx = (ddb: { transactWrite: jest.Mock }) => ddb.transactWrite.mock.calls.at(-1)![1] as any[];
const req = (extra: Record<string, unknown> = {}) =>
  ({ amount: 1000, reason: 'Stationery kit price reduced', idempotencyKey: KEY, mode: 'price_reduced', ...extra }) as any;

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('refund mode — schema and key', () => {
  it('the mode is optional and validated; createRefundSchema itself drops it', () => {
    expect(createRefundWithModeSchema.parse(req()).mode).toBe('price_reduced');
    expect(createRefundWithModeSchema.parse(req({ mode: undefined })).mode).toBeUndefined();
    expect(createRefundWithModeSchema.safeParse(req({ mode: 'other' })).success).toBe(false);
    expect(createRefundSchema.parse(req())).not.toHaveProperty('mode');
  });

  it('a return_money refund hashes as before modes existed; price_reduced does not', () => {
    const base = refundRequestHash('pay-1', { amount: 1000, reason: 'r' });
    expect(refundRequestHash('pay-1', { amount: 1000, reason: 'r', mode: 'return_money' })).toBe(base);
    expect(refundRequestHash('pay-1', { amount: 1000, reason: 'r', mode: 'price_reduced' })).not.toBe(base);
  });
});

describe('PaymentsService.refund — price_reduced (FIN-5.7)', () => {
  const flag = process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
  beforeEach(() => { process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = 'true'; });
  afterAll(() => {
    if (flag === undefined) delete process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
    else process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = flag;
  });

  it('4,000 paid, refund 1,000 → one invoice Update: paid stays paid, due 0; balance unchanged; totalPaid −1,000', async () => {
    const { service, dynamoDBClient } = makeService();

    await service.refund(SCHOOL, 'pay-1', req(), ctx);

    const items = tx(dynamoDBClient);
    const invoiceUpdates = items.filter(i => i.Update?.Key?.entityKey === `INVOICE#${SCHOOL}#inv-1`);
    expect(invoiceUpdates).toHaveLength(1);
    expect(invoiceUpdates[0].Update.ExpressionAttributeValues).toMatchObject({
      ':amountPaid': 3000, ':amountCredited': 1000, ':amountDue': 0, ':newStatus': 'paid', ':expectedStatus': 'paid',
    });
    expect(invoiceUpdates[0].Update.ExpressionAttributeValues[':adjustment'][0]).toMatchObject({
      amount: 1000, source: 'refund', reason: 'Stationery kit price reduced',
    });

    const ledger = items.filter(i => i.Put?.Item?.entityType === 'LEDGER_ENTRY').map(i => i.Put.Item);
    expect(ledger.map(e => [e.entryType, e.debit, e.credit])).toEqual([['refund', 0, -1000], ['adjustment', -1000, 0]]);

    const accountUpdates = items.filter(i => i.Update?.Key?.entityKey === account.entityKey);
    expect(accountUpdates).toHaveLength(1);
    expect(accountUpdates[0].Update.ExpressionAttributeValues).toMatchObject({ ':newBalance': 0, ':newTotalPaid': 3000 });

    const audits = items.filter(i => i.Put?.Item?.entityType === 'FINANCE_AUDIT').map(i => i.Put.Item);
    expect(audits.map(a => a.action)).toEqual(['payment.refunded', 'invoice.charge_adjusted']);
    expect(audits[1]).toMatchObject({
      subjectId: 'inv-1', amount: 1000,
      after: { status: 'paid', amountDue: 0, amountCredited: 1000, derivedFrom: 'payment.refunded' },
    });
    expect(audits[0].after).not.toHaveProperty('derivedFrom');

    expect(items.at(-1).Put.Item.entityKey).toBe(`REFUND_IDEMPOTENCY#${SCHOOL}#${KEY}`);
  });

  it('without a mode the refund still re-opens the charge (return_money)', async () => {
    const { service, dynamoDBClient } = makeService();
    await service.refund(SCHOOL, 'pay-1', req({ mode: undefined }), ctx);
    const items = tx(dynamoDBClient);
    expect(items.filter(i => i.Put?.Item?.entryType === 'adjustment')).toHaveLength(0);
    expect(items[1].Update.ExpressionAttributeValues).toMatchObject({ ':amountPaid': 3000, ':amountDue': 1000, ':newStatus': 'partially_paid' });
  });

  it('is refused while charge adjustments are off', async () => {
    delete process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
    const { service, dynamoDBClient } = makeService();
    await expect(service.refund(SCHOOL, 'pay-1', req(), ctx)).rejects.toMatchObject({
      status: 404, response: { code: 'CHARGE_ADJUSTMENTS_DISABLED' },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('an Accountant is refused with 403 APPROVER_REQUIRED before the payment is read', async () => {
    const { service, dynamoDBClient } = makeService(payment(), invoice(), ['Accountant']);
    await expect(service.refund(SCHOOL, 'pay-1', req(), ctx)).rejects.toMatchObject({
      status: 403, response: { code: 'APPROVER_REQUIRED', params: { action: 'price_reduced_refund' } },
    });
    expect(dynamoDBClient.getItem).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('an Accountant may still refund with return_money', async () => {
    const { service, dynamoDBClient, identity } = makeService(payment(), invoice(), ['Accountant']);
    await service.refund(SCHOOL, 'pay-1', req({ mode: 'return_money' }), ctx);
    expect(identity.getSchoolRoles).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
  });

  it('is refused for a payment that went to several invoices', async () => {
    const multi = payment({
      invoiceId: null as any,
      applications: [
        { targetType: 'invoice', invoiceId: 'inv-1', amount: 2000 },
        { targetType: 'invoice', invoiceId: 'inv-2', amount: 2000 },
      ] as any,
    });
    const { service } = makeService(multi);
    await expect(service.refund(SCHOOL, 'pay-1', req({ amount: 4000 }), ctx)).rejects.toMatchObject({
      response: { code: 'REFUND_ADJUSTMENT_SINGLE_INVOICE_ONLY' },
    });
  });

  it('is refused when it would hand back more than the invoice still holds as paid', async () => {
    const { service, dynamoDBClient } = makeService(payment(), invoice({ status: 'partially_paid', amountPaid: 1000, amountDue: 3000 }));
    await expect(service.refund(SCHOOL, 'pay-1', req({ amount: 1000.01 }), ctx)).rejects.toMatchObject({
      status: 400,
      response: { code: 'INVOICE_NOT_ADJUSTABLE', params: { amountPaid: 1000, amount: 1000.01 } },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('hands back exactly what the invoice holds as paid', async () => {
    const { service, dynamoDBClient } = makeService(payment(), invoice({ status: 'partially_paid', amountPaid: 1000, amountDue: 3000 }));
    await service.refund(SCHOOL, 'pay-1', req({ amount: 1000 }), ctx);
    const inv = tx(dynamoDBClient).find(i => i.Update?.Key?.entityKey === `INVOICE#${SCHOOL}#inv-1`).Update;
    expect(inv.ExpressionAttributeValues).toMatchObject({ ':amountPaid': 0, ':amountCredited': 1000, ':amountDue': 3000 });
  });

  it.each(['cancelled', 'written_off'])('is refused when the invoice is %s', async (status) => {
    const { service, dynamoDBClient } = makeService(payment(), invoice({ status: status as any }));
    await expect(service.refund(SCHOOL, 'pay-1', req(), ctx)).rejects.toMatchObject({
      response: { code: 'INVOICE_NOT_ADJUSTABLE' },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });
