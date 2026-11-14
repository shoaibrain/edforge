// Same contract as academics' common/utils/read-matching-page.ts, kept as a
// copy per service until the shared list-search helper lands in common-utils.
//
// A filtered list read examines at most LIST_READ_PAGE_SIZE * LIST_MAX_READS
// rows per request; past that it returns what it found with a resume cursor.
export const LIST_READ_PAGE_SIZE = 200;
export const LIST_MAX_READS = 10;

export type DynamoKey = Record<string, unknown>;

export interface ReadMatchingPageOptions<T> {
  read: (startKey: DynamoKey | undefined, pageSize: number) => Promise<{ items: T[]; lastEvaluatedKey?: DynamoKey }>;
  /** The table key plus the queried index's key attributes of `item`, usable as an ExclusiveStartKey. */
  keyOf: (item: T) => DynamoKey;
  match: (item: T) => boolean;
  limit: number;
  startKey?: DynamoKey;
  pageSize: number;
  maxReads: number;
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
 * after it on that read would otherwise be skipped. When `maxReads` runs out
 * first, the matches so far come back with the last LastEvaluatedKey, so the
 * caller can resume. `hasMore` is never true without a cursor.
 */
export async function readMatchingPage<T>(opts: ReadMatchingPageOptions<T>): Promise<MatchingPage<T>> {
  const items: T[] = [];
  let startKey = opts.startKey;
  for (let reads = 0; reads < opts.maxReads; reads++) {
    const page = await opts.read(startKey, opts.pageSize);
    for (let i = 0; i < page.items.length; i++) {
      const item = page.items[i];
      if (!opts.match(item)) continue;
      items.push(item);
      if (items.length === opts.limit) {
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

export function encodeKey(key: DynamoKey | undefined): string | undefined {
  return key ? Buffer.from(JSON.stringify(key)).toString('base64') : undefined;
}

export function decodeKey(cursor: string | undefined): DynamoKey | undefined {
  if (!cursor) return undefined;
  try {
    return JSON.parse(Buffer.from(cursor, 'base64').toString());
  } catch {
    return undefined;
  }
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
