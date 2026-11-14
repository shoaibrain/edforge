import { BadRequestException } from '@nestjs/common';

// Same contract as academics' common/utils/read-matching-page.ts, kept as a
// copy per service until the shared list-search helper lands in common-utils.
//
// A filtered list read examines at most LIST_READ_PAGE_SIZE * LIST_MAX_READS
// rows per request once it has a match. Until the first match it reads on to
// LIST_MAX_READS_UNTIL_MATCH reads, because an empty page with hasMore is
// one a table UI cannot offer to load past.
export const LIST_READ_PAGE_SIZE = 200;
export const LIST_MAX_READS = 10;
export const LIST_MAX_READS_UNTIL_MATCH = 25;

export type DynamoKey = Record<string, unknown>;

export interface ReadMatchingPageOptions<T> {
  read: (startKey: DynamoKey | undefined, pageSize: number) => Promise<{ items: T[]; lastEvaluatedKey?: DynamoKey }>;
  /** The table key plus the queried index's key attributes of `item`, usable as an ExclusiveStartKey. */
  keyOf: (item: T) => DynamoKey;
  match: (item: T) => boolean;
  limit: number;
  startKey?: DynamoKey;
  pageSize: number;
  /** Read budget once at least one row has matched. */
  maxReads: number;
  /** Read budget while nothing has matched yet; defaults to `maxReads`. */
  maxReadsUntilMatch?: number;
}

export interface MatchingPage<T> {
  items: T[];
  lastEvaluatedKey?: DynamoKey;
  hasMore: boolean;
}

/**
 * Up to `limit` matching items from consecutive index reads.
 *
 * When the limit fills part-way through a read, the cursor is the key of the
 * last item returned, not the read's LastEvaluatedKey: the unreturned rows
 * after it on that read would otherwise be skipped. When the read budget runs
 * out first, the matches so far come back with the last LastEvaluatedKey, so
 * the caller can resume. `hasMore` is never true without a cursor.
 */
export async function readMatchingPage<T>(opts: ReadMatchingPageOptions<T>): Promise<MatchingPage<T>> {
  const limit = clampLimit(opts.limit);
  const untilMatch = Math.max(opts.maxReads, opts.maxReadsUntilMatch ?? opts.maxReads);
  const items: T[] = [];
  let startKey = opts.startKey;
  for (let reads = 0; reads < (items.length ? opts.maxReads : untilMatch); reads++) {
    const page = await opts.read(startKey, opts.pageSize);
    for (let i = 0; i < page.items.length; i++) {
      const item = page.items[i];
      if (!opts.match(item)) continue;
      items.push(item);
      if (items.length >= limit) {
        const endOfIndex = i === page.items.length - 1 && !page.lastEvaluatedKey;
        return endOfIndex
          ? { items, hasMore: false }
          : { items, lastEvaluatedKey: opts.keyOf(item), hasMore: true };
      }
    }
    if (!page.lastEvaluatedKey) return { items, hasMore: false };
    startKey = page.lastEvaluatedKey;
  }
  return { items, lastEvaluatedKey: startKey, hasMore: true };
}

export function clampLimit(limit: number): number {
  return Math.max(1, Math.floor(Number(limit)) || 1);
}

export function encodeKey(key: DynamoKey | undefined): string | undefined {
  return key ? Buffer.from(JSON.stringify(key)).toString('base64') : undefined;
}

/**
 * Decode a client cursor. A cursor that is not base64 JSON of a flat object
 * of string or number attributes, or whose `expected` attributes differ (a
 * cursor from another tenant, school or index), is a 400, not a DynamoDB
 * ValidationException surfacing as a 500.
 */
export function decodeKey(cursor: string | undefined, expected: DynamoKey = {}): DynamoKey | undefined {
  if (!cursor) return undefined;
  let key: unknown;
  try {
    key = JSON.parse(Buffer.from(cursor, 'base64').toString());
  } catch {
    throw new BadRequestException('Invalid cursor');
  }
  const valid =
    !!key && typeof key === 'object' && !Array.isArray(key) &&
    Object.keys(key).length > 0 &&
    Object.values(key).every((v) => typeof v === 'string' || typeof v === 'number') &&
    Object.entries(expected).every(([k, v]) => (key as DynamoKey)[k] === v);
  if (!valid) throw new BadRequestException('Invalid cursor');
  return key as DynamoKey;
}

/** A non-negative integer offset from an offset cursor (`{ [field]: n }`). */
export function decodeOffset(cursor: string | undefined, field: string): number {
  if (!cursor) return 0;
  const raw = decodeKey(cursor)?.[field];
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function gsiItemKey(indexName: string, item: unknown): DynamoKey {
  const slot = indexName.replace(/^GSI/i, '');
  const row = item as Record<string, unknown>;
  return {
    tenantId: row.tenantId,
    entityKey: row.entityKey,
    [`gsi${slot}pk`]: row[`gsi${slot}pk`],
    [`gsi${slot}sk`]: row[`gsi${slot}sk`],
  };
}

/**
 * An exact cursor for a DynamoDBClientService.query page. That method reads
 * `limit + 1` rows, returns the first `limit` and hands back the read's
 * LastEvaluatedKey, which sits after the row it dropped; and with a
 * FilterExpression it reports hasMore false while the read had a
 * LastEvaluatedKey. Resume after the last row returned when it trimmed,
 * otherwise from the read's own key.
 */
export function exactQueryPage<T>(page: { items: T[]; lastEvaluatedKey?: string; hasMore: boolean }): {
  items: T[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
} {
  const last = page.items[page.items.length - 1] as Record<string, unknown> | undefined;
  const next = page.hasMore && last
    ? { tenantId: last.tenantId, entityKey: last.entityKey }
    : decodeKey(page.lastEvaluatedKey);
  return { items: page.items, lastEvaluatedKey: encodeKey(next), hasMore: !!next };
}
