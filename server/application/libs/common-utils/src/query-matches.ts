import { BadRequestException } from '@nestjs/common';

/**
 * The list-read budget every searched or filtered list shares. Once a row
 * has matched, a request examines at most QUERY_PAGE_SIZE * QUERY_MAX_READS
 * rows (2,000). Until the first match it reads on to
 * QUERY_MAX_READS_UNTIL_MATCH reads (5,000 rows), because an empty page with
 * hasMore is one a table UI can only offer as "Continue searching".
 */
export const QUERY_PAGE_SIZE = 200;
export const QUERY_MAX_READS = 10;
export const QUERY_MAX_READS_UNTIL_MATCH = 25;

export type DynamoKey = Record<string, unknown>;

export interface QueryMatchesOptions<T> {
  /** One Query page from `startKey`, at most `pageSize` rows examined. */
  read: (startKey: DynamoKey | undefined, pageSize: number) => Promise<{ items: T[]; lastEvaluatedKey?: DynamoKey }>;
  /** The table key plus the queried index's key attributes of `item`, usable as an ExclusiveStartKey. */
  keyOf: (item: T) => DynamoKey;
  /** In-memory predicate; every row read matches when absent. */
  match?: (item: T) => boolean;
  limit: number;
  startKey?: DynamoKey;
  pageSize?: number;
  /** Read budget once at least one row has matched. */
  maxReads?: number;
  /** Read budget while nothing has matched yet; never below `maxReads`. */
  maxReadsUntilMatch?: number;
}

export interface MatchesPage<T> {
  items: T[];
  lastEvaluatedKey?: DynamoKey;
  hasMore: boolean;
  /** The read budget ran out before `limit` matches: the page is short, not the end. */
  partial: boolean;
}

/**
 * Up to `limit` matching items from consecutive index reads.
 *
 * 1. When it trims part-way through a read, the cursor is the key of the last
 *    item returned, never the read's LastEvaluatedKey, which would skip the
 *    unreturned rows after it.
 * 2. When the index ends, hasMore is false.
 * 3. When the budget runs out first, the matches so far come back with the
 *    last read's LastEvaluatedKey, hasMore and partial.
 * 4. hasMore is never true without a cursor.
 */
export async function queryMatches<T>(opts: QueryMatchesOptions<T>): Promise<MatchesPage<T>> {
  const limit = clampLimit(opts.limit);
  const pageSize = opts.pageSize ?? QUERY_PAGE_SIZE;
  const maxReads = opts.maxReads ?? QUERY_MAX_READS;
  const untilMatch = Math.max(maxReads, opts.maxReadsUntilMatch ?? QUERY_MAX_READS_UNTIL_MATCH);
  const match = opts.match ?? (() => true);
  const items: T[] = [];
  let startKey = opts.startKey;
  for (let reads = 0; reads < (items.length ? maxReads : untilMatch); reads++) {
    const page = await opts.read(startKey, pageSize);
    for (let i = 0; i < page.items.length; i++) {
      const item = page.items[i];
      if (!match(item)) continue;
      items.push(item);
      if (items.length >= limit) {
        const endOfIndex = i === page.items.length - 1 && !page.lastEvaluatedKey;
        return endOfIndex
          ? { items, hasMore: false, partial: false }
          : { items, lastEvaluatedKey: opts.keyOf(item), hasMore: true, partial: false };
      }
    }
    if (!page.lastEvaluatedKey) return { items, hasMore: false, partial: false };
    startKey = page.lastEvaluatedKey;
  }
  return { items, lastEvaluatedKey: startKey, hasMore: true, partial: true };
}

export function clampLimit(limit: number): number {
  return Math.max(1, Math.floor(Number(limit)) || 1);
}

export function encodeKey(key: DynamoKey | undefined): string | undefined {
  return key ? Buffer.from(JSON.stringify(key)).toString('base64') : undefined;
}

export interface DecodeKeyOptions {
  /** Attributes the cursor must carry with exactly these values (tenant, partition). */
  expected?: DynamoKey;
  /**
   * The exact attribute names of the key schema the cursor resumes. An extra
   * or a missing attribute is a 400: DynamoDB rejects such an
   * ExclusiveStartKey with a ValidationException, which would surface as a 500.
   */
  keys?: readonly string[];
}

