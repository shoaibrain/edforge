import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  deliverOutboxItem,
  dueOutboxQuery,
  recordOutboxOverdue,
  tableOutboxStore,
  type OutboxHandler,
  type OutboxItem,
  type OutboxOutcome,
} from '@app/common-utils';
import { DynamoDBClientService } from './dynamodb-client.service';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

const SWEEP_LIMIT = 50;

/**
 * CORE-6.B04 — identity's side-effect outbox (the 5.B00 pattern). A caller
 * adds `transactPut(item)` to the transaction of its primary write and calls
 * `deliver` after it commits; an item that fails stays pending with backoff
 * and the scheduled sweep (on the identity jobs function) delivers it when
 * due. Delivery reads and marks items with the function's own role.
 */
export class IdentityOutbox {
  constructor(private readonly ddb: DynamoDBClientService) {}

  transactPut(item: OutboxItem): TransactItem {
    return { Put: { TableName: this.ddb.getTableName(), Item: item, ConditionExpression: 'attribute_not_exists(entityKey)' } };
  }

  deliver(item: Pick<OutboxItem, 'tenantId' | 'entityKey'>, handlers: Record<string, OutboxHandler>): Promise<OutboxOutcome> {
    return deliverOutboxItem(tableOutboxStore(this.ddb, this.ddb.getSystemClient()), handlers, item.tenantId, item.entityKey, 'identity');
  }

  async sweep(handlers: Record<string, OutboxHandler>, now: Date = new Date(), limit = SWEEP_LIMIT): Promise<Record<OutboxOutcome, number>> {
    const counts: Record<OutboxOutcome, number> = { delivered: 0, 'already-done': 0, retry: 0, dead: 0, unknown: 0 };
    const client = this.ddb.getSystemClient();
    const result = await client.send(new QueryCommand(dueOutboxQuery(this.ddb.getTableName(), now, limit)));
    const store = tableOutboxStore(this.ddb, client);
    recordOutboxOverdue('identity', (result.Items ?? []) as OutboxItem[], now);
    for (const item of (result.Items ?? []) as OutboxItem[]) {
      counts[await deliverOutboxItem(store, handlers, item.tenantId, item.entityKey, 'identity', () => now)]++;
    }
    return counts;
  }
}
