import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBClientService } from './dynamodb-client.service';

const decode = (key: string | undefined): Record<string, unknown> | undefined =>
  key ? JSON.parse(Buffer.from(key, 'base64').toString()) : undefined;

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
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.query<T>(client, tenantId, skPrefix, filterExpression, values, undefined, pageSize, startKey);
    if ((await visit(page.items)) === false) return;
    startKey = decode(page.lastEvaluatedKey);
  } while (startKey);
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
): Promise<T[]> {
  const all: T[] = [];
  await forEachQueryPage<T>(ddb, client, tenantId, skPrefix, filterExpression, values, (items) => { all.push(...items); }, pageSize);
  return all;
}