/**
 * Decode a client cursor. A cursor that is not base64 JSON of a flat object
 * of string or number attributes, that names other attributes than `keys`,
 * or whose `expected` attributes differ (another tenant, school or index), is
 * a 400.
 */
export function decodeKey(cursor: string | undefined, opts: DecodeKeyOptions = {}): DynamoKey | undefined {
  if (!cursor) return undefined;
  let key: unknown;
  try {
    key = JSON.parse(Buffer.from(cursor, 'base64').toString());
  } catch {
    throw invalidCursor();
  }
  const expected = opts.expected ?? {};
  const valid =
    !!key && typeof key === 'object' && !Array.isArray(key) &&
    Object.keys(key).length > 0 &&
    Object.values(key).every((v) => typeof v === 'string' || typeof v === 'number') &&
    Object.entries(expected).every(([k, v]) => (key as DynamoKey)[k] === v) &&
    (!opts.keys || sameKeys(Object.keys(key), opts.keys));
  if (!valid) throw invalidCursor();
  return key as DynamoKey;
}

/** A non-negative integer offset from an offset cursor (`{ [field]: n }`). */
export function decodeOffset(cursor: string | undefined, field: string): number {
  if (!cursor) return 0;
  const raw = decodeKey(cursor)?.[field];
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Key attribute names of a single-table base read (`tenantId` + `entityKey`). */
export const TABLE_KEY_NAMES = ['tenantId', 'entityKey'] as const;

/** Key attribute names of a read of `indexName` (`GSI1` → gsi1pk/gsi1sk plus the table key). */
export function gsiKeyNames(indexName: string): string[] {
  const slot = indexName.replace(/^GSI/i, '');
  return [...TABLE_KEY_NAMES, `gsi${slot}pk`, `gsi${slot}sk`];
}

export function tableItemKey(item: unknown): DynamoKey {
  const row = item as Record<string, unknown>;
  return { tenantId: row.tenantId, entityKey: row.entityKey };
}

export function gsiItemKey(indexName: string, item: unknown): DynamoKey {
  const row = item as Record<string, unknown>;
  return Object.fromEntries(gsiKeyNames(indexName).map((k) => [k, row[k]]));
}

/**
 * A DynamoDB ValidationException on a read that carried an ExclusiveStartKey
 * is a cursor DynamoDB refused (wrong key shape or types for the index): the
 * client's request is bad, not the service. Returns the 400 to throw, or
 * undefined for any other error.
 */
export function invalidStartKeyError(error: unknown, startKey: unknown): BadRequestException | undefined {
  const name = (error as { name?: string } | null)?.name;
  return startKey && name === 'ValidationException' ? invalidCursor() : undefined;
}

function invalidCursor(): BadRequestException {
  return new BadRequestException('Invalid cursor');
}

function sameKeys(actual: string[], wanted: readonly string[]): boolean {
  return actual.length === wanted.length && wanted.every((k) => actual.includes(k));
}

/**
 * Case- and diacritic-insensitive form of a search term or a field, for
 * substring matching in memory (DynamoDB `contains` is case-sensitive).
 * Only Latin combining diacritics (U+0300–U+036F) are dropped: the vowel
 * signs of Devanagari and other scripts are letters of the name, so
 * "सीता" stays "सीता" rather than collapsing to "सत".
 */
export function normalizeSearch(value: string | null | undefined): string {
  return (value ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').toLowerCase().trim();
}

/**
 * The normalized search term, or undefined when it is shorter than two code
 * points ("रा", a consonant with its vowel sign, is two; "r" is one). A term
 * with no letter or digit at all (an emoji, "?") is kept even when it is one
 * code point: it matches nothing, instead of being ignored and listing everyone.
 */
export function searchTerm(raw: string | null | undefined): string | undefined {
  const term = normalizeSearch(raw);
  if (!term) return undefined;
  return [...term].length >= 2 || !/[\p{L}\p{N}]/u.test(term) ? term : undefined;
}

/** True when any of `fields` contains the normalized `term`. */
export function matchesSearch(term: string, ...fields: Array<string | null | undefined>): boolean {
  return fields.some((f) => normalizeSearch(f).includes(term));
}
