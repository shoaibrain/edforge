/**
 * DynamoDB Client Service for Identity Service
 *
 * Provides low-level DynamoDB operations with tenant isolation.
 * Uses Token Vending Machine (TVM) for scoped credentials.
 */

import { Injectable, Logger, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import {
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  QueryCommand,
  UpdateCommand,
  DeleteCommand,
  BatchGetCommand,
  BatchWriteCommand,
  TransactWriteCommand,
  TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { TenantClientCache } from '@app/auth/tenant-client-cache';
import {
  decodeKey, encodeKey, invalidStartKeyError, queryMatches, TABLE_KEY_NAMES, tableItemKey,
} from '@app/common-utils';
import { PaginatedResult } from '../entities/base.entity';
import { jobTenant } from '../job-scope';

// One cache per service process: DynamoDBClientService is provided in many
// modules, and each provider is a separate instance.
const tenantClients = new TenantClientCache((credentials) =>
  DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1', credentials }),
    { marshallOptions: { removeUndefinedValues: true } }
  )
);


/** Read budgets (of up to 5,000 rows each) an existence check spends before it gives up. */
const EXISTENCE_MAX_PAGES = 20;
@Injectable()
export class DynamoDBClientService {
  private readonly logger = new Logger(DynamoDBClientService.name);
  private readonly tableName: string;

  constructor() {
    this.tableName = process.env.TABLE_NAME || 'edforge-identity';
    this.logger.log(`DynamoDB table: ${this.tableName}`);
  }

  /**
   * Get table name
   */
  getTableName(): string {
    return this.tableName;
  }

  /**
   * Get authenticated DynamoDB client for tenant
   */
  getClient(tenantId: string, jwtToken: string): Promise<DynamoDBDocumentClient> {
    // CORE-5.B08 — a verified job runs on a session tagged with its own tenant.
    const job = jobTenant();
    if (job !== undefined) {
      if (job !== tenantId) return Promise.reject(new ForbiddenException({ code: 'JOB_TENANT_MISMATCH', message: 'A job may act only in its own tenant' }));
      return tenantClients.getForTenant(tenantId);
    }
    return tenantClients.get(tenantId, jwtToken);
  }

  /**
   * Get a simple client without TVM (for system operations)
   */
  getSystemClient(): DynamoDBDocumentClient {
    const region = process.env.AWS_REGION || 'us-east-1';

    return DynamoDBDocumentClient.from(
      new DynamoDBClient({ region }),
      {
        marshallOptions: {
          removeUndefinedValues: true,
        },
      }
    );
  }

  /**
   * Run a DynamoDB op, remapping a cross-tenant IAM denial to a 403.
   *
   * The per-tenant ABAC client (`getClient`) holds STS credentials scoped by
   * `custom:tenantId` via an IAM `LeadingKeys` condition. Touching a row whose
   * `tenantId` partition key is not the session's tenant makes DynamoDB return
   * `AccessDeniedException` — a cross-tenant access attempt, not a server
   * fault — which would otherwise surface as a `500`. Remap it to
   * `403 CROSS_TENANT_FORBIDDEN`. **Only** `AccessDeniedException` is remapped;
   * every other error (incl. `ConditionalCheckFailedException`) propagates
   * unchanged so optimistic-locking / conditional-write semantics are untouched.
   */
  private async withTenantGuard<T>(
    op: () => Promise<T>,
    requestedTenantId?: string,
    exclusiveStartKey?: Record<string, unknown>,
  ): Promise<T> {
    try {
      return await op();
    } catch (err) {
      const badCursor = invalidStartKeyError(err, exclusiveStartKey);
      if (badCursor) throw badCursor;
      if ((err as { name?: string })?.name === 'AccessDeniedException') {
        this.logger.warn(
          `Cross-tenant access denied${requestedTenantId ? ` (requested tenant ${requestedTenantId})` : ''}`,
        );
        // `requestedTenantId` goes under `details` because GlobalExceptionFilter
        // only propagates errorCode/message/details from an HttpException payload
        // — a top-level field would be dropped from the wire response.
        throw new ForbiddenException({
          errorCode: 'CROSS_TENANT_FORBIDDEN',
          message: 'Access to the requested resource is denied for this tenant.',
          ...(requestedTenantId ? { details: { requestedTenantId } } : {}),
        });
      }
      throw err;
    }
  }

  /**
   * Put item
   */
  async putItem<T extends Record<string, any>>(
    client: DynamoDBDocumentClient,
    item: T,
    conditionExpression?: string
  ): Promise<void> {
    await this.withTenantGuard(
      () => client.send(new PutCommand({
        TableName: this.tableName,
        Item: item,
        ConditionExpression: conditionExpression,
      })),
      item?.tenantId,
    );
  }

  /**
   * Get item by primary key
   */
  async getItem<T>(
    client: DynamoDBDocumentClient,
    tenantId: string,
    entityKey: string,
    consistentRead?: boolean
  ): Promise<T | null> {
    const result = await this.withTenantGuard(
      () => client.send(new GetCommand({
        TableName: this.tableName,
        Key: { tenantId, entityKey },
        ...(consistentRead && { ConsistentRead: true }),
      })),
      tenantId,
    );

    return (result.Item as T) || null;
  }

  /**
   * Query items by partition key and optional sort key prefix
   */
  async query<T>(
    client: DynamoDBDocumentClient,
    tenantId: string,
    skPrefix?: string,
    filterExpression?: string,
    expressionAttributeValues?: Record<string, any>,
    expressionAttributeNames?: Record<string, string>,
    limit?: number,
    exclusiveStartKey?: Record<string, any>,
    // Sort-key scan direction. Undefined → DynamoDB default (ascending), which
    // preserves every existing caller. Pass false for descending (newest-first)
    // when the sort key is a timestamp and `limit` must select the LATEST rows,
    // not the oldest — otherwise Limit is applied to the ascending head.
    scanIndexForward?: boolean,
    // Strongly-consistent read (base-table only; GSIs cannot). Pass true when
    // the caller must observe a write that may have completed moments earlier —
    // e.g. an idempotency check that must not miss a just-written row and then
    // write a duplicate.
    consistentRead?: boolean
  ): Promise<PaginatedResult<T>> {
    let keyConditionExpression = 'tenantId = :tenantId';
    const attrValues: Record<string, any> = { ':tenantId': tenantId };

    if (skPrefix) {
      keyConditionExpression += ' AND begins_with(entityKey, :skPrefix)';
      attrValues[':skPrefix'] = skPrefix;
    }

    // Merge additional attribute values
    if (expressionAttributeValues) {
      Object.assign(attrValues, expressionAttributeValues);
    }

    const result = await this.withTenantGuard(
      () => client.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: keyConditionExpression,
        FilterExpression: filterExpression,
        ExpressionAttributeValues: attrValues,
        ExpressionAttributeNames: expressionAttributeNames,
        // Exactly `limit`: the LastEvaluatedKey then sits after the last row
        // returned, so it resumes without skipping one, and it is the only
        // signal of more rows when a FilterExpression drops some.
        Limit: limit,
        ExclusiveStartKey: exclusiveStartKey,
        ScanIndexForward: scanIndexForward,
        ConsistentRead: consistentRead,
      })),
      tenantId,
      exclusiveStartKey,
    );

    return {
      items: (result.Items || []) as T[],
      lastEvaluatedKey: result.LastEvaluatedKey
        ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64')
        : undefined,
      hasMore: !!result.LastEvaluatedKey,
    };
  }

  /**
   * CORE-10.B01 — one page of the partition's rows whose sort key lies in
   * [from, to], highest key first when `descending`. For time-ordered sort
   * keys that need an upper bound `begins_with` cannot express.
   */
  async queryKeyRange<T>(
    client: DynamoDBDocumentClient,
    tenantId: string,
    from: string,
    to: string,
    opts: {
      filterExpression?: string;
      values?: Record<string, unknown>;
      names?: Record<string, string>;
      limit?: number;
      startKey?: Record<string, unknown>;
      descending?: boolean;
    } = {},
  ): Promise<{ items: T[]; lastEvaluatedKey?: Record<string, unknown> }> {
    const result = await this.withTenantGuard(
      () => client.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'tenantId = :tenantId AND entityKey BETWEEN :from AND :to',
        FilterExpression: opts.filterExpression,
        ExpressionAttributeValues: { ':tenantId': tenantId, ':from': from, ':to': to, ...opts.values },
        ExpressionAttributeNames: opts.names,
        Limit: opts.limit,
        ExclusiveStartKey: opts.startKey,
        ScanIndexForward: opts.descending ? false : undefined,
      })),
      tenantId,
      opts.startKey,
    );
    return { items: (result.Items ?? []) as T[], lastEvaluatedKey: result.LastEvaluatedKey };
  }

  /**
   * `limit` rows under `skPrefix` passing the FilterExpression and `match`,
   * read on past DynamoDB's Limit (applied before both) until the page fills,
   * resuming after the last row returned. `cursor` is a previous page's
   * `lastEvaluatedKey`; one for another tenant or of another shape is a 400.
   */
  async queryFilled<T>(
    client: DynamoDBDocumentClient,
    tenantId: string,
    skPrefix: string,
    opts: {
      filterExpression?: string;
      expressionAttributeValues?: Record<string, any>;
      expressionAttributeNames?: Record<string, string>;
      match?: (item: T) => boolean;
      limit: number;
      cursor?: string;
    },
  ): Promise<PaginatedResult<T>> {
    const page = await queryMatches<T>({
      read: async (startKey, pageSize) => {
        const r = await this.query<T>(
          client, tenantId, skPrefix, opts.filterExpression, opts.expressionAttributeValues,
          opts.expressionAttributeNames, pageSize, startKey,
        );
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      },
      keyOf: tableItemKey,
      match: opts.match,
      limit: opts.limit,
      startKey: decodeKey(opts.cursor, { expected: { tenantId }, keys: TABLE_KEY_NAMES }),
    });
    return {
      items: page.items,
      lastEvaluatedKey: encodeKey(page.lastEvaluatedKey),
      hasMore: page.hasMore,
      partial: page.partial,
    };
  }

  /**
   * The first row under `skPrefix` passing the filter, or undefined when
   * there is none. For an existence check: it reads on past each read budget
   * until it has an answer, so a long prefix of other rows is never taken for
   * "none"; past EXISTENCE_MAX_PAGES budgets it fails (503) rather than guess.
   */
  async firstMatch<T>(
    client: DynamoDBDocumentClient,
    tenantId: string,
    skPrefix: string,
    opts: {
      filterExpression?: string;
      expressionAttributeValues?: Record<string, any>;
      expressionAttributeNames?: Record<string, string>;
    },
  ): Promise<T | undefined> {
    let cursor: string | undefined;
    for (let page = 0; page < EXISTENCE_MAX_PAGES; page++) {
      const r = await this.queryFilled<T>(client, tenantId, skPrefix, { ...opts, limit: 1, cursor });
      if (r.items.length > 0) return r.items[0];
      if (!r.hasMore) return undefined;
      cursor = r.lastEvaluatedKey;
    }
    throw new ServiceUnavailableException(`Could not finish checking ${skPrefix} rows; retry`);
  }

  /**
   * Query by GSI
   */
  async queryGSI<T>(
    client: DynamoDBDocumentClient,
    indexName: string,
    pkValue: string,
    skValue?: string,
    skOperator: 'eq' | 'begins_with' | 'lte' = 'eq',
    filterExpression?: string,
    expressionAttributeValues?: Record<string, any>,
    expressionAttributeNames?: Record<string, string>,
    limit?: number,
    exclusiveStartKey?: Record<string, any>,
    options?: { scanIndexForward?: boolean },
  ): Promise<PaginatedResult<T>> {
    const lowerIndex = indexName.toLowerCase();
    const pkName = `${lowerIndex}pk`;
    const skName = `${lowerIndex}sk`;

    let keyConditionExpression = `${pkName} = :pkValue`;
    const attrValues: Record<string, any> = { ':pkValue': pkValue };

    if (skValue) {
      if (skOperator === 'begins_with') {
        keyConditionExpression += ` AND begins_with(${skName}, :skValue)`;
      } else if (skOperator === 'lte') {
        keyConditionExpression += ` AND ${skName} <= :skValue`;
      } else {
        keyConditionExpression += ` AND ${skName} = :skValue`;
      }
      attrValues[':skValue'] = skValue;
    }

    if (expressionAttributeValues) {
      Object.assign(attrValues, expressionAttributeValues);
    }

    const result = await this.withTenantGuard(
      () => client.send(new QueryCommand({
        TableName: this.tableName,
        IndexName: indexName,
        KeyConditionExpression: keyConditionExpression,
        FilterExpression: filterExpression,
        ExpressionAttributeValues: attrValues,
        ExpressionAttributeNames: expressionAttributeNames,
        Limit: limit,
        ExclusiveStartKey: exclusiveStartKey,
        ScanIndexForward: options?.scanIndexForward,
      })),
      undefined,
      exclusiveStartKey,
    );

    return {
      items: (result.Items || []) as T[],
      lastEvaluatedKey: result.LastEvaluatedKey
        ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64')
        : undefined,
      hasMore: !!result.LastEvaluatedKey,
    };
  }

  /**
   * Update item
   */
  async updateItem<T>(
    client: DynamoDBDocumentClient,
    tenantId: string,
    entityKey: string,
    updateExpression: string,
    expressionAttributeValues: Record<string, any>,
    conditionExpression?: string,
    expressionAttributeNames?: Record<string, string>
  ): Promise<T> {
    const result = await this.withTenantGuard(
      () => client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: { tenantId, entityKey },
        UpdateExpression: updateExpression,
        ExpressionAttributeValues: expressionAttributeValues,
        ExpressionAttributeNames: expressionAttributeNames,
        ConditionExpression: conditionExpression,
        ReturnValues: 'ALL_NEW',
      })),
      tenantId,
    );

    return result.Attributes as T;
  }

  /**
   * Delete item
   */
  async deleteItem(
    client: DynamoDBDocumentClient,
    tenantId: string,
    entityKey: string,
    conditionExpression?: string
  ): Promise<void> {
    await this.withTenantGuard(
      () => client.send(new DeleteCommand({
        TableName: this.tableName,
        Key: { tenantId, entityKey },
        ConditionExpression: conditionExpression,
      })),
      tenantId,
    );
  }

  /**
   * Batch get items
   */
  async batchGetItems<T>(
    client: DynamoDBDocumentClient,
    keys: Array<{ tenantId: string; entityKey: string }>
  ): Promise<T[]> {
    if (keys.length === 0) return [];

    const result = await this.withTenantGuard(
      () => client.send(new BatchGetCommand({
        RequestItems: {
          [this.tableName]: {
            Keys: keys,
          },
        },
      })),
    );

    return (result.Responses?.[this.tableName] || []) as T[];
  }

  /**
   * Batch get that retries the keys DynamoDB hands back unprocessed (throttling
   * or the response size cap), with backoff. Keys still unread after the last
   * try are returned in `unread`, so the caller can say it doesn't know rather
   * than treat a row it never read as missing.
   */
  async batchGetItemsReportingUnread<T>(
    client: DynamoDBDocumentClient,
    keys: Array<{ tenantId: string; entityKey: string }>,
    maxRetries = 4,
  ): Promise<{ items: T[]; unread: Array<{ tenantId: string; entityKey: string }> }> {
    const items: T[] = [];
    const unread: Array<{ tenantId: string; entityKey: string }> = [];
    for (let i = 0; i < keys.length; i += 100) {
      let pending: Array<{ tenantId: string; entityKey: string }> = keys.slice(i, i + 100);
      for (let attempt = 0; pending.length > 0 && attempt <= maxRetries; attempt++) {
        if (attempt > 0) {
          const delay = Math.min(50 * Math.pow(2, attempt) + Math.random() * 50, 2000);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
        const result = await this.withTenantGuard(
          () => client.send(new BatchGetCommand({ RequestItems: { [this.tableName]: { Keys: pending } } })),
        );
        items.push(...((result.Responses?.[this.tableName] || []) as T[]));
        pending = (result.UnprocessedKeys?.[this.tableName]?.Keys ?? []) as Array<{ tenantId: string; entityKey: string }>;
      }
      unread.push(...pending);
    }
    return { items, unread };
  }

  /**
   * Batch write items with retry logic for unprocessed items.
   * Handles DynamoDB's 25-item-per-batch limit, retries unprocessed items
   * with exponential backoff, and throttles between chunks.
   */
  async batchWriteItems(
    client: DynamoDBDocumentClient,
    items: Array<{ PutRequest?: { Item: any }; DeleteRequest?: { Key: any } }>
  ): Promise<void> {
    if (items.length === 0) return;

    // DynamoDB batch write limit is 25 items
    const chunks: typeof items[] = [];
    for (let i = 0; i < items.length; i += 25) {
      chunks.push(items.slice(i, i + 25));
    }

    for (let c = 0; c < chunks.length; c++) {
      let unprocessed: typeof items | undefined = chunks[c];
      let attempt = 0;
      const maxRetries = 6;

      while (unprocessed && unprocessed.length > 0) {
        if (attempt >= maxRetries) {
          throw new Error(
            `batchWriteItems failed: ${unprocessed.length} items remained unprocessed after ${maxRetries} retries`,
          );
        }

        if (attempt > 0) {
          const delay = Math.min(100 * Math.pow(2, attempt) + Math.random() * 50, 5000);
          await new Promise(resolve => setTimeout(resolve, delay));
        }

        const result = await this.withTenantGuard(
          () => client.send(new BatchWriteCommand({
            RequestItems: {
              [this.tableName]: unprocessed,
            },
          })),
        );

        unprocessed = result.UnprocessedItems?.[this.tableName] as typeof items | undefined;
        attempt++;
      }

      // Throttle between chunks to spread write load
      if (c < chunks.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
  }

  /**
   * Transact write items (atomic operations) on the caller's client.
   *
   * #1527 — this runs on the per-tenant ABAC client like every other write.
   * DynamoDB authorises a transaction per item action (PutItem, UpdateItem,
   * DeleteItem, ConditionCheckItem), and the tenant policy grants all four
   * under the `LeadingKeys` condition, so an item outside the caller's tenant
   * partition is refused (remapped to 403 by `withTenantGuard`). Uses the
   * high-level `TransactWriteCommand` so plain JS items are marshalled
   * (Sprint C4 hotfix #3).
   */
  async transactWrite(
    client: DynamoDBDocumentClient,
    transactItems: TransactWriteCommandInput['TransactItems']
  ): Promise<void> {
    if (!transactItems || transactItems.length === 0) return;
    await this.withTenantGuard(() => client.send(new TransactWriteCommand({ TransactItems: transactItems })));
  }
}
