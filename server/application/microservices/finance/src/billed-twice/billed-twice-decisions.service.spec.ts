import { BadRequestException, ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { BilledTwiceDecisionsService } from './billed-twice-decisions.service';
import { billedTwiceDecisionListResponseSchema, billedTwiceDecisionSchema, billedTwiceDecisionViewSchema } from '@aibrains/shared-types';
import { billedTwicePairKey } from '../common/entities/billed-twice-decision.entity';
import { moneyRequestKey } from '../common/entities/money-request.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import type { RequestContext } from '../common/entities/base.entity';

const T = 'tenant-1';
const S = 'school-1';
const ctx: RequestContext = { tenantId: T, userId: 'acct-1', email: '', role: 'User', schoolRole: 'Accountant', jwtToken: 'jwt' };

function invoice(id: string, over: Record<string, unknown> = {}) {
  return {
    tenantId: T, entityKey: `INVOICE#${S}#${id}`, entityType: 'INVOICE', schoolId: S, studentId: 'stu-1',
    invoiceNumber: `INV-${id}`, status: 'issued', lineItems: [{ feeStructureId: 'fee-1' }], ...over,
  };
}

function setup(rows: Record<string, any>[] = [invoice('a'), invoice('b')]) {
  const table = new Map<string, any>(rows.map((r) => [r.entityKey, r]));
  const writes: any[][] = [];
  const dynamo = {
    getClient: jest.fn(async () => ({})),
    getTableName: () => 'finance',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => table.get(key) ?? null),
    batchGetItems: jest.fn(async (_c: unknown, keys: { entityKey: string }[]) => keys.map((k) => table.get(k.entityKey)).filter(Boolean)),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({
      items: [...table.values()].filter((r) => r.entityKey.startsWith(prefix)),
      hasMore: false,
    })),
    transactWrite: jest.fn(async (_c: unknown, items: any[]) => {
      const put = items[0].Put;
      const current = table.get(put.Item.entityKey);
      const ok = put.ConditionExpression === 'attribute_not_exists(entityKey)' ? !current : current?.version === put.ExpressionAttributeValues[':v'];
      if (!ok) throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }] });
      writes.push(items);
      table.set(put.Item.entityKey, put.Item);
    }),
  };
  const audit = {
    buildAuditEventTransactItem: jest.fn((eventType: string, payload: any) => ({ Put: { TableName: 'finance', Item: { eventType, ...payload } } })),
  };
  const moneyRequests = {
    create: jest.fn(async (..._a: any[]) => ({ id: 'req-1', status: 'pending' })),
    openVoidRequests: jest.fn(async (..._a: any[]): Promise<{ requestId: string; targetId: string }[]> => []),
  };
  return { service: new BilledTwiceDecisionsService(dynamo as any, audit as any, moneyRequests as any), table, writes, dynamo, audit, moneyRequests };
}

const keep = { studentId: 'stu-1', feeStructureId: 'fee-1', invoiceIds: ['b', 'a'], decision: 'keep_both' as const, reason: 'Hostel term, not a repeat' };
const askVoid = { ...keep, decision: 'void_requested' as const, reason: 'Charged twice for December', voidInvoiceId: 'b' };

