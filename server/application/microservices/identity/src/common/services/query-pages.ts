import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBClientService } from './dynamodb-client.service';

import { decodeKey, forEachQueryPage as visitPages, queryEveryPage as readPages, type DynamoKey } from '@app/common-utils';

function tenantQuery<T>(
  ddb: Pick<DynamoDBClientService, 'query'>,
  client: DynamoDBDocumentClient,
  tenantId: string,
  skPrefix: string,
  filterExpression?: string,
  values?: Record<string, unknown>,
  consistentRead?: boolean,
) {
  return async (startKey: DynamoKey | undefined, limit: number) => {
    const page = consistentRead
      ? await ddb.query<T>(client, tenantId, skPrefix, filterExpression, values, undefined, limit, startKey, undefined, true)
      : await ddb.query<T>(client, tenantId, skPrefix, filterExpression, values, undefined, limit, startKey);
    return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
  };
}

/**
 * CORE-13.B01 (DATA-05) — page through a tenant-partition query. DynamoDB
 * applies `Limit` before the filter and stops at 1 MB, so one page is never
 * "all rows". `visit` returns `false` to stop early.
 */
export async function forEachQueryPage<T>(
  ddb: Pick<DynamoDBClientService, 'query'>,
  client: DynamoDBDocumentClient,
  tenantId: string,
  skPrefix: string,
  filterExpression: string | undefined,
  values: Record<string, unknown> | undefined,
  visit: (items: T[]) => boolean | void | Promise<boolean | void>,
  pageSize = 500,
): Promise<void> {
  await visitPages(tenantQuery<T>(ddb, client, tenantId, skPrefix, filterExpression, values), visit, pageSize);
}

/** Every row a tenant-partition query matches, across all pages. */
export async function queryEveryPage<T>(
  ddb: Pick<DynamoDBClientService, 'query'>,
  client: DynamoDBDocumentClient,
  tenantId: string,
  skPrefix: string,
  filterExpression?: string,
  values?: Record<string, unknown>,
  pageSize = 500,
  consistentRead = false,
): Promise<T[]> {
  return readPages(tenantQuery<T>(ddb, client, tenantId, skPrefix, filterExpression, values, consistentRead), pageSize);
}
