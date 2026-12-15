import { BadRequestException } from '@nestjs/common';
import {
  clampLimit, decodeKey, decodeOffset, encodeKey, gsiItemKey, gsiKeyNames, invalidStartKeyError,
  matchesSearch, normalizeSearch, queryMatches, searchTerm,
} from './query-matches';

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
    const page = await queryMatches({ ...idx, limit, startKey, pageSize, maxReads, maxReadsUntilMatch: maxReads });
    seen.push(...page.items.map((r) => r.id));
    if (page.hasMore) expect(page.lastEvaluatedKey).toBeDefined();
    if (!page.hasMore) return seen;
    startKey = page.lastEvaluatedKey;
  }
  throw new Error('did not terminate');
}

describe('queryMatches', () => {
  it('limit fills mid-read: the cursor is the last returned row and the rest of that read comes next', async () => {
    const all = rows(100, (i) => i < 30);
    const idx = index(all);

    const first = await queryMatches({ ...idx, limit: 20, pageSize: 50, maxReads: 10 });
    expect(first.items.map((r) => r.id)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(first.lastEvaluatedKey).toEqual({ id: 19 });
    expect(first.hasMore).toBe(true);

    const second = await queryMatches({ ...idx, limit: 20, pageSize: 50, maxReads: 10, startKey: first.lastEvaluatedKey });
    expect(second.items.map((r) => r.id)).toEqual(Array.from({ length: 10 }, (_, i) => 20 + i));
    expect(second.hasMore).toBe(false);
    expect(second.lastEvaluatedKey).toBeUndefined();
    expect(first.partial || second.partial).toBe(false);
  });

  it('limit reached exactly at a read end that has a LastEvaluatedKey: the item cursor equals the next read start', async () => {
    const all = rows(100, (i) => i < 50);
    const idx = index(all);
    const first = await queryMatches({ ...idx, limit: 50, pageSize: 50 });
    expect(first.items).toHaveLength(50);
    expect(first.hasMore).toBe(true);
    expect(first.lastEvaluatedKey).toEqual({ id: 49 });
    expect(idx.read).toHaveBeenCalledTimes(1);
    const second = await queryMatches({ ...idx, limit: 50, pageSize: 50, startKey: first.lastEvaluatedKey });
    expect(second.items).toEqual([]);
    expect(second.hasMore).toBe(false);
    expect(second.partial).toBe(false);
  });

  it('without a predicate every row read matches', async () => {
    const page = await queryMatches({ ...index(rows(30, () => false)), match: undefined, limit: 10, pageSize: 25 });
    expect(page.items.map((r) => r.id)).toEqual(Array.from({ length: 10 }, (_, i) => i));
    expect(page.lastEvaluatedKey).toEqual({ id: 9 });
  });

  it('limit fills mid-read on the final read of the index: hasMore with a cursor, then the remainder', async () => {
    const all = rows(80, (i) => i >= 50);
    const idx = index(all);

    const first = await queryMatches({ ...idx, limit: 20, pageSize: 50, maxReads: 10 });
    expect(first.items).toHaveLength(20);
    expect(first.hasMore).toBe(true);
    expect(first.lastEvaluatedKey).toEqual({ id: 69 });

    const second = await queryMatches({ ...idx, limit: 20, pageSize: 50, maxReads: 10, startKey: first.lastEvaluatedKey });
    expect(second.items.map((r) => r.id)).toEqual(Array.from({ length: 10 }, (_, i) => 70 + i));
    expect(second.hasMore).toBe(false);
  });

  it('limit fills on the very last row of the index: no further page', async () => {
    const page = await queryMatches({ ...index(rows(40, (i) => i >= 20)), limit: 20, pageSize: 50, maxReads: 10 });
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
    const page = await queryMatches({ ...idx, limit: 20, pageSize: 100, maxReads: 3, maxReadsUntilMatch: 3 });
    expect(idx.read).toHaveBeenCalledTimes(3);
    expect(page.items).toEqual([]);
    expect(page.hasMore).toBe(true);
    expect(page.partial).toBe(true);
    expect(page.lastEvaluatedKey).toEqual({ id: 299 });
  });

  it('before the first match, reads on to maxReadsUntilMatch; after one, stops at maxReads', async () => {
    const late = index(rows(3000, (i) => i >= 2500));
    const first = await queryMatches({ ...late, limit: 20, pageSize: 100, maxReads: 3, maxReadsUntilMatch: 30 });
    expect(first.items.map((r) => r.id)).toEqual(Array.from({ length: 20 }, (_, i) => 2500 + i));
    expect(late.read).toHaveBeenCalledTimes(26);

    const sparse = index(rows(3000, (i) => i === 50));
    const page = await queryMatches({ ...sparse, limit: 20, pageSize: 100, maxReads: 3, maxReadsUntilMatch: 30 });
    expect(sparse.read).toHaveBeenCalledTimes(3);
    expect(page.items.map((r) => r.id)).toEqual([50]);
    expect(page.lastEvaluatedKey).toEqual({ id: 299 });
  });

  it('clamps a zero or negative limit to one row', async () => {
    for (const limit of [0, -5, Number.NaN]) {
      const page = await queryMatches({ ...index(rows(10, () => true)), limit, pageSize: 5, maxReads: 3 });
      expect(page.items).toHaveLength(1);
      expect(page.lastEvaluatedKey).toEqual({ id: 0 });
    }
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

describe('queryMatches property: hasMore implies a cursor, and the pages union to the ground truth', () => {
  let seed = 42;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);

  it.each(Array.from({ length: 40 }, (_, i) => i))('random case %i', async () => {
    const n = Math.floor(rand() * 700);
    const density = rand();
    const all = rows(n, () => rand() < density);
    const limit = 1 + Math.floor(rand() * 60);
    const pageSize = 1 + Math.floor(rand() * 120);
    const maxReads = 1 + Math.floor(rand() * 4);
    const truth = all.filter((r) => r.hit).map((r) => r.id);
    const idx = index(all);
    const seen: number[] = [];
    let startKey: Record<string, unknown> | undefined;
    for (let calls = 0; ; calls++) {
      if (calls > 5000) throw new Error('did not terminate');
      const page = await queryMatches({ ...idx, limit, startKey, pageSize, maxReads, maxReadsUntilMatch: maxReads + 1 });
      expect(page.items.length).toBeLessThanOrEqual(limit);
      if (page.hasMore) expect(page.lastEvaluatedKey).toBeDefined();
      if (page.partial) expect(page.hasMore).toBe(true);
      if (!page.partial && page.hasMore) expect(page.items).toHaveLength(limit);
      seen.push(...page.items.map((r) => r.id));
      if (!page.hasMore) break;
      startKey = page.lastEvaluatedKey;
    }
    expect(seen).toEqual(truth);
  });
});

describe('cursor helpers', () => {
  it('round-trips a key', () => {
    expect(decodeKey(encodeKey({ a: 'x' }))).toEqual({ a: 'x' });
    expect(encodeKey(undefined)).toBeUndefined();
    expect(decodeKey(undefined)).toBeUndefined();
  });

  it.each([
    ['not base64 JSON', '%%%not-base64-json'],
    ['a JSON array', Buffer.from('[1,2]').toString('base64')],
    ['a JSON string', Buffer.from('"x"').toString('base64')],
    ['an empty object', Buffer.from('{}').toString('base64')],
    ['a nested value', Buffer.from('{"a":{"b":1}}').toString('base64')],
  ])('a cursor that is %s is a 400', (_c, cursor) => {
    expect(() => decodeKey(cursor)).toThrow(BadRequestException);
  });

  it('a cursor for another tenant or partition is a 400', () => {
    const cursor = encodeKey({ tenantId: 'other', gsi1pk: 'p' });
    expect(() => decodeKey(cursor, { expected: { tenantId: 't', gsi1pk: 'p' } })).toThrow(BadRequestException);
    expect(decodeKey(encodeKey({ tenantId: 't', gsi1pk: 'p' }), { expected: { tenantId: 't', gsi1pk: 'p' } })).toEqual({ tenantId: 't', gsi1pk: 'p' });
  });

  it('offsets are clamped to non-negative integers', () => {
    expect(decodeOffset(undefined, 'o')).toBe(0);
    expect(decodeOffset(encodeKey({ o: 3 }), 'o')).toBe(3);
    expect(decodeOffset(encodeKey({ o: 2.7 }), 'o')).toBe(2);
    expect(decodeOffset(encodeKey({ o: -4 }), 'o')).toBe(0);
    expect(decodeOffset(encodeKey({ o: 'x' }), 'o')).toBe(0);
    expect(clampLimit(0)).toBe(1);
  });

  it('gsiItemKey picks the table key and the index key', () => {
    const item = { tenantId: 't', entityKey: 'e', gsi1pk: 'p', gsi1sk: 's', gsi2pk: 'q', name: 'n' };
    expect(gsiItemKey('GSI1', item)).toEqual({ tenantId: 't', entityKey: 'e', gsi1pk: 'p', gsi1sk: 's' });
  });
});

describe('cursor key shape', () => {
  const keys = gsiKeyNames('GSI1');

  it('a cursor with exactly the index key attributes decodes', () => {
    const key = { tenantId: 't', entityKey: 'e', gsi1pk: 'p', gsi1sk: 's' };
    expect(decodeKey(encodeKey(key), { keys, expected: { tenantId: 't' } })).toEqual(key);
  });

  it.each([
    ['an extra attribute', { tenantId: 't', entityKey: 'e', gsi1pk: 'p', gsi1sk: 's', other: 'x' }],
    ['a missing attribute', { tenantId: 't', entityKey: 'e', gsi1pk: 'p' }],
    ['another index', { tenantId: 't', entityKey: 'e', gsi2pk: 'p', gsi2sk: 's' }],
  ])('a cursor with %s is a 400', (_c, key) => {
    expect(() => decodeKey(encodeKey(key), { keys })).toThrow(BadRequestException);
  });

  it('a ValidationException on a read with a start key is a 400; anything else passes through', () => {
    const validation = Object.assign(new Error('The provided starting key is invalid'), { name: 'ValidationException' });
    expect(invalidStartKeyError(validation, { a: 1 })).toBeInstanceOf(BadRequestException);
    expect(invalidStartKeyError(validation, undefined)).toBeUndefined();
    expect(invalidStartKeyError(new Error('boom'), { a: 1 })).toBeUndefined();
  });
});

describe('search terms', () => {
  it('ignores terms under two characters and normalizes case and diacritics', () => {
    expect(searchTerm(' a ')).toBeUndefined();
    expect(searchTerm(undefined)).toBeUndefined();
    expect(searchTerm('   ')).toBeUndefined();
    expect(searchTerm('😀')).toBe('😀');
    expect(matchesSearch(searchTerm('😀')!, 'Sita Thapa')).toBe(false);
    expect(searchTerm('r')).toBeUndefined();
    expect(searchTerm('  ThApA ')).toBe('thapa');
    expect(matchesSearch('sita', 'Sītā Rai')).toBe(true);
    expect(matchesSearch(searchTerm('SĪTA')!, 'sita')).toBe(true);
    expect(matchesSearch('ram', undefined, null, 'Shyam')).toBe(false);
  });
});

describe('search terms in Devanagari', () => {
  it('keeps vowel signs, so a name matches itself and not a different name', () => {
    expect(normalizeSearch('सीता')).toBe('सीता');
    expect(matchesSearch(searchTerm('सीता')!, 'सीता राई')).toBe(true);
    expect(matchesSearch(searchTerm('सीता')!, 'सत्य')).toBe(false);
    expect(searchTerm('रा')).toBe('रा');
    expect(searchTerm('र')).toBeUndefined();
    expect(matchesSearch(searchTerm('राई')!, 'सीता राई')).toBe(true);
  });

  it('still folds Latin diacritics', () => {
    expect(normalizeSearch('Sītā Ṛai')).toBe('sita rai');
  });
});