describe('BilledTwiceDecisionsService (#2362)', () => {
  it('records keep_both as settled, with who decided and why, and its audit row in the same transaction', async () => {
    const { service, writes } = setup();
    const view = await service.decide(S, keep, ctx);
    expect(view).toMatchObject({
      pairKey: billedTwicePairKey('stu-1', 'fee-1', ['a', 'b']),
      invoiceIds: ['a', 'b'], decision: 'keep_both', state: 'settled', reason: keep.reason,
      voidInvoiceId: null, voidRequestId: null, decidedBy: 'acct-1', decidedByRole: 'Accountant', version: 1,
    });
    expect(billedTwiceDecisionViewSchema.parse(view)).toEqual(view);
    expect(writes).toHaveLength(1);
    expect(writes[0][1].Put.Item).toMatchObject({ eventType: 'finance.billed_twice.kept_both', schoolId: S, studentId: 'stu-1' });
    expect(writes[0][1].Put.Item.metadata).toMatchObject({ invoiceIds: ['a', 'b'], reason: keep.reason, previousDecision: null });
  });

  it('records a void request as waiting, naming the invoice, with no approval request yet', async () => {
    const { service, writes } = setup();
    const view = await service.decide(S, askVoid, ctx);
    expect(view).toMatchObject({ decision: 'void_requested', state: 'waiting', voidInvoiceId: 'b', voidRequestId: null });
    expect(writes[0][1].Put.Item).toMatchObject({ eventType: 'finance.billed_twice.void_requested', invoiceId: 'b' });
  });

  it('a new decision replaces the old one on the same pair and bumps the version', async () => {
    const { service, writes } = setup();
    await service.decide(S, askVoid, ctx);
    const view = await service.decide(S, { ...keep, invoiceIds: ['a', 'b'] }, ctx);
    expect(view).toMatchObject({ decision: 'keep_both', version: 2 });
    expect(writes[1][1].Put.Item.metadata.previousDecision).toBe('void_requested');
    expect((await service.list(S, ctx)).items).toHaveLength(1);
  });

  it('the same decision again writes nothing and returns the stored one', async () => {
    const { service, writes } = setup();
    const first = await service.decide(S, keep, ctx);
    expect(await service.decide(S, { ...keep, invoiceIds: ['a', 'b'] }, ctx)).toEqual(first);
    expect(writes).toHaveLength(1);
  });

  it('a racing writer gets 409', async () => {
    const { service, dynamo } = setup();
    dynamo.transactWrite.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] }));
    await expect(service.decide(S, keep, ctx)).rejects.toBeInstanceOf(ConflictException);
  });

  it.each([
    ['another student', invoice('b', { studentId: 'stu-2' })],
    ['a cancelled bill', invoice('b', { status: 'cancelled' })],
    ['a written-off bill', invoice('b', { status: 'written_off' })],
    ['a bill without that fee', invoice('b', { lineItems: [{ feeStructureId: 'fee-9' }] })],
  ])('refuses %s with 422 BILLED_TWICE_NOT_A_PAIR', async (_l, b) => {
    const { service, writes } = setup([invoice('a'), b]);
    const err = await service.decide(S, keep, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(UnprocessableEntityException);
    expect(err.getResponse().code).toBe('BILLED_TWICE_NOT_A_PAIR');
    expect(writes).toHaveLength(0);
  });

  it('an invoice not at this school is 404', async () => {
    const { service } = setup([invoice('a')]);
    await expect(service.decide(S, keep, ctx)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a decision goes stale when the invoice set changes: a third bill is a new pair', async () => {
    const { service } = setup([invoice('a'), invoice('b'), invoice('c')]);
    const two = await service.decide(S, keep, ctx);
    const three = await service.decide(S, { ...keep, invoiceIds: ['a', 'b', 'c'], reason: 'All three stand' }, ctx);
    expect(three.pairKey).not.toBe(two.pairKey);
    const all = await service.list(S, ctx);
    expect(all.items).toHaveLength(2);
    expect(billedTwiceDecisionListResponseSchema.parse(all)).toEqual(all);
  });

  it('lists the school\'s decisions, optionally for one student', async () => {
    const { service, table } = setup([invoice('a'), invoice('b'), invoice('x', { studentId: 'stu-2' }), invoice('y', { studentId: 'stu-2' })]);
    await service.decide(S, keep, ctx);
    await service.decide(S, { ...keep, studentId: 'stu-2', invoiceIds: ['x', 'y'] }, ctx);
    table.set('BILLED_TWICE#school-2#zzz', { entityKey: 'BILLED_TWICE#school-2#zzz', entityType: 'BILLED_TWICE_DECISION', schoolId: 'school-2' });
    expect((await service.list(S, ctx)).items).toHaveLength(2);
    expect((await service.list(S, ctx, 'stu-2')).items.map((i) => i.invoiceIds)).toEqual([['x', 'y']]);
  });
});

