/**
 * #2366 — one online payment for several bills.
 *
 * Start: every bill is checked before the gateway is reached; one pending
 * payment carries the split as applications, and its session names every
 * student. Finish: the gateway's confirmation writes one payment, one apply
 * per bill with exactly its share, ledger lines per student and audit rows in
 * one transaction; a repeated callback writes nothing; a bill paid meanwhile
 * refuses the whole completion and leaves the payment pending.
 */
import { Logger } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import { fromPaisa, toPaisa } from '../common/utils/money';

const ctx = { tenantId: 'tenant-1', userId: 'parent-1', jwtToken: 'jwt', role: 'Parent' } as any;
const SCHOOL = '44444444-4444-4444-8444-444444444444';

const invoice = (n: number, studentId: string, amountDue: number, over: Record<string, unknown> = {}) => ({
  invoiceId: `inv-${n}`,
  invoiceNumber: `INV-${n}`,
  studentId,
  studentAccountId: `acc-${studentId}`,
  status: 'issued',
  amountDue,
  grandTotal: amountDue,
  currency: 'NPR',
  dueDate: `2026-0${n}-01`,
  version: 1,
  ...over,
});

function build(opts: { hasAdapter?: boolean } = {}) {
  const store = new Map<string, any>();
  const dynamo = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('finance'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => store.get(key)),
    putItem: jest.fn(),
    updateItem: jest.fn(),
    transactWrite: jest.fn(),
    queryGSI: jest.fn().mockResolvedValue({ items: [] }),
  };
  const invoicesById = new Map<string, any>();
  const invoices = {
    getEntity: jest.fn(async (_s: string, id: string) => {
      const inv = invoicesById.get(id);
      if (!inv) throw Object.assign(new Error('not found'), { status: 404 });
      return inv;
    }),
    get: jest.fn(async (_s: string, id: string) => {
      const inv = invoicesById.get(id);
      return { id, invoiceNumber: inv.invoiceNumber, status: inv.status, amountDue: inv.amountDue, grandTotal: inv.grandTotal };
    }),
    buildApplyPaymentTransactItem: jest.fn((inv: any, amount: number) => ({ item: { Update: { apply: inv.invoiceId, amount } } })),
  };
  const accounts = {
    buildCompositeLedgerTransactItems: jest.fn(async (account: any, inputs: any[]) => ({
      items: [...inputs.map((i) => ({ Put: { ledger: account.studentId, credit: i.credit } })), { Update: { account: account.studentId } }],
      ledgerEntries: inputs.map((_, k) => ({ entryId: `le-${account.studentId}-${k}` })),
    })),
  };
  const adapter = {
    gatewayName: 'khalti',
    initiatePayment: jest.fn().mockResolvedValue({ redirectUrl: 'https://gateway.example/pay', method: 'redirect' }),
    verifyPayment: jest.fn().mockResolvedValue({ success: true, status: 'completed', gatewayTransactionId: 'gtx-1' }),
  };
  const registry = { hasAdapter: jest.fn().mockReturnValue(opts.hasAdapter ?? true), getAdapter: jest.fn().mockReturnValue(adapter) };
  const events = { publishPaymentCompleted: jest.fn().mockResolvedValue(undefined) };
  const sequence = { nextReceiptNumber: jest.fn().mockResolvedValue('RCP-0001') };
  const service = new PaymentsService(
    dynamo as any, events as any, sequence as any, invoices as any, accounts as any,
    registry as any, { getEntity: jest.fn().mockResolvedValue({ isEnabled: true }) } as any, {} as any, {} as any,
  );
  jest.spyOn(service, 'getReceipt').mockResolvedValue({ receiptNumber: 'RCP-0001' } as any);
  return { service, dynamo, store, invoicesById, invoices, accounts, adapter, registry, events };
}

