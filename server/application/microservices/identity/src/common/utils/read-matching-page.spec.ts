import { decodeKey, encodeKey, exactQueryPage, gsiItemKey, readMatchingPage } from './read-matching-page';

type Row = { id: number; hit: boolean };

/** An in-memory index of `rows`, read `pageSize` at a time; the key is the row id. */
function index(rows: Row[]) {
  const read = jest.fn(async (startKey: Record<string, unknown> | undefined, pageSize: number) => {
    const from = startKey ? rows.findIndex((r) => r.id === startKey.id) + 1 : 0;
    const items = rows.slice(from, from + pageSize);
    const more = from + pageSize < rows.length;
    return { items, lastEvaluatedKey: more ? { id: items[items.length - 1].id } : undefined };
  });
  return { read, keyOf: (r: Row) => ({ id: r.id }), match: (r: Row) => r.hit };
}

const rows = (n: number, hit: (i: number) => boolean): Row[] =>
  Array.from({ length: n }, (_, i) => ({ id: i, hit: hit(i) }));

async function drain(all: Row[], limit: number, pageSize: number, maxReads = 10) {
  const idx = index(all);
  const seen: number[] = [];
  let startKey: Record<string, unknown> | undefined;
  for (let calls = 0; calls < 1000; calls++) {
    const page = await readMatchingPage({ ...idx, limit, startKey, pageSize, maxReads });
    seen.push(...page.items.map((r) => r.id));
    if (page.hasMore) expect(page.lastEvaluatedKey).toBeDefined();
    if (!page.hasMore) return seen;
    startKey = page.lastEvaluatedKey;
  }
  throw new Error('did not terminate');
}

describe('readMatchingPage', () => {
  it('limit fills mid-read: the cursor is the last returned row and the rest of that read comes next', async () => {
    const all = rows(100, (i) => i < 30);
    const idx = index(all);

    const first = await readMatchingPage({ ...idx, limit: 20, pageSize: 50, maxReads: 10 });
    expect(first.items.map((r) => r.id)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(first.lastEvaluatedKey).toEqual({ id: 19 });
    expect(first.hasMore).toBe(true);

    const second = await readMatchingPage({ ...idx, limit: 20, pageSize: 50, maxReads: 10, startKey: first.lastEvaluatedKey });
    expect(second.items.map((r) => r.id)).toEqual(Array.from({ length: 10 }, (_, i) => 20 + i));
    expect(second.hasMore).toBe(false);
    expect(second.lastEvaluatedKey).toBeUndefined();
  });

  it('limit fills mid-read on the final read of the index: hasMore with a cursor, then the remainder', async () => {
    const all = rows(80, (i) => i >= 50);
    const idx = index(all);

    const first = await readMatchingPage({ ...idx, limit: 20, pageSize: 50, maxReads: 10 });
    expect(first.items).toHaveLength(20);
    expect(first.hasMore).toBe(true);
    expect(first.lastEvaluatedKey).toEqual({ id: 69 });

    const second = await readMatchingPage({ ...idx, limit: 20, pageSize: 50, maxReads: 10, startKey: first.lastEvaluatedKey });
    expect(second.items.map((r) => r.id)).toEqual(Array.from({ length: 10 }, (_, i) => 70 + i));
    expect(second.hasMore).toBe(false);
  });

  it('limit fills on the very last row of the index: no further page', async () => {
    const page = await readMatchingPage({ ...index(rows(40, (i) => i >= 20)), limit: 20, pageSize: 50, maxReads: 10 });
    expect(page.items).toHaveLength(20);
    expect(page.hasMore).toBe(false);
    expect(page.lastEvaluatedKey).toBeUndefined();
  });

  it('limit fills on the last row of a read that has more: resumes at the next read', async () => {
    const all = rows(100, (i) => i < 50 || i === 99);
    expect(await drain(all, 25, 50)).toEqual([...Array.from({ length: 50 }, (_, i) => i), 99]);
  });

  it('read budget runs out: returns what it found with the last read key', async () => {
    const all = rows(1000, (i) => i === 900);
    const idx = index(all);
    const page = await readMatchingPage({ ...idx, limit: 20, pageSize: 100, maxReads: 3 });
    expect(idx.read).toHaveBeenCalledTimes(3);
    expect(page.items).toEqual([]);
    expect(page.hasMore).toBe(true);
    expect(page.lastEvaluatedKey).toEqual({ id: 299 });
  });

  it.each([
    ['sparse', (i: number) => i % 7 === 0],
    ['dense', (i: number) => i % 3 !== 0],
    ['clustered at the end', (i: number) => i > 450],
    ['none', () => false],
  ])('paged to the end returns every %s match exactly once', async (_name, hit) => {
    const all = rows(503, hit);
    const truth = all.filter((r) => r.hit).map((r) => r.id);
    expect(await drain(all, 20, 64, 2)).toEqual(truth);
  });
});

describe('cursor helpers', () => {
  it('round-trips a key and ignores a malformed cursor', () => {
    expect(decodeKey(encodeKey({ a: 'x' }))).toEqual({ a: 'x' });
    expect(encodeKey(undefined)).toBeUndefined();
    expect(decodeKey('%%%not-base64-json')).toBeUndefined();
  });

  it('gsiItemKey picks the table key and the index key', () => {
    const item = { tenantId: 't', entityKey: 'e', gsi1pk: 'p', gsi1sk: 's', gsi2pk: 'q', name: 'n' };
    expect(gsiItemKey('GSI1', item)).toEqual({ tenantId: 't', entityKey: 'e', gsi1pk: 'p', gsi1sk: 's' });
  });
});

describe('exactQueryPage', () => {
  const row = (id: string) => ({ tenantId: 't', entityKey: `STAFF#${id}`, other: 'x' });

  it('after a trimmed read, resumes after the last row returned, not after the dropped one', () => {
    const page = exactQueryPage({ items: [row('a'), row('b')], hasMore: true, lastEvaluatedKey: encodeKey({ tenantId: 't', entityKey: 'STAFF#c' }) });
    expect(page.hasMore).toBe(true);
    expect(decodeKey(page.lastEvaluatedKey)).toEqual({ tenantId: 't', entityKey: 'STAFF#b' });
  });

  it('a filtered read that did not trim but has a LastEvaluatedKey still has more', () => {
    const page = exactQueryPage({ items: [row('a')], hasMore: false, lastEvaluatedKey: encodeKey({ tenantId: 't', entityKey: 'STAFF#z' }) });
    expect(page.hasMore).toBe(true);
    expect(decodeKey(page.lastEvaluatedKey)).toEqual({ tenantId: 't', entityKey: 'STAFF#z' });
  });

  it('the end of the partition', () => {
    expect(exactQueryPage({ items: [row('a')], hasMore: false })).toEqual({ items: [row('a')], lastEvaluatedKey: undefined, hasMore: false });
  });
});
