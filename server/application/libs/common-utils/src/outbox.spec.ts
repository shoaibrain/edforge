/**
 * CORE-5.B00 (DATA-02): outbox delivery — delivered once, retried with
 * backoff on failure, dead-lettered after the last attempt, and a replay of a
 * delivered item is a no-op.
 */
import { deliverOutboxItem, newOutboxItem, OUTBOX_MAX_ATTEMPTS, OUTBOX_PENDING_PK, outboxBackoffMs, type OutboxItem, type OutboxStore } from './outbox';

function memoryStore(items: OutboxItem[]) {
  const rows = new Map(items.map((i) => [`${i.tenantId}|${i.entityKey}`, { ...i }]));
  const store: OutboxStore = {
    get: async (t, k) => {
      const r = rows.get(`${t}|${k}`);
      return r ? { ...r } : null;
    },
    markDelivered: async (item, at) => {
      const r = rows.get(`${item.tenantId}|${item.entityKey}`)!;
      Object.assign(r, { status: 'delivered', deliveredAt: at });
      delete r.gsi15pk;
      delete r.gsi15sk;
    },
    markRetry: async (item, attempts, nextAttemptAt, error) => {
      Object.assign(rows.get(`${item.tenantId}|${item.entityKey}`)!, { attempts, nextAttemptAt, gsi15sk: nextAttemptAt, lastError: error });
    },
    markDead: async (item, attempts, at, error) => {
      const r = rows.get(`${item.tenantId}|${item.entityKey}`)!;
      Object.assign(r, { status: 'dead', attempts, deadAt: at, lastError: error });
      delete r.gsi15pk;
      delete r.gsi15sk;
    },
  };
  return { store, row: (i: OutboxItem) => rows.get(`${i.tenantId}|${i.entityKey}`)! };
}

const T0 = new Date('2026-11-17T00:00:00.000Z');
let lines: string[];
let write: jest.SpyInstance;
beforeEach(() => {
  lines = [];
  write = jest.spyOn(process.stdout, 'write').mockImplementation(((l: string) => { lines.push(String(l)); return true; }) as never);
});
afterEach(() => write.mockRestore());

describe('outbox (CORE-5.B00)', () => {
  it('a new item is pending, due now and in the sparse pending index', () => {
    const item = newOutboxItem('t1', 'PROVISION_GUARDIAN_PORTAL', { studentId: 's1' }, T0, 'o1');
    expect(item).toMatchObject({
      tenantId: 't1', entityKey: 'OUTBOX#o1', entityType: 'OUTBOX', status: 'pending', attempts: 0,
      createdAt: T0.toISOString(), nextAttemptAt: T0.toISOString(), gsi15pk: OUTBOX_PENDING_PK, gsi15sk: T0.toISOString(),
    });
  });

  it('delivers once, records its age, and a replay is a no-op', async () => {
    const item = newOutboxItem('t1', 'K', {}, T0, 'o1');
    const { store, row } = memoryStore([item]);
    const handler = jest.fn().mockResolvedValue(undefined);
    const at = () => new Date(T0.getTime() + 90_000);
    await expect(deliverOutboxItem(store, { K: handler }, 't1', 'OUTBOX#o1', 'academics', at)).resolves.toBe('delivered');
    await expect(deliverOutboxItem(store, { K: handler }, 't1', 'OUTBOX#o1', 'academics', at)).resolves.toBe('already-done');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(row(item)).toMatchObject({ status: 'delivered' });
    expect(row(item).gsi15pk).toBeUndefined();
    expect(lines.map((l) => JSON.parse(l))).toContainEqual(expect.objectContaining({ OutboxAgeSeconds: 90, Kind: 'K', Service: 'academics' }));
  });

  it('a failure schedules the next attempt with backoff and keeps the item pending in the index', async () => {
    const item = newOutboxItem('t1', 'K', {}, T0, 'o1');
    const { store, row } = memoryStore([item]);
    const handler = jest.fn().mockRejectedValue(new Error('identity 503'));
    await expect(deliverOutboxItem(store, { K: handler }, 't1', 'OUTBOX#o1', 'academics', () => T0)).resolves.toBe('retry');
    expect(row(item)).toMatchObject({ status: 'pending', attempts: 1, lastError: 'identity 503', gsi15pk: OUTBOX_PENDING_PK });
    expect(row(item).nextAttemptAt).toBe(new Date(T0.getTime() + outboxBackoffMs(1)).toISOString());
    expect(row(item).gsi15sk).toBe(row(item).nextAttemptAt);
  });

  it('after the last attempt the item is a dead record, out of the index, and counted', async () => {
    const item = { ...newOutboxItem('t1', 'K', {}, T0, 'o1'), attempts: OUTBOX_MAX_ATTEMPTS - 1 };
    const { store, row } = memoryStore([item]);
    await expect(deliverOutboxItem(store, { K: jest.fn().mockRejectedValue(new Error('gone')) }, 't1', 'OUTBOX#o1', 'academics', () => T0)).resolves.toBe('dead');
    expect(row(item)).toMatchObject({ status: 'dead', attempts: OUTBOX_MAX_ATTEMPTS, lastError: 'gone' });
    expect(row(item).gsi15pk).toBeUndefined();
    const dead = lines.map((l) => JSON.parse(l)).filter((l) => l.OutboxDeadLettered);
    expect(dead).toEqual([expect.objectContaining({ OutboxDeadLettered: 1, Service: 'academics', Kind: 'K' })]);
    expect(dead[0]._aws.CloudWatchMetrics[0].Dimensions).toEqual([['Service']]);
  });

  it('a cancelled item is never run (#1555)', async () => {
    const item = { ...newOutboxItem('t1', 'K', {}, T0, 'o1'), status: 'cancelled' as const, cancelledAt: T0.toISOString(), gsi15pk: undefined, gsi15sk: undefined };
    const { store, row } = memoryStore([item]);
    const handler = jest.fn().mockResolvedValue(undefined);
    await expect(deliverOutboxItem(store, { K: handler }, 't1', 'OUTBOX#o1', 'identity', () => T0)).resolves.toBe('already-done');
    expect(handler).not.toHaveBeenCalled();
    expect(row(item)).toMatchObject({ status: 'cancelled', attempts: 0 });
  });

  it('an item with no handler is retried, not dropped; a missing item is unknown', async () => {
    const item = newOutboxItem('t1', 'NEW_KIND', {}, T0, 'o1');
    const { store } = memoryStore([item]);
    await expect(deliverOutboxItem(store, {}, 't1', 'OUTBOX#o1', 'academics', () => T0)).resolves.toBe('retry');
    await expect(deliverOutboxItem(store, {}, 't1', 'OUTBOX#nope', 'academics', () => T0)).resolves.toBe('unknown');
  });

  it('backoff doubles from 30 s and is capped at an hour', () => {
    expect([1, 2, 3, 4].map(outboxBackoffMs)).toEqual([30_000, 60_000, 120_000, 240_000]);
    expect(outboxBackoffMs(20)).toBe(3_600_000);
  });
});