/** Start a payment and file what it wrote, as the table would. */
async function start(h: ReturnType<typeof build>, amount: number, applications: { invoiceId: string; amount: number }[]) {
  const res = await h.service.initiateMultiPayment(SCHOOL, {
    gateway: 'khalti', amount, applications, returnUrl: 'https://app.example/ok', cancelUrl: 'https://app.example/no',
  } as any, ctx);
  const [payPut, sessionPut] = h.dynamo.transactWrite.mock.calls.at(-1)![1];
  h.store.set(payPut.Put.Item.entityKey, payPut.Put.Item);
  h.store.set(sessionPut.Put.Item.entityKey, sessionPut.Put.Item);
  for (const studentId of new Set(sessionPut.Put.Item.studentIds as string[])) {
    h.store.set(`BILLING_ACCOUNT#${SCHOOL}#${studentId}`, { studentId, accountId: `acc-${studentId}` });
  }
  h.dynamo.transactWrite.mockClear();
  return { res, payment: payPut.Put.Item, session: sessionPut.Put.Item };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('initiateMultiPayment', () => {
  it('writes one pending payment carrying the split and a session naming every student', async () => {
    const h = build();
    h.invoicesById.set('inv-2', invoice(2, 'stu-a', 4100));
    h.invoicesById.set('inv-1', invoice(1, 'stu-b', 3200));
    const { res, payment, session } = await start(h, 6100, [
      { invoiceId: 'inv-2', amount: 4100 },
      { invoiceId: 'inv-1', amount: 2000 },
    ]);

    expect(payment).toMatchObject({
      status: 'pending', invoiceId: null, studentId: null, amount: 6100, currency: 'NPR', gateway: 'khalti',
      applications: [
        { targetType: 'invoice', invoiceId: 'inv-1', amount: 2000 },
        { targetType: 'invoice', invoiceId: 'inv-2', amount: 4100 },
      ],
    });
    expect(session).toMatchObject({ entityType: 'PAYMENT_SESSION', paymentId: payment.paymentId, studentIds: ['stu-b', 'stu-a'] });
    expect(h.adapter.initiatePayment).toHaveBeenCalledWith(expect.objectContaining({ amount: 6100, transactionId: session.entityKey.split('#').pop() }), expect.anything());
    expect(res).toMatchObject({ paymentId: payment.paymentId, amount: 6100, redirectUrl: 'https://gateway.example/pay', applications: payment.applications });
    expect(h.invoices.buildApplyPaymentTransactItem).not.toHaveBeenCalled();
  });

  it('refuses a stale amount before the gateway is reached, writing nothing', async () => {
    const h = build();
    h.invoicesById.set('inv-1', invoice(1, 'stu-a', 1000));
    h.invoicesById.set('inv-2', invoice(2, 'stu-b', 500));
    await expect(start(h, 1600, [{ invoiceId: 'inv-1', amount: 1000 }, { invoiceId: 'inv-2', amount: 600 }]))
      .rejects.toMatchObject({ response: { code: FinanceErrors.PAYMENT_APPLICATION_EXCEEDS_DUE } });
    expect(h.dynamo.transactWrite).not.toHaveBeenCalled();
    expect(h.adapter.initiatePayment).not.toHaveBeenCalled();
  });

  it('refuses mixed currencies', async () => {
    const h = build();
    h.invoicesById.set('inv-1', invoice(1, 'stu-a', 1000));
    h.invoicesById.set('inv-2', invoice(2, 'stu-b', 500, { currency: 'USD' }));
    await expect(start(h, 1500, [{ invoiceId: 'inv-1', amount: 1000 }, { invoiceId: 'inv-2', amount: 500 }]))
      .rejects.toMatchObject({ response: { code: FinanceErrors.PAYMENT_CURRENCY_MISMATCH } });
    expect(h.dynamo.transactWrite).not.toHaveBeenCalled();
  });

  it('stays off with no gateway adapter (online payments are off until the gateway epic)', async () => {
    const h = build({ hasAdapter: false });
    await expect(start(h, 1500, [{ invoiceId: 'inv-1', amount: 1000 }, { invoiceId: 'inv-2', amount: 500 }]))
      .rejects.toMatchObject({ response: { code: FinanceErrors.GATEWAY_NOT_ENABLED } });
    expect(h.invoices.getEntity).not.toHaveBeenCalled();
    expect(h.dynamo.transactWrite).not.toHaveBeenCalled();
  });
});

describe('verifyPayment for a several-bill session', () => {
  async function started() {
    const h = build();
    h.invoicesById.set('inv-1', invoice(1, 'stu-a', 3000));
    h.invoicesById.set('inv-2', invoice(2, 'stu-a', 1200.5));
    h.invoicesById.set('inv-3', invoice(3, 'stu-b', 800));
    const s = await start(h, 4500.5, [
      { invoiceId: 'inv-1', amount: 2500 },
      { invoiceId: 'inv-2', amount: 1200.5 },
      { invoiceId: 'inv-3', amount: 800 },
    ]);
    return { h, ...s, sessionId: s.session.entityKey.split('#').pop() as string };
  }

  it('resolves every student of the session for the ownership check', async () => {
    const { h, sessionId } = await started();
    await expect(h.service.resolveSessionContext(sessionId, ctx)).resolves.toEqual({
      schoolId: SCHOOL, studentId: 'stu-a', studentIds: ['stu-a', 'stu-b'],
    });
  });

  it('completes in one transaction, each bill taking exactly its share', async () => {
    const { h, payment, sessionId } = await started();
    const out = await h.service.verifyPayment(sessionId, {}, ctx);

    expect(h.dynamo.transactWrite).toHaveBeenCalledTimes(1);
    const items = h.dynamo.transactWrite.mock.calls[0][1];
    expect(items[0].Update).toMatchObject({
      Key: { entityKey: payment.entityKey },
      ConditionExpression: '#v = :currentVersion AND #status = :pending',
    });
    expect(items[0].Update.ExpressionAttributeValues).toMatchObject({ ':newStatus': 'completed', ':gtxId': 'gtx-1' });
    expect(items.filter((i: any) => i.Update?.apply).map((i: any) => [i.Update.apply, i.Update.amount])).toEqual([
      ['inv-1', 2500], ['inv-2', 1200.5], ['inv-3', 800],
    ]);
    expect(items.filter((i: any) => i.Put?.ledger).map((i: any) => [i.Put.ledger, i.Put.credit])).toEqual([
      ['stu-a', 2500], ['stu-a', 1200.5], ['stu-b', 800],
    ]);
    const audits = items.filter((i: any) => i.Put?.Item?.entityType === 'FINANCE_AUDIT' || i.Put?.Item?.action === 'payment.completed');
    expect(audits).toHaveLength(2);

    expect(out.status).toBe('completed');
    expect(out.payment).toMatchObject({ status: 'completed', receiptNumber: 'RCP-0001', amount: 4500.5 });
    expect(out.invoices!.map((i) => i.id)).toEqual(['inv-1', 'inv-2', 'inv-3']);
    expect(out.invoice.id).toBe('inv-1');
    expect(h.events.publishPaymentCompleted).toHaveBeenCalledWith('tenant-1', SCHOOL, payment.paymentId, null, 4500.5, 'khalti');
  });

  it('a stored split that does not sum to the payment is 409 and writes nothing', async () => {
    const { h, payment, sessionId } = await started();
    const applications = payment.applications.map((a: any, i: number) => (i === 0 ? { ...a, amount: a.amount - 0.01 } : a));
    h.store.set(payment.entityKey, { ...payment, applications });
    await expect(h.service.verifyPayment(sessionId, {}, ctx))
      .rejects.toMatchObject({ response: { code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS } });
    expect(h.dynamo.transactWrite).not.toHaveBeenCalled();
    expect(h.dynamo.updateItem).not.toHaveBeenCalled();
  });

  it('a repeated callback after completion writes nothing and answers the stored result', async () => {
    const { h, payment, sessionId } = await started();
    h.store.set(payment.entityKey, { ...payment, status: 'completed', receiptNumber: 'RCP-0001' });
    const out = await h.service.verifyPayment(sessionId, {}, ctx);
    expect(h.dynamo.transactWrite).not.toHaveBeenCalled();
    expect(h.adapter.verifyPayment).not.toHaveBeenCalled();
    expect(out.status).toBe('completed');
    expect(out.invoices).toHaveLength(3);
  });

  it('a callback racing another completion answers the winner, not an error', async () => {
    const { h, payment, sessionId } = await started();
    h.dynamo.transactWrite.mockImplementationOnce(async () => {
      h.store.set(payment.entityKey, { ...payment, status: 'completed', receiptNumber: 'RCP-0001' });
      throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] });
    });
    const out = await h.service.verifyPayment(sessionId, {}, ctx);
    expect(out.status).toBe('completed');
    expect(h.dynamo.transactWrite).toHaveBeenCalledTimes(1);
  });

  it('a bill paid meanwhile refuses the whole completion with 409 and leaves the payment pending', async () => {
    const { h, sessionId } = await started();
    h.invoicesById.set('inv-2', invoice(2, 'stu-a', 0, { status: 'paid' }));
    await expect(h.service.verifyPayment(sessionId, {}, ctx))
      .rejects.toMatchObject({ response: { code: FinanceErrors.PAYMENT_APPLICATION_EXCEEDS_DUE } });
    expect(h.dynamo.transactWrite).not.toHaveBeenCalled();
    expect(h.dynamo.updateItem).not.toHaveBeenCalled();
  });

  it('a bill partly paid meanwhile below its share is refused too: never over-applied', async () => {
    const { h, sessionId } = await started();
    h.invoicesById.set('inv-1', invoice(1, 'stu-a', 2499.99, { status: 'partially_paid' }));
    await expect(h.service.verifyPayment(sessionId, {}, ctx))
      .rejects.toMatchObject({ response: { code: FinanceErrors.PAYMENT_APPLICATION_EXCEEDS_DUE } });
    expect(h.dynamo.transactWrite).not.toHaveBeenCalled();
  });

  it('a failed gateway answer marks the payment failed and reports every bill', async () => {
    const { h, sessionId } = await started();
    h.adapter.verifyPayment.mockResolvedValueOnce({ success: false, status: 'failed', failureReason: 'declined' });
    const out = await h.service.verifyPayment(sessionId, {}, ctx);
    expect(out.status).toBe('failed');
    expect(out.invoices).toHaveLength(3);
    expect(h.dynamo.transactWrite).not.toHaveBeenCalled();
  });
});

