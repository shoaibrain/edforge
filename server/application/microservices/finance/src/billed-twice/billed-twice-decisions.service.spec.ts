import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { BilledTwiceDecisionsService } from './billed-twice-decisions.service';
import { billedTwiceDecisionListResponseSchema, billedTwiceDecisionSchema, billedTwiceDecisionViewSchema } from '@aibrains/shared-types';
import { billedTwicePairKey } from '../common/entities/billed-twice-decision.entity';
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
  return { service: new BilledTwiceDecisionsService(dynamo as any, audit as any), table, writes, dynamo, audit };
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
