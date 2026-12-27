/**
 * DynamoDB Client Service for Finance Service
 *
 * Provides low-level DynamoDB operations with tenant isolation.
 * Identical pattern to academics service — single-table design.
 */

import { Injectable, Logger, OnApplicationShutdown, ConflictException } from '@nestjs/common';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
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
import { invalidStartKeyError } from '@app/common-utils';
import { PaginatedResult } from '../entities/base.entity';

export type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

// One cache per service process: DynamoDBClientService is provided in many
// modules, and each provider is a separate instance.
const tenantClients = new TenantClientCache((credentials) =>
  DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1', credentials }),
    { marshallOptions: { removeUndefinedValues: true } }
  )
);

/** The tenant-tagged client for a JWT, from the same cache the service uses. */
export const tenantDocumentClient = (tenantId: string, jwtToken: string): Promise<DynamoDBDocumentClient> =>
  tenantClients.get(tenantId, jwtToken);

const WRITE_STAMP_KEY = 'FINANCE_WRITE_STAMP';

/** How far ahead a stamp says rows may still change, and how long one instance writes under it before moving it again. */
const STAMP_LEASE_MS = 20_000;
const STAMP_REUSE_MS = 10_000;

/** A figure is read from an index that trails a write by a moment: nothing worked out this soon after one is held. */
export const WRITE_SETTLE_MS = 10_000;

@Injectable()
export class DynamoDBClientService implements OnApplicationShutdown {
  private readonly logger = new Logger(DynamoDBClientService.name);
  private readonly stampedUntil = new Map<string, number>();
  private readonly tableName: string;
  private systemClient: DynamoDBDocumentClient;

  constructor() {
    this.tableName = process.env.TABLE_NAME || 'edforge-finance';
    this.logger.log(`DynamoDB table: ${this.tableName}`);

    const region = process.env.AWS_REGION || 'us-east-1';
    this.systemClient = DynamoDBDocumentClient.from(
      new DynamoDBClient({ region }),
      { marshallOptions: { removeUndefinedValues: true } }
    );
  }

  onApplicationShutdown(signal?: string): void {
    this.logger.log(`Shutting down DynamoDB client (signal: ${signal || 'none'})`);
    this.systemClient.destroy();
  }

  getTableName(): string {
    return this.tableName;
  }

  getClient(tenantId: string, jwtToken: string): Promise<DynamoDBDocumentClient> {
    return tenantDocumentClient(tenantId, jwtToken);
  }

  /**
   * Returns the system DynamoDB client using the ECS task role directly.
   * Bypasses TVM/ABAC tenant isolation — must ONLY be used in background jobs
   * (OverdueDetectionService, PaymentSweepService, UnbilledAccountsCheckService),
   * never in request-scoped handlers. For user-initiated requests, use
   * getClient(tenantId, jwtToken) which enforces tenant isolation via STS session tags.
   */
  getSystemClient(): DynamoDBDocumentClient {
    return this.systemClient;
  }

  async putItem<T extends Record<string, any>>(
    client: DynamoDBDocumentClient,
    item: T,
    conditionExpression?: string
  ): Promise<void> {
    await this.stamped(client, item.tenantId, () => client.send(new PutCommand({
      TableName: this.tableName,
      Item: item,
      ConditionExpression: conditionExpression,
    })));
  }

  /**
   * The tenant's write stamp: a counter that moves before writes through this
   * service, so a figure worked out from the rows can tell whether they may
   * have changed since. `busyUntil` is how long writes may still land under it.
   * Null when it cannot be read; then nothing held may be trusted.
   */
  async writeStamp(client: DynamoDBDocumentClient, tenantId: string): Promise<{ revision: number; busyUntil: number } | null> {
    try {
      const { Item } = await client.send(new GetCommand({
        TableName: this.tableName,
        Key: { tenantId, entityKey: WRITE_STAMP_KEY },
        ConsistentRead: true,
      }));
      return { revision: Number(Item?.revision ?? 0), busyUntil: Number(Item?.busyUntil ?? 0) };
    } catch (error) {
      this.logger.warn(`write stamp not read: ${(error as Error).name}`);
      return null;
    }
  }

