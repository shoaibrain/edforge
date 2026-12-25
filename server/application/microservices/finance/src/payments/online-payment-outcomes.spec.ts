/**
 * Online payments: an unknown answer from the provider is never "failed", and
 * a payment turns paid only together with its bill, once. Made-up data; the
 * provider is a stub.
 */
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { Logger } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PaymentSweepService } from '../common/services/payment-sweep.service';
import { EsewaAdapter } from '../payment-gateways/adapters/esewa.adapter';
import { KhaltiAdapter } from '../payment-gateways/adapters/khalti.adapter';

const SCHOOL = '44444444-4444-4444-8444-444444444444';
const ctx = { tenantId: 't1', userId: 'parent-1', jwtToken: 'jwt', role: 'Parent', email: '' } as any;
const config = { isEnabled: true, isTestMode: true, gateway: 'khalti', credentialsRef: 'ref', credentials: { merchantCode: 'M', secretKey: 'k' } };

beforeEach(() => {
  for (const level of ['log', 'warn', 'error', 'debug'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

/** One pending payment, its bill and account, in a fake table that honours the pending condition. */
function world(answer: () => Promise<unknown>, over: Record<string, unknown> = {}) {
  const payment: any = {
    tenantId: 't1', schoolId: SCHOOL, paymentId: 'p1', entityKey: `PAYMENT#${SCHOOL}#p1`, gateway: 'khalti',
    gatewaySessionId: 'sess-1', invoiceId: 'inv-1', studentId: 'st-1', amount: 100, currency: 'NPR', status: 'pending',
    version: 1, createdAt: '2026-01-01T00:00:00.000Z', metadata: { gatewayPidx: 'pidx-1' }, ...over,
  };
  const rows: Record<string, any> = { [payment.entityKey]: payment };
  const read = (key: string) => {
    if (rows[key]) return { ...rows[key] };
    if (key.startsWith('SESSION#') || key.startsWith('PAYMENT_SESSION#')) return { paymentId: 'p1', schoolId: SCHOOL, invoiceId: 'inv-1' };
    if (key.startsWith('BILLING_ACCOUNT#')) return { entityKey: key };
    if (key.startsWith('GATEWAY')) return config;
    return null;
  };
  const transactions: any[][] = [];
  const client = {
    send: jest.fn(async (cmd: any) => {
      if (cmd.type === 'ScanCommand') return { Items: Object.values(rows).map((r) => ({ ...r })) };
      if (cmd.type === 'GetCommand') return { Item: read(cmd.params.Key.entityKey) ?? config };
      throw new Error(`unexpected ${cmd.type}`);
    }),
  };
  const dynamo = {
    getTableName: () => 'tbl',
    getSystemClient: () => client,
    getClient: jest.fn().mockResolvedValue(client),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.includes('SESSION') ? { paymentId: 'p1', schoolId: SCHOOL, invoiceId: 'inv-1' } : read(key))),
    updateItem: jest.fn(),
    putItem: jest.fn(),
    transactWrite: jest.fn(async (_c: unknown, items: any[]) => {
      if (payment.status !== 'pending') throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
      transactions.push(items);
      payment.status = 'completed';
    }),
  };
  const invoice = { invoiceId: 'inv-1', invoiceNumber: 'INV-1', status: 'issued', amountDue: 100, grandTotal: 100, studentId: 'st-1' };
  const invoices = {
    getEntity: jest.fn().mockResolvedValue(invoice),
    get: jest.fn().mockResolvedValue({ ...invoice, id: 'inv-1' }),
    buildApplyPaymentTransactItem: jest.fn(() => ({ item: { Update: { marker: 'bill' } } })),
  };
  const accounts = {
    buildLedgerEntryTransactItems: jest.fn().mockResolvedValue({ items: [{ Put: { marker: 'ledger' } }], ledgerEntry: { entryId: 'le-1' } }),
  };
  const verifyPayment = jest.fn(answer);
  const registry: any = { hasAdapter: () => true };
  registry.getAdapter = () => ({ verifyPayment, initiatePayment: registry.initiatePayment });
  const events = { publishPaymentCompleted: jest.fn().mockResolvedValue(undefined) };
  const sequence = { nextReceiptNumber: jest.fn().mockResolvedValue('RCP-1') };
  const service = new PaymentsService(
    dynamo as any, events as any, sequence as any, invoices as any,
    accounts as any, registry as any, { getEntity: jest.fn().mockResolvedValue(config) } as any, {} as any, {} as any,
  );
  jest.spyOn(service, 'getReceipt').mockResolvedValue({} as never);
  const sweep = new PaymentSweepService(dynamo as any, registry as any, { getForJob: jest.fn().mockResolvedValue({ secretKey: 'k' }) } as any, service);
  return { service, sweep, dynamo, payment, transactions, verifyPayment, registry, sequence };
}

const unknown: Array<[string, () => Promise<unknown>]> = [
  ['the check fails', async () => { throw new Error('socket hang up'); }],
  ['the provider says pending', async () => ({ success: false, status: 'pending' })],
];

describe.each(unknown)('when %s', (_label, answer) => {
  it('verify leaves the payment pending', async () => {
    const { service, dynamo } = world(answer);
    const res = await service.verifyPayment('sess-1', {}, ctx);
    expect(res.payment.status).toBe('pending');
    expect(dynamo.updateItem).not.toHaveBeenCalled();
    expect(dynamo.transactWrite).not.toHaveBeenCalled();
  });

  it('the cleanup leaves the payment pending and asks again next time', async () => {
    const { sweep, dynamo, verifyPayment } = world(answer);
    await sweep.sweep();
    await sweep.sweep();
    expect(dynamo.updateItem).not.toHaveBeenCalled();
    expect(dynamo.transactWrite).not.toHaveBeenCalled();
    expect(verifyPayment).toHaveBeenCalledTimes(2);
  });
});

describe('the cleanup and a payment the provider confirms', () => {
  const paid = async () => ({ success: true, status: 'completed', gatewayTransactionId: 'g1' });

  it('marks it paid and updates the bill and ledger in one transaction, once', async () => {
    const { sweep, dynamo, transactions } = world(paid);
    await sweep.sweep();
    await sweep.sweep();
    expect(dynamo.updateItem).not.toHaveBeenCalled();
    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toEqual(expect.arrayContaining([{ Update: { marker: 'bill' } }, { Put: { marker: 'ledger' } }]));
    expect(transactions[0][0].Update.ConditionExpression).toContain('#status = :pending');
  });

  it('numbers a swept receipt by the stored school zone', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-31T18:45:00Z'), advanceTimers: true });
    const { sweep, dynamo, sequence } = world(paid);
    const read = dynamo.getItem.getMockImplementation()!;
    dynamo.getItem.mockImplementation(async (c, t, key: string) =>
      key === EntityKeyBuilder.tenantTimezone() ? { timeZone: 'Asia/Kathmandu' } : read(c, t, key));

    await sweep.sweep();
    jest.useRealTimers();

    expect(sequence.nextReceiptNumber).toHaveBeenCalledWith(expect.anything(), 't1', SCHOOL, undefined, '2027-01-01');
  });

  it('asks Khalti with the stored payment reference', async () => {
    const { sweep, verifyPayment } = world(paid);
    await sweep.sweep();
    expect((verifyPayment.mock.calls[0] as any)[0].callbackData).toEqual({ pidx: 'pidx-1' });
  });
});

it('verify asks Khalti with the stored payment reference', async () => {
  const { service, verifyPayment } = world(async () => ({ success: false, status: 'pending' }));
  await service.verifyPayment('sess-1', { pidx: 'other-ref' }, ctx);
  expect((verifyPayment.mock.calls[0] as any)[0].callbackData.pidx).toBe('pidx-1');
});

describe('what a provider adapter calls unknown', () => {
  const failing = (error: unknown) => ({ get: jest.fn().mockRejectedValue(error), post: jest.fn().mockRejectedValue(error) }) as any;
  const answering = (data: unknown) => ({ get: jest.fn().mockResolvedValue({ data }), post: jest.fn().mockResolvedValue({ data }) }) as any;
  const input = { transactionId: 'sess-1', amount: 100, callbackData: { pidx: 'pidx-1' } };

  it.each([
    ['eSewa unreachable', new EsewaAdapter(failing(new Error('timeout')))],
    ['Khalti unreachable', new KhaltiAdapter(failing(new Error('timeout')))],
    ['eSewa an unrecognised status', new EsewaAdapter(answering({ status: 'SOMETHING_NEW', total_amount: 100 }))],
    ['Khalti an unrecognised status', new KhaltiAdapter(answering({ status: 'Something new', total_amount: 10000 }))],
    ['eSewa paid with another amount', new EsewaAdapter(answering({ status: 'COMPLETE', total_amount: 7 }))],
    ['Khalti paid with another amount', new KhaltiAdapter(answering({ status: 'Completed', total_amount: 7 }))],
  ])('%s', async (_label, adapter) => {
    expect(await adapter.verifyPayment(input, config as any)).toMatchObject({ success: false, status: 'pending' });
  });

  it('Khalti with no payment reference was never asked', async () => {
    const http = answering({});
    expect(await new KhaltiAdapter(http).verifyPayment({ ...input, callbackData: {} }, config as any)).toMatchObject({ status: 'pending' });
    expect(http.post).not.toHaveBeenCalled();
  });

  it.each([['Expired', 'failed'], ['User canceled', 'cancelled']])('Khalti answering %s with an error code is still its answer', async (status, expected) => {
    const adapter = new KhaltiAdapter(failing(Object.assign(new Error('400'), { response: { status: 400, data: { status } } })));
    expect(await adapter.verifyPayment(input, config as any)).toMatchObject({ success: false, status: expected });
  });
});

describe('a second online payment for a bill whose first is unconfirmed', () => {
  const start = { gateway: 'khalti', invoiceId: 'inv-1', amount: 100, returnUrl: 'https://x/ok', cancelUrl: 'https://x/no' } as any;
  const old = { createdAt: '2025-01-01T00:00:00.000Z' };

  function withEarlier(answer: () => Promise<unknown>, over: Record<string, unknown> = {}) {
    const w = world(answer, { ...old, ...over });
    Object.assign(w.dynamo, {
      queryGSI: jest.fn(async () => ({ items: w.payment.status === 'pending' ? [{ ...w.payment }] : [] })),
    });
    w.dynamo.transactWrite.mockImplementation(async (_c: unknown, items: any[]) => {
      w.transactions.push(items);
      if (items[0].Update) w.payment.status = 'completed';
    });
    Object.assign(w.registry, {
      initiatePayment: jest.fn().mockResolvedValue({ redirectUrl: 'https://provider.example/pay', method: 'redirect' }),
    });
    return w;
  }
  const started = (w: ReturnType<typeof withEarlier>) => w.transactions.filter((items) => items[0].Put);

  it.each(unknown)('however old, is refused when %s', async (_label, answer) => {
    const w = withEarlier(answer);
    await expect(w.service.initiatePayment(SCHOOL, start, ctx)).rejects.toMatchObject({
      response: { code: 'PAYMENT_CONFIRMING', params: { paymentId: 'p1', paymentSessionId: 'sess-1' } },
    });
    expect(started(w)).toHaveLength(0);
  });

  it('names no payment to a payer who was not checked for every child in it', async () => {
    const w = withEarlier(async () => ({ success: false, status: 'pending' }));
    jest.spyOn(w.service, 'resolveSessionContext').mockResolvedValue({ schoolId: SCHOOL, studentId: 'st-1', studentIds: ['st-1', 'st-other'] } as never);
    const error = await w.service.initiatePayment(SCHOOL, start, ctx).catch((e) => e);
    expect(error.response.code).toBe('PAYMENT_CONFIRMING');
    expect(error.response.params).toBeUndefined();
  });

  it('records the first when the provider now confirms it, and starts no other', async () => {
    const w = withEarlier(async () => ({ success: true, status: 'completed' }));
    await expect(w.service.initiatePayment(SCHOOL, start, ctx)).rejects.toMatchObject({
      response: { code: 'PAYMENT_ALREADY_CONFIRMED', params: { paymentSessionId: 'sess-1' } },
    });
    expect(w.payment.status).toBe('completed');
    expect(started(w)).toHaveLength(0);
  });

  it('starts, claiming the bill, once the provider says the first did not happen', async () => {
    const w = withEarlier(async () => ({ success: false, status: 'failed' }));
    await w.service.initiatePayment(SCHOOL, start, ctx);
    expect(w.dynamo.updateItem).toHaveBeenCalled();
    expect(started(w)[0][1].Update.UpdateExpression).toBe('SET onlinePaymentId = :new');
  });

  it('answers still confirming when another start claimed the bill first', async () => {
    const w = withEarlier(async () => ({ success: false, status: 'failed' }));
    w.dynamo.transactWrite.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    await expect(w.service.initiatePayment(SCHOOL, start, ctx)).rejects.toMatchObject({ response: { code: 'PAYMENT_CONFIRMING' } });
  });

  it('starts after the office released the first, which stays pending', async () => {
    const w = withEarlier(async () => ({ success: false, status: 'pending' }), { metadata: { gatewayPidx: 'pidx-1', releasedAt: '2026-01-02' } });
    await w.service.initiatePayment(SCHOOL, start, ctx);
    expect(started(w)).toHaveLength(1);
    expect(w.payment.status).toBe('pending');
  });

  it('release keeps the payment pending and audits who and why', async () => {
    const w = withEarlier(async () => ({ success: false, status: 'pending' }));
    const audited = jest.fn();
    Object.assign(w.dynamo, { updateItemWithAudit: audited });
    const released = await w.service.releasePendingPayment(SCHOOL, 'p1', 'Provider cannot say', { ...ctx, userId: 'office-1' });
    expect(released.status).toBe('pending');
    expect(audited.mock.calls[0][4][':metadata']).toMatchObject({ releasedBy: 'office-1', releaseReason: 'Provider cannot say' });
    expect(audited.mock.calls[0][7].Put.Item.action).toBe('payment.released');
  });

  it('leaves a confirmed payment its bill can no longer take pending, with an error line', async () => {
    const logged = jest.spyOn(Logger.prototype, 'error');
    const w = withEarlier(async () => ({ success: true, status: 'completed' }), { amount: 500 });
    await w.sweep.sweep();
    expect(w.payment.status).toBe('pending');
    expect(w.dynamo.transactWrite).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ action: 'payment.confirmed_not_applied' }));
  });
});
