/**
 * CORE-5.B00 (DATA-02): the academics outbox — the transactional put, the
 * dispatch on the jobs queue, delivery on the function's own role, and the
 * sweep of due items from GSI15.
 */
import { Logger } from '@nestjs/common';
import { newOutboxItem, OUTBOX_PENDING_PK, type OutboxItem } from '@app/common-utils';
import { AcademicsOutbox, isOutboxDispatchMessage } from './academics-outbox';

const T0 = new Date('2026-11-17T00:00:00.000Z');

function ddb(rows: OutboxItem[] = []) {
  const byKey = new Map(rows.map((r) => [`${r.tenantId}|${r.entityKey}`, { ...r } as Record<string, unknown>]));
  // The global jest setup mocks lib-dynamodb commands as { params }.
  const systemSend = jest.fn(async (cmd: { params: Record<string, any> }) => ({
    Items: [...byKey.values()].filter((r) => r.gsi15pk === cmd.params.ExpressionAttributeValues[':pk'] && String(r.gsi15sk) <= cmd.params.ExpressionAttributeValues[':now']),
  }));
  const system = { send: systemSend };
  return {
    byKey,
    systemSend,
    getTableName: () => 'edforge-academics-basic',
    getSystemClient: () => system,
    getItem: jest.fn(async (client: unknown, t: string, k: string) => {
      expect(client).toBe(system);
      return (byKey.get(`${t}|${k}`) as unknown as OutboxItem | undefined) ?? null;
    }),
    updateItem: jest.fn(async (client: unknown, t: string, k: string, expr: string, values: Record<string, unknown>) => {
      expect(client).toBe(system);
      const r = byKey.get(`${t}|${k}`)!;
      if (values[':s']) r.status = values[':s'];
      if (values[':a'] !== undefined) r.attempts = values[':a'];
      if (values[':n']) { r.nextAttemptAt = values[':n']; r.gsi15sk = values[':n']; }
      if (expr.includes('REMOVE gsi15pk, gsi15sk')) { delete r.gsi15pk; delete r.gsi15sk; }
      return r;
    }),
  };
}

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
  jest.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
});
afterEach(() => jest.restoreAllMocks());

describe('AcademicsOutbox (CORE-5.B00)', () => {
  it('the put joins the caller\'s transaction and never overwrites an item', () => {
    const item = newOutboxItem('t1', 'K', {}, T0, 'o1');
    expect(new AcademicsOutbox(ddb() as never, {}).transactPut(item)).toEqual({
      Put: { TableName: 'edforge-academics-basic', Item: item, ConditionExpression: 'attribute_not_exists(entityKey)' },
    });
  });

  it('dispatch names the item on the jobs queue; with no queue it sends nothing; a refused send is not thrown', async () => {
    const sqs = { send: jest.fn().mockResolvedValue({}) };
    const item = newOutboxItem('t1', 'K', {}, T0, 'o1');
    await new AcademicsOutbox(ddb() as never, { ACADEMICS_JOBS_QUEUE_URL: 'https://sqs.example/q' }, sqs as never).dispatch(item);
    const msg = JSON.parse(sqs.send.mock.calls[0][0].input.MessageBody);
    expect(msg).toEqual({ version: 1, jobType: 'outbox', tenantId: 't1', outboxKey: 'OUTBOX#o1' });
    expect(isOutboxDispatchMessage(msg)).toBe(true);

    await new AcademicsOutbox(ddb() as never, {}, sqs as never).dispatch(item);
    expect(sqs.send).toHaveBeenCalledTimes(1);

    sqs.send.mockRejectedValueOnce(new Error('AccessDenied'));
    await expect(new AcademicsOutbox(ddb() as never, { ACADEMICS_JOBS_QUEUE_URL: 'q' }, sqs as never).dispatch(item)).resolves.toBeUndefined();
  });

  it('delivery runs the handler on the system client and takes the item out of the pending index', async () => {
    const item = newOutboxItem('t1', 'K', { a: 1 }, T0, 'o1');
    const store = ddb([item]);
    const handler = jest.fn().mockResolvedValue(undefined);
    await expect(new AcademicsOutbox(store as never, {}).deliver({ version: 1, jobType: 'outbox', tenantId: 't1', outboxKey: 'OUTBOX#o1' }, { K: handler })).resolves.toBe('delivered');
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ payload: { a: 1 } }));
    expect(store.byKey.get('t1|OUTBOX#o1')).toMatchObject({ status: 'delivered' });
    expect(store.byKey.get('t1|OUTBOX#o1')!.gsi15pk).toBeUndefined();
  });

  it('the sweep reads due items from GSI15 across tenants and delivers each', async () => {
    const due = [newOutboxItem('t1', 'K', {}, T0, 'o1'), newOutboxItem('t2', 'K', {}, T0, 'o2')];
    const later = { ...newOutboxItem('t1', 'K', {}, T0, 'o3'), nextAttemptAt: '2026-11-18T00:00:00.000Z', gsi15sk: '2026-11-18T00:00:00.000Z' };
    const store = ddb([...due, later]);
    const handler = jest.fn().mockResolvedValue(undefined);
    const counts = await new AcademicsOutbox(store as never, {}).sweep({ K: handler }, new Date('2026-11-17T00:10:00.000Z'));
    expect(counts.delivered).toBe(2);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(store.systemSend.mock.calls[0][0].params).toMatchObject({
      IndexName: 'GSI15', KeyConditionExpression: 'gsi15pk = :pk AND gsi15sk <= :now', ExpressionAttributeValues: { ':pk': OUTBOX_PENDING_PK },
    });
    expect(store.byKey.get('t1|OUTBOX#o3')).toMatchObject({ status: 'pending' });
  });

  it('only a well-formed outbox message is accepted', () => {
    const good = { version: 1, jobType: 'outbox', tenantId: 't1', outboxKey: 'OUTBOX#o1' };
    expect(isOutboxDispatchMessage(good)).toBe(true);
    expect(isOutboxDispatchMessage({ ...good, outboxKey: 'STUDENT#s1' })).toBe(false);
    expect(isOutboxDispatchMessage({ ...good, tenantId: '' })).toBe(false);
  });
});
