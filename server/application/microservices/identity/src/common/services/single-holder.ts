import { ConflictException } from '@nestjs/common';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBClientService } from './dynamodb-client.service';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

interface HolderRow {
  entityKey: string;
  holderKey?: string;
  version: number;
}

export interface ClaimSingleHolderOptions {
  /** The lock row that serialises claims for this flag (e.g. the school's default bell schedule). */
  lockKey: string;
  /** Every row that carries the flag now, read across all pages. */
  flagged: () => Promise<Array<{ entityKey: string }>>;
  /** The row that becomes the holder. */
  targetKey: string;
  /** The write (Put or Update) that sets the flag on the target. */
  setTarget: TransactItem;
  /** Clears the flag on another row. */
  clear: { UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown>; ExpressionAttributeNames?: Record<string, string> };
  /** Claim only when no row holds the flag; otherwise return 'held' without writing. */
  onlyIfNone?: boolean;
}

const MAX_ATTEMPTS = 4;
const MAX_CLEARED = 97;

function isConditionCancel(err: unknown): boolean {
  const e = err as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return e?.name === 'TransactionCanceledException'
    && (e.CancellationReasons ?? []).some((r) => r?.Code === 'ConditionalCheckFailed');
}

/**
 * ACAD-7.B09 (#1292, #1293, #1295) — make one row the single holder of a flag
 * (default bell schedule, current academic year, default calendar) in one
 * transaction: the lock row's version moves, the target is set and every
 * other flagged row is cleared. Two concurrent claims read the same lock
 * version, so the second one's transaction fails and re-reads; a retry of a
 * claim that already landed converges on the same state.
 */
export async function claimSingleHolder(
  ddb: Pick<DynamoDBClientService, 'getItem' | 'transactWrite' | 'getTableName'>,
  client: DynamoDBDocumentClient,
  tenantId: string,
  opts: ClaimSingleHolderOptions,
): Promise<'claimed' | 'held'> {
  const TableName = ddb.getTableName();
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const lock = await ddb.getItem<HolderRow>(client, tenantId, opts.lockKey);
    const others = (await opts.flagged()).filter((r) => r.entityKey !== opts.targetKey);
    if (opts.onlyIfNone && others.length > 0) return 'held';
    if (others.length > MAX_CLEARED) {
      throw new ConflictException({
        code: 'SINGLE_HOLDER_TOO_MANY',
        message: `${others.length} rows carry the flag; clear them before choosing one.`,
        meta: { lockKey: opts.lockKey },
      });
    }
    const items: TransactItem[] = [
      {
        Put: {
          TableName,
          Item: {
            tenantId,
            entityKey: opts.lockKey,
            entityType: 'SINGLE_HOLDER',
            holderKey: opts.targetKey,
            version: (lock?.version ?? 0) + 1,
            updatedAt: new Date().toISOString(),
          },
          ConditionExpression: lock ? 'version = :v' : 'attribute_not_exists(entityKey)',
          ...(lock && { ExpressionAttributeValues: { ':v': lock.version } }),
        },
      },
      opts.setTarget,
      ...others.map((r): TransactItem => ({
        Update: {
          TableName,
          Key: { tenantId, entityKey: r.entityKey },
          UpdateExpression: opts.clear.UpdateExpression,
          ExpressionAttributeValues: opts.clear.ExpressionAttributeValues,
          ...(opts.clear.ExpressionAttributeNames && { ExpressionAttributeNames: opts.clear.ExpressionAttributeNames }),
          ConditionExpression: 'attribute_exists(entityKey)',
        },
      })),
    ];
    try {
      await ddb.transactWrite(client, items);
      return 'claimed';
    } catch (err) {
      if (!isConditionCancel(err)) throw err;
    }
  }
  throw new ConflictException({
    code: 'SINGLE_HOLDER_CONTENDED',
    message: 'Another change to this setting landed at the same time. Retry.',
    meta: { lockKey: opts.lockKey },
  });
}
