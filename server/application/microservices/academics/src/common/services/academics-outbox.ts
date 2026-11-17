import { Logger } from '@nestjs/common';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import {
  deliverOutboxItem,
  OUTBOX_PENDING_PK,
  type OutboxHandler,
  type OutboxItem,
  type OutboxOutcome,
  type OutboxStore,
} from '@app/common-utils';
import { DynamoDBClientService } from './dynamodb-client.service';
import { ACADEMICS_JOBS_QUEUE_URL_ENV } from '../../students/academics-jobs-dispatcher.service';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/** The jobs-queue message that names an outbox item (CORE-5.B00). */
export interface OutboxDispatchMessage {
  version: 1;
  jobType: 'outbox';
  tenantId: string;
  outboxKey: string;
}

export function isOutboxDispatchMessage(msg: unknown): msg is OutboxDispatchMessage {
  const m = msg as Partial<OutboxDispatchMessage> | null;
  return !!m && m.version === 1 && m.jobType === 'outbox' && typeof m.tenantId === 'string' && !!m.tenantId
    && typeof m.outboxKey === 'string' && m.outboxKey.startsWith('OUTBOX#');
}

const SWEEP_LIMIT = 50;

/**
 * The academics side-effect outbox (CORE-5.B00, DATA-02). A caller adds
 * `transactPut(item)` to the transaction of its primary write and calls
 * `dispatch(item)` after it commits. The worker delivers the item; the
 * scheduled sweep delivers anything a dispatch missed or whose retry is due.
 * Delivery runs on the function's own role (the system client), never on an
 * operator token.
 */
export class AcademicsOutbox {
  private readonly logger = new Logger(AcademicsOutbox.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private sqs?: SQSClient,
  ) {}

  /** The outbox Put for the caller's TransactWriteItems; refuses to overwrite an item. */
  transactPut(item: OutboxItem): TransactItem {
    return { Put: { TableName: this.ddb.getTableName(), Item: item, ConditionExpression: 'attribute_not_exists(entityKey)' } };
  }

  /** Names the committed item on the jobs queue. Best-effort: the sweep delivers it if this fails. */
  async dispatch(item: OutboxItem): Promise<void> {
    const queueUrl = this.env[ACADEMICS_JOBS_QUEUE_URL_ENV];
    if (!queueUrl) return;
    const message: OutboxDispatchMessage = { version: 1, jobType: 'outbox', tenantId: item.tenantId, outboxKey: item.entityKey };
    try {
      this.sqs ??= new SQSClient({});
      await this.sqs.send(new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify(message),
        MessageAttributes: {
          jobType: { DataType: 'String', StringValue: 'outbox' },
          tenantId: { DataType: 'String', StringValue: item.tenantId },
        },
      }));
    } catch (err: unknown) {
      this.logger.warn({ action: 'outbox.dispatch_failed', kind: item.kind, error: err instanceof Error ? err.message : String(err) });
    }
  }

  deliver(message: OutboxDispatchMessage, handlers: Record<string, OutboxHandler>): Promise<OutboxOutcome> {
    return deliverOutboxItem(this.store(), handlers, message.tenantId, message.outboxKey, 'academics');
  }

  /** Delivers every pending item whose next attempt is due, oldest first, up to `limit`. */
  async sweep(handlers: Record<string, OutboxHandler>, now: Date = new Date(), limit = SWEEP_LIMIT): Promise<Record<OutboxOutcome, number>> {
    const counts: Record<OutboxOutcome, number> = { delivered: 0, 'already-done': 0, retry: 0, dead: 0, unknown: 0 };
    const result = await this.ddb.getSystemClient().send(new QueryCommand({
      TableName: this.ddb.getTableName(),
      IndexName: 'GSI15',
      KeyConditionExpression: 'gsi15pk = :pk AND gsi15sk <= :now',
      ExpressionAttributeValues: { ':pk': OUTBOX_PENDING_PK, ':now': now.toISOString() },
      Limit: limit,
    }));
    for (const item of (result.Items ?? []) as OutboxItem[]) {
      counts[await deliverOutboxItem(this.store(), handlers, item.tenantId, item.entityKey, 'academics', () => now)]++;
    }
    return counts;
  }

  private store(): OutboxStore {
    const client = this.ddb.getSystemClient();
    return {
      get: (tenantId, key) => this.ddb.getItem<OutboxItem>(client, tenantId, key),
      markDelivered: async (item, at) => {
        await this.ddb.updateItem(client, item.tenantId, item.entityKey,
          'SET #status = :s, deliveredAt = :at REMOVE gsi15pk, gsi15sk', { ':s': 'delivered', ':at': at }, undefined, { '#status': 'status' });
      },
      markRetry: async (item, attempts, nextAttemptAt, error) => {
        await this.ddb.updateItem(client, item.tenantId, item.entityKey,
          'SET attempts = :a, nextAttemptAt = :n, gsi15sk = :n, lastError = :e', { ':a': attempts, ':n': nextAttemptAt, ':e': error.slice(0, 500) });
      },
      markDead: async (item, attempts, at, error) => {
        await this.ddb.updateItem(client, item.tenantId, item.entityKey,
          'SET #status = :s, attempts = :a, deadAt = :at, lastError = :e REMOVE gsi15pk, gsi15sk',
          { ':s': 'dead', ':a': attempts, ':at': at, ':e': error.slice(0, 500) }, undefined, { '#status': 'status' });
      },
    };
  }
}