describe('property: the completed write splits to the paisa', () => {
  function seeded(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }

  it('over 2000 generated payments, applies and ledger credits each sum to the payment and stay within each bill', async () => {
    const rand = seeded(23660);
    for (let run = 0; run < 2000; run++) {
      const h = build();
      const count = 2 + Math.floor(rand() * 19);
      const chosen: { invoiceId: string; amount: number }[] = [];
      let total = 0;
      for (let i = 1; i <= count; i++) {
        const due = 1 + Math.floor(rand() * 2_000_000);
        const take = 1 + Math.floor(rand() * due);
        h.invoicesById.set(`inv-${i}`, invoice(i, `stu-${Math.floor(rand() * 4)}`, fromPaisa(due), { dueDate: `2026-01-${String(1 + Math.floor(rand() * 28)).padStart(2, '0')}` }));
        chosen.push({ invoiceId: `inv-${i}`, amount: fromPaisa(take) });
        total += take;
      }
      const { session } = await start(h, fromPaisa(total), chosen);
      await h.service.verifyPayment(session.entityKey.split('#').pop(), {}, ctx);

      const items = h.dynamo.transactWrite.mock.calls[0][1];
      const applies = items.filter((i: any) => i.Update?.apply);
      const credits = items.filter((i: any) => i.Put?.ledger);
      expect(applies).toHaveLength(count);
      expect(applies.reduce((s: number, i: any) => s + toPaisa(i.Update.amount), 0)).toBe(total);
      expect(credits.reduce((s: number, i: any) => s + toPaisa(i.Put.credit), 0)).toBe(total);
      for (const a of applies) {
        expect(toPaisa(a.Update.amount)).toBeLessThanOrEqual(toPaisa(h.invoicesById.get(a.Update.apply).amountDue));
        expect(toPaisa(a.Update.amount)).toBe(toPaisa(chosen.find((c) => c.invoiceId === a.Update.apply)!.amount));
      }
    }
  });
});
