import {
  decodeKey, encodeKey, gsiItemKey, gsiKeyNames, QUERY_PAGE_SIZE, queryMatches,
} from '@app/common-utils';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { PaginatedResult } from '../entities/base.entity';
import type { DynamoDBClientService } from './dynamodb-client.service';

/**
 * Up to `limit` rows of one GSI partition passing `filterExpression` and
 * `match`, read on past DynamoDB's Limit (applied before both) and resuming
 * after the last row returned (common-utils `queryMatches`). `cursor` is a
 * previous page's `lastEvaluatedKey`; one for another partition or index, or
 * of another shape, is a 400. `partial` reports a spent read budget.
 *
 * `skPrefixes` reads only those runs of the partition, in index order, as one
 * list under one budget, so rows outside them cost nothing.
 */
export async function queryGSIMatches<T>(
  db: Pick<DynamoDBClientService, 'queryGSI'>,
  client: DynamoDBDocumentClient,
  indexName: string,
  pkValue: string,
  opts: {
    skPrefix?: string;
    skPrefixes?: string[];
    filterExpression?: string;
    expressionAttributeValues?: Record<string, any>;
    expressionAttributeNames?: Record<string, string>;
    match?: (item: T) => boolean;
    limit: number;
    cursor?: string;
    scanIndexForward?: boolean;
  },
): Promise<PaginatedResult<T>> {
  const filtered = !!opts.filterExpression || !!opts.match;
  const slot = indexName.toLowerCase().replace(/^gsi/, '');
  const forward = opts.scanIndexForward ?? true;
  const runs = opts.skPrefixes && [...opts.skPrefixes].sort();
  if (runs && !forward) runs.reverse();
  const sk = `gsi${slot}sk`;
  const page = await queryMatches<T>({
    read: async (startKey, pageSize) => {
      let prefix = opts.skPrefix;
      let from = startKey;
      let next: string | undefined;
      if (runs) {
        const at = startKey ? String(startKey[sk]) : undefined;
        const i = at === undefined ? 0 : runs.findIndex((p) => at.startsWith(p) || (forward ? p > at : p < at));
        if (i < 0) return { items: [] };
        prefix = runs[i];
        next = runs[i + 1];
        // A key that is the bare prefix marks "start of this run": no row has it.
        if (at === prefix || !at?.startsWith(prefix)) from = undefined;
      }
      const r = await db.queryGSI<T>(
        client, indexName, pkValue, prefix, 'begins_with', opts.filterExpression,
        opts.expressionAttributeValues, opts.expressionAttributeNames, pageSize,
        forward, from,
      );
      const last = decodeKey(r.lastEvaluatedKey)
        ?? (next ? { tenantId: '-', entityKey: '-', [`gsi${slot}pk`]: pkValue, [sk]: next } : undefined);
      return { items: r.items, lastEvaluatedKey: last };
    },
    keyOf: (item) => gsiItemKey(indexName, item),
    match: opts.match,
    limit: opts.limit,
    startKey: decodeKey(opts.cursor, { expected: { [`gsi${slot}pk`]: pkValue }, keys: gsiKeyNames(indexName) }),
    // Unfiltered, DynamoDB's Limit is the page: read exactly that.
    pageSize: filtered ? Math.max(QUERY_PAGE_SIZE, opts.limit) : opts.limit,
  });
  return {
    items: page.items,
    lastEvaluatedKey: encodeKey(page.lastEvaluatedKey),
    hasMore: page.hasMore,
    ...(page.partial ? { partial: true } : {}),
  };
}
