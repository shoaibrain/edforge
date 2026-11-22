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
  /** Every row that carries the flag now, read across all pages with strongly consistent reads. */
  flagged: () => Promise<Array<{ entityKey: string }>>;
  /** Whether a row read by key carries the flag (checks the holder the lock row recorded). */
  holds: (row: Record<string, unknown>) => boolean;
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

const CONTENTION_CODES = new Set(['ConditionalCheckFailed', 'TransactionConflict']);

/**
 * ACAD-QA-2 — a claim lost to another claim: a condition failed, or DynamoDB
 * cancelled the transaction because another one held an item. Any other
 * cancellation reason means the claim cannot succeed on retry, so it is not
 * contention.
 */
function isContention(err: unknown): boolean {
  const e = err as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  if (e?.name !== 'TransactionCanceledException') return false;
  const codes = (e.CancellationReasons ?? []).map((r) => r?.Code ?? 'None').filter((c) => c !== 'None');
  return codes.length > 0 && codes.every((c) => CONTENTION_CODES.has(c));
}

/**
 * ACAD-7.B09 (#1292, #1293, #1295) — make one row the single holder of a flag
 * (default bell schedule, current academic year, default calendar) in one
 * transaction: the lock row's version moves, the target is set and every
 * other flagged row is cleared. Two concurrent claims read the same lock
 * version, so the second one's transaction fails (or is cancelled with a
 * TransactionConflict while the first is in flight) and re-reads; a retry of a
 * claim that already landed converges on the same state. The lock and the
 * flagged rows are read consistently: a claim that reads the lock after the
 * previous one committed must also see that claim's holder, or both stay set.
 */
export async function claimSingleHolder(
  ddb: Pick<DynamoDBClientService, 'getItem' | 'transactWrite' | 'getTableName'>,
  client: DynamoDBDocumentClient,
  tenantId: string,
  opts: ClaimSingleHolderOptions,
): Promise<'claimed' | 'held'> {
  const TableName = ddb.getTableName();
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const lock = await ddb.getItem<HolderRow>(client, tenantId, opts.lockKey, true);
    const others = (await opts.flagged()).filter((r) => r.entityKey !== opts.targetKey);
    const recorded = lock?.holderKey;
    if (recorded && recorded !== opts.targetKey && !others.some((r) => r.entityKey === recorded)) {
      const row = await ddb.getItem<Record<string, unknown>>(client, tenantId, recorded, true);
      if (row && opts.holds(row)) others.push({ entityKey: recorded });
    }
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
      if (!isContention(err)) throw err;
    }
  }
  throw new ConflictException({
    code: 'SINGLE_HOLDER_CONTENDED',
    message: 'Another change to this setting landed at the same time. Retry.',
    meta: { lockKey: opts.lockKey },
  });
}