describe('a void decision leads to a void request while finMoneyApprovals is on (#2362)', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { [`finMoneyApprovals@tenant:${T}`]: 'on' } });
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved;
  });

  const open = (status: string, amount = 0) => [invoice('a'), invoice('b', { status, amountPaid: amount })];
  const request = (status: string) => ({
    tenantId: T, entityKey: moneyRequestKey(S, 'req-1'), entityType: 'MONEY_REQUEST', schoolId: S, requestId: 'req-1', kind: 'invoice_void', status,
  });

  it('asks the principal for the void and links the request', async () => {
    const { service, moneyRequests } = setup();
    const view = await service.decide(S, askVoid, ctx);
    expect(moneyRequests.create).toHaveBeenCalledWith(S, expect.objectContaining({ kind: 'invoice_void', invoiceId: 'b', reason: askVoid.reason }), ctx);
    expect(view).toMatchObject({ state: 'waiting', voidRequestId: 'req-1' });
  });

  it('keep_both asks for nothing', async () => {
    const { service, moneyRequests } = setup();
    await service.decide(S, keep, ctx);
    expect(moneyRequests.create).not.toHaveBeenCalled();
  });

  it('links the request already waiting for that bill instead of making another', async () => {
    const { service, moneyRequests } = setup();
    moneyRequests.create.mockRejectedValueOnce(new ConflictException({ code: FinanceErrors.MONEY_REQUEST_ALREADY_OPEN, params: { requestId: 'req-9' } }));
    await expect(service.decide(S, askVoid, ctx)).resolves.toMatchObject({ voidRequestId: 'req-9' });
  });

  it('records nothing when the request cannot be made', async () => {
    const { service, moneyRequests, writes } = setup();
    moneyRequests.create.mockRejectedValueOnce(new BadRequestException({ code: FinanceErrors.MONEY_REQUEST_TARGET_INVALID }));
    await expect(service.decide(S, askVoid, ctx)).rejects.toThrow(BadRequestException);
    expect(writes).toHaveLength(0);
  });

  it('a draft bill is cancelled directly, so no request is asked for', async () => {
    const { service, moneyRequests } = setup(open('draft'));
    await expect(service.decide(S, askVoid, ctx)).resolves.toMatchObject({ voidRequestId: null });
    expect(moneyRequests.create).not.toHaveBeenCalled();
  });

  it('a retry after the request was made reuses the same idempotency key', async () => {
    const { service, moneyRequests, dynamo } = setup();
    dynamo.transactWrite.mockRejectedValueOnce(new Error('function stopped'));
    await expect(service.decide(S, askVoid, ctx)).rejects.toThrow('function stopped');
    await service.decide(S, askVoid, ctx);
    const [first, second] = moneyRequests.create.mock.calls.map((c) => (c[1] as any).idempotencyKey);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(second).toBe(first);
  });

  it('the list shows an approved void as settled', async () => {
    const { service, table } = setup();
    await service.decide(S, askVoid, ctx);
    table.set(moneyRequestKey(S, 'req-1'), request('approved'));
    await expect(service.list(S, ctx)).resolves.toMatchObject({ items: [{ state: 'settled', voidRequestId: 'req-1' }] });
  });

  it.each(['declined', 'withdrawn'])('a %s request leaves the pair undecided again, and asking again makes a new one', async (status) => {
    const { service, table, moneyRequests } = setup();
    await service.decide(S, askVoid, ctx);
    table.set(moneyRequestKey(S, 'req-1'), request(status));
    await expect(service.list(S, ctx)).resolves.toMatchObject({ items: [] });
    moneyRequests.create.mockResolvedValueOnce({ id: 'req-2', status: 'pending' });
    await expect(service.decide(S, askVoid, ctx)).resolves.toMatchObject({ voidRequestId: 'req-2', version: 2 });
  });

  it.each([
    ['keep both', keep],
    ['void the other bill', { ...askVoid, voidInvoiceId: 'a' }],
  ])('while a void is waiting, "%s" is refused so the request cannot outlive the decision', async (_l, next) => {
    const { service, moneyRequests, writes } = setup();
    moneyRequests.openVoidRequests.mockResolvedValue([{ requestId: 'req-1', targetId: 'b' }]);
    await expect(service.decide(S, next, ctx)).rejects.toMatchObject({
      status: 409,
      response: { code: FinanceErrors.BILLED_TWICE_REQUEST_WAITING, params: { requestId: 'req-1' } },
    });
    expect(moneyRequests.create).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
  });

  it('a retry with an edited reason asks with its own key and links the request already waiting', async () => {
    const { service, moneyRequests, dynamo } = setup();
    dynamo.transactWrite.mockRejectedValueOnce(new Error('function stopped'));
    await expect(service.decide(S, askVoid, ctx)).rejects.toThrow('function stopped');
    moneyRequests.openVoidRequests.mockResolvedValue([{ requestId: 'req-1', targetId: 'b' }]);
    moneyRequests.create.mockRejectedValueOnce(new ConflictException({ code: FinanceErrors.MONEY_REQUEST_ALREADY_OPEN, params: { requestId: 'req-1' } }));
    await expect(service.decide(S, { ...askVoid, reason: 'Billed twice for December' }, ctx)).resolves.toMatchObject({ voidRequestId: 'req-1' });
    const [first, second] = moneyRequests.create.mock.calls.map((c) => (c[1] as any).idempotencyKey);
    expect(second).not.toBe(first);
  });

  it.each(['declined', 'withdrawn'])('a replayed %s request is not linked; a new one is made', async (status) => {
    const { service, moneyRequests } = setup();
    moneyRequests.create.mockResolvedValueOnce({ id: 'req-1', status }).mockResolvedValueOnce({ id: 'req-2', status: 'pending' });
    await expect(service.decide(S, askVoid, ctx)).resolves.toMatchObject({ voidRequestId: 'req-2' });
    const [first, second] = moneyRequests.create.mock.calls.map((c) => (c[1] as any).idempotencyKey);
    expect(second).not.toBe(first);
  });

  it('the same decision saved before the switch was on gets its request', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} });
    const { service } = setup();
    await service.decide(S, askVoid, ctx);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { [`finMoneyApprovals@tenant:${T}`]: 'on' } });
    await expect(service.decide(S, askVoid, ctx)).resolves.toMatchObject({ voidRequestId: 'req-1', version: 2 });
  });
});

describe('billedTwiceDecisionSchema', () => {
  it.each([
    ['one invoice', { ...keep, invoiceIds: ['a'] }],
    ['the same invoice twice', { ...keep, invoiceIds: ['a', 'a'] }],
    ['no reason', { ...keep, reason: '  ' }],
    ['a void with no invoice', { ...askVoid, voidInvoiceId: undefined }],
    ['a void of an invoice outside the pair', { ...askVoid, voidInvoiceId: 'z' }],
    ['keep_both naming a void', { ...keep, voidInvoiceId: 'a' }],
    ['an unknown field', { ...keep, voidRequestId: 'r-1' }],
  ])('refuses %s', (_l, body) => {
    expect(billedTwiceDecisionSchema.safeParse(body).success).toBe(false);
  });

  it('accepts both decisions', () => {
    expect(billedTwiceDecisionSchema.safeParse(keep).success).toBe(true);
    expect(billedTwiceDecisionSchema.safeParse(askVoid).success).toBe(true);
  });
});
