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
 */
export async function queryGSIMatches<T>(
  db: Pick<DynamoDBClientService, 'queryGSI'>,
  client: DynamoDBDocumentClient,
  indexName: string,
  pkValue: string,
  opts: {
    skPrefix?: string;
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
  const page = await queryMatches<T>({
    read: async (startKey, pageSize) => {
      const r = await db.queryGSI<T>(
        client, indexName, pkValue, opts.skPrefix, 'begins_with', opts.filterExpression,
        opts.expressionAttributeValues, opts.expressionAttributeNames, pageSize,
        opts.scanIndexForward ?? true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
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