  /**
   * Moves the stamp before a write, so an instance that stops mid-write has
   * already marked it. One move covers this instance's writes for the next few
   * seconds: a bulk job adds one write, not two for each of its own. Stamping
   * never fails the write, and a move that failed is tried again by the next.
   */
  private async stamped<T>(client: DynamoDBDocumentClient, tenantId: unknown, write: () => Promise<T>): Promise<T> {
    await this.moveStamp(client, tenantId);
    return write();
  }

  private async moveStamp(client: DynamoDBDocumentClient, tenantId: unknown): Promise<void> {
    if (typeof tenantId !== 'string') return;
    const now = Date.now();
    if (now < (this.stampedUntil.get(tenantId) ?? 0)) return;
    try {
      await client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: { tenantId, entityKey: WRITE_STAMP_KEY },
        UpdateExpression: 'SET busyUntil = :until ADD revision :one',
        ExpressionAttributeValues: { ':until': now + STAMP_LEASE_MS, ':one': 1 },
      }));
      this.stampedUntil.set(tenantId, now + STAMP_REUSE_MS);
    } catch (error) {
      this.logger.warn(`write stamp not moved: ${(error as Error).name}`);
    }
  }

  /** Puts `item` and its ledger audit row in one transaction. */
  async putItemWithAudit<T extends object>(
    client: DynamoDBDocumentClient,
    item: T,
    auditPut: TransactItem,
    conditionExpression?: string,
    alsoWrite: TransactItem[] = [],
  ): Promise<void> {
    await this.transactWrite(client, [
      {
        Put: {
          TableName: this.tableName,
          Item: item,
          ...(conditionExpression ? { ConditionExpression: conditionExpression } : {}),
        },
      },
      auditPut,
      ...alsoWrite,
    ]);
  }

  /**
   * `updateItem` with its ledger audit row in the same transaction. A
   * transaction cannot return the new item, so it is read back consistently.
   */
  async updateItemWithAudit<T>(
    client: DynamoDBDocumentClient,
    tenantId: string,
    entityKey: string,
    updateExpression: string,
    expressionAttributeValues: Record<string, unknown>,
    conditionExpression: string | undefined,
    expressionAttributeNames: Record<string, string> | undefined,
    auditPut: TransactItem,
    /** More writes that commit with this one, or not at all; a failed condition on one of them is the same 409 (the audit row's clash still rethrows). */
    alsoWrite: TransactItem[] = [],
  ): Promise<T> {
    try {
      await this.transactWrite(client, [
        {
          Update: {
            TableName: this.tableName,
            Key: { tenantId, entityKey },
            UpdateExpression: updateExpression,
            ExpressionAttributeValues: expressionAttributeValues,
            ...(expressionAttributeNames ? { ExpressionAttributeNames: expressionAttributeNames } : {}),
            ...(conditionExpression ? { ConditionExpression: conditionExpression } : {}),
          },
        },
        auditPut,
        ...alsoWrite,
      ]);
    } catch (error) {
      const cancelled = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
      if (
        cancelled?.name === 'TransactionCanceledException'
        && (cancelled.CancellationReasons ?? []).some((r, i) => i !== 1 && r?.Code === 'ConditionalCheckFailed')
      ) {
        throw new ConflictException('Record was modified by another request. Please retry.');
      }
      throw error;
    }
    return (await this.getItem<T>(client, tenantId, entityKey, { consistentRead: true })) as T;
  }

  async getItem<T>(
    client: DynamoDBDocumentClient,
    tenantId: string,
    entityKey: string,
    opts: { consistentRead?: boolean } = {},
  ): Promise<T | null> {
    const result = await client.send(new GetCommand({
      TableName: this.tableName,
      Key: { tenantId, entityKey },
      ...(opts.consistentRead ? { ConsistentRead: true } : {}),
    }));
    return (result.Item as T) || null;
  }

  async query<T>(
    client: DynamoDBDocumentClient,
    tenantId: string,
    skPrefix?: string,
    filterExpression?: string,
    expressionAttributeValues?: Record<string, any>,
    expressionAttributeNames?: Record<string, string>,
    limit?: number,
    exclusiveStartKey?: Record<string, any>,
    /**
     * Sprint 0.3 / Codex P2 — when a caller needs a TRUE SK range
     * query (not a `begins_with` prefix), pass `skBetween` to push
     * the bounds into the KeyConditionExpression as
     * `entityKey BETWEEN :_skLower AND :_skUpper`. This avoids the
     * classic Limit-before-Filter starvation: a tenant with N older
     * rows outside the range cannot push the matching rows past the
     * page boundary because DDB only reads matching rows in the
     * first place.
     *
     * Mutually exclusive with `skPrefix` — if both are supplied,
     * `skBetween` wins and a warning is logged. The audit-event
     * range listing is the only V1 caller; existing prefix-style
     * callers are unaffected.
     */
    skBetween?: { lower: string; upper: string }
  ): Promise<PaginatedResult<T>> {
    let keyConditionExpression = 'tenantId = :tenantId';
    const attrValues: Record<string, any> = { ':tenantId': tenantId };

    if (skBetween) {
      if (skPrefix) {
        // Defensive: silently treating both as valid would yield an
        // invalid KeyConditionExpression; prefer `skBetween` since
        // it's the more specific bound.
        this.logger.warn(
          'DynamoDBClientService.query received both skPrefix and skBetween; ' +
            'using skBetween. Caller should pass only one.',
        );
      }
      keyConditionExpression +=
        ' AND entityKey BETWEEN :_skLower AND :_skUpper';
      attrValues[':_skLower'] = skBetween.lower;
      attrValues[':_skUpper'] = skBetween.upper;
    } else if (skPrefix) {
      keyConditionExpression += ' AND begins_with(entityKey, :skPrefix)';
      attrValues[':skPrefix'] = skPrefix;
    }

    if (expressionAttributeValues) {
      Object.assign(attrValues, expressionAttributeValues);
    }

    // Codex P2 round-3 — drop the `Limit: limit + 1` peek pattern.
    //
    // Two bugs the peek pattern hid:
    //
    //   1) With a `FilterExpression`, DynamoDB applies Limit BEFORE the
    //      filter. So `items.length > limit` could be FALSE even when
    //      `LastEvaluatedKey` is set (DDB scanned `limit + 1` rows but
    //      the filter dropped most/all of them). The old `hasMore`
    //      computation reported `false` while matching rows existed
    //      further in the scan — silent page starvation.
    //
    //   2) The peek pattern asks DDB for `limit + 1`, slices off the
    //      last item, and returns DDB's `LastEvaluatedKey` (which
    //      points to that sliced-off `limit + 1`-th row). Using that
    //      cursor as the next page's `ExclusiveStartKey` SKIPS the
    //      sliced-off row entirely. A pre-existing data-loss bug.
    //
    // Fix: ask DDB for exactly `limit` rows; the presence of
    // `LastEvaluatedKey` is the single source of truth for `hasMore`.
    // The slice goes away (DDB never returns more than `limit` rows
    // when `Limit: limit` is set), so the cursor-skip bug is closed too.
    const result = await client.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression: keyConditionExpression,
      FilterExpression: filterExpression,
      ExpressionAttributeValues: attrValues,
      ExpressionAttributeNames: expressionAttributeNames,
      Limit: limit,
      ExclusiveStartKey: exclusiveStartKey,
    })).catch((error: unknown) => {
      throw invalidStartKeyError(error, exclusiveStartKey) ?? error;
    });

    const items = (result.Items || []) as T[];
    const hasMore = !!result.LastEvaluatedKey;

    return {
      items,
      lastEvaluatedKey: result.LastEvaluatedKey
        ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64')
        : undefined,
      hasMore,
    };
  }

  async queryGSI<T>(
    client: DynamoDBDocumentClient,
    indexName: string,
    pkValue: string,
    skValue?: string,
    skOperator: 'eq' | 'begins_with' | 'gte' = 'eq',
    filterExpression?: string,
    expressionAttributeValues?: Record<string, any>,
    expressionAttributeNames?: Record<string, string>,
    limit?: number,
    scanIndexForward: boolean = true,
    exclusiveStartKey?: Record<string, any>,
    /**
     * True SK range on the index, mirroring `query`'s `skBetween`.
     *
     * Needed because the finance GSIs are OVERLOADED: GSI2's sort key is
     * `{entityType}#{date}`, so a student's partition holds LEDGER, PAYMENT,
     * INVOICE, CREDIT_NOTE, BILLING_ACCOUNT and AGREEMENT rows together. A
     * `gte` lower bound alone does not stay inside one entity type —
     * `PAYMENT#…` sorts after `LEDGER#…` and lands inside any unbounded
     * `>= 'LEDGER#…'` range. Only a BETWEEN (or a begins_with) confines the
     * read to the intended entity.
     *
     * `skOperator` previously advertised a `'between'` value that was never
     * implemented — it fell through to an equality condition and silently
     * matched nothing. That value is removed; use this parameter instead.
     *
     * Mutually exclusive with `skValue`; if both arrive, this one wins and a
     * warning is logged.
     */
    skBetween?: { lower: string; upper: string },
    /** Attributes to return; their names go in `expressionAttributeNames`. */
    projectionExpression?: string,
  ): Promise<PaginatedResult<T>> {
    // Sprint A.3 — generalize the indexName → pk/sk attribute mapping
    // so the helper supports any GSI slot declared on the table
    // (GSI1..GSI14 in finance today). Pre-A.3 the mapping was
    // hardcoded to GSI1/2/3 only — anything past GSI3 silently
    // routed to GSI3's attribute names.
    const indexDigit = indexName.toLowerCase().replace(/^gsi/, '');
    const pkName = `gsi${indexDigit}pk`;
    const skName = `gsi${indexDigit}sk`;

    let keyConditionExpression = `${pkName} = :pkValue`;
    const attrValues: Record<string, any> = { ':pkValue': pkValue };

    if (skBetween) {
      if (skValue) {
        this.logger.warn(
          'DynamoDBClientService.queryGSI received both skValue and skBetween; ' +
            'using skBetween. Caller should pass only one.',
        );
      }
      keyConditionExpression += ` AND ${skName} BETWEEN :_skLower AND :_skUpper`;
      attrValues[':_skLower'] = skBetween.lower;
      attrValues[':_skUpper'] = skBetween.upper;
    } else if (skValue) {
      if (skOperator === 'begins_with') {
        keyConditionExpression += ` AND begins_with(${skName}, :skValue)`;
      } else if (skOperator === 'gte') {
        // EPIC-FB FB-3.1 — true SK range for the agreement resolver's
        // date-bounded pointer query (`gsi2sk >= 'AGREEMENT#active#{onDate}'`).
        // A begins_with cannot express the lower bound and would return
        // stale-expired pointers for the FilterExpression to starve pages on.
        keyConditionExpression += ` AND ${skName} >= :skValue`;
      } else {
        keyConditionExpression += ` AND ${skName} = :skValue`;
      }
      attrValues[':skValue'] = skValue;
    }

    if (expressionAttributeValues) {
      Object.assign(attrValues, expressionAttributeValues);
    }

    const result = await client.send(new QueryCommand({
      TableName: this.tableName,
      IndexName: indexName,
      KeyConditionExpression: keyConditionExpression,
      FilterExpression: filterExpression,
      ExpressionAttributeValues: attrValues,
      ExpressionAttributeNames: expressionAttributeNames,
      Limit: limit,
      ScanIndexForward: scanIndexForward,
      ExclusiveStartKey: exclusiveStartKey,
      ...(projectionExpression ? { ProjectionExpression: projectionExpression } : {}),
    })).catch((error: unknown) => {
      throw invalidStartKeyError(error, exclusiveStartKey) ?? error;
    });

    return {
      items: (result.Items || []) as T[],
      lastEvaluatedKey: result.LastEvaluatedKey
        ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64')
        : undefined,
      hasMore: !!result.LastEvaluatedKey,
    };
  }

  async updateItem<T>(
    client: DynamoDBDocumentClient,
    tenantId: string,
    entityKey: string,
    updateExpression: string,
    expressionAttributeValues: Record<string, any>,
    conditionExpression?: string,
    expressionAttributeNames?: Record<string, string>
  ): Promise<T> {
    try {
      const result = await this.stamped(client, tenantId, () => client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: { tenantId, entityKey },
        UpdateExpression: updateExpression,
        ExpressionAttributeValues: expressionAttributeValues,
        ExpressionAttributeNames: expressionAttributeNames,
        ConditionExpression: conditionExpression,
        ReturnValues: 'ALL_NEW',
      })));
      return result.Attributes as T;
    } catch (error: any) {
      if (error.name === 'ConditionalCheckFailedException') {
        throw new ConflictException(
          'Record was modified by another request. Please retry.',
        );
      }
      throw error;
    }
  }

  async deleteItem(
    client: DynamoDBDocumentClient,
    tenantId: string,
    entityKey: string,
    conditionExpression?: string,
    expressionAttributeValues?: Record<string, any>
  ): Promise<void> {
    await this.stamped(client, tenantId, () => client.send(new DeleteCommand({
      TableName: this.tableName,
      Key: { tenantId, entityKey },
      ConditionExpression: conditionExpression,
      ExpressionAttributeValues: expressionAttributeValues,
    })));
  }

  async batchGetItems<T>(
    client: DynamoDBDocumentClient,
    keys: Array<{ tenantId: string; entityKey: string }>
  ): Promise<T[]> {
    if (keys.length === 0) return [];

    const chunks: typeof keys[] = [];
    for (let i = 0; i < keys.length; i += 100) {
      chunks.push(keys.slice(i, i + 100));
    }

    const results: T[] = [];
    const maxRetries = 6;
    for (const chunk of chunks) {
      let unprocessed: typeof keys | undefined = chunk;
      let attempt = 0;
      while (unprocessed && unprocessed.length > 0) {
        if (attempt >= maxRetries) {
          throw new Error(
            `batchGetItems failed: ${unprocessed.length} keys remained unprocessed after ${maxRetries} retries`,
          );
        }
        if (attempt > 0) {
          const delay = Math.min(100 * Math.pow(2, attempt) + Math.random() * 50, 5000);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
        const result = await client.send(new BatchGetCommand({
          RequestItems: {
            [this.tableName]: { Keys: unprocessed },
          },
        }));
        results.push(...((result.Responses?.[this.tableName] || []) as T[]));
        unprocessed = result.UnprocessedKeys?.[this.tableName]?.Keys as typeof keys | undefined;
        attempt++;
      }
    }

    return results;
  }

  async batchWriteItems(
    client: DynamoDBDocumentClient,
    items: Array<{ PutRequest?: { Item: any }; DeleteRequest?: { Key: any } }>
  ): Promise<void> {
    if (items.length === 0) return;
    const first = items[0].PutRequest?.Item ?? items[0].DeleteRequest?.Key;
    await this.stamped(client, first?.tenantId, () => this.writeChunks(client, items));
  }

  private async writeChunks(
    client: DynamoDBDocumentClient,
    items: Array<{ PutRequest?: { Item: any }; DeleteRequest?: { Key: any } }>
  ): Promise<void> {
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

        const result = await client.send(new BatchWriteCommand({
          RequestItems: { [this.tableName]: unprocessed },
        }));
        unprocessed = result.UnprocessedItems?.[this.tableName] as typeof items | undefined;
        attempt++;
      }

      if (c < chunks.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
  }

  async transactWrite(
    client: DynamoDBDocumentClient,
    transactItems: TransactWriteCommandInput['TransactItems'],
  ): Promise<void> {
    if (!transactItems || transactItems.length === 0) return;
    const [first] = transactItems;
    const row = first.Put?.Item ?? first.Update?.Key ?? first.Delete?.Key ?? first.ConditionCheck?.Key;
    await this.stamped(client, row?.tenantId, () => client.send(new TransactWriteCommand({ TransactItems: transactItems })));
  }
}
