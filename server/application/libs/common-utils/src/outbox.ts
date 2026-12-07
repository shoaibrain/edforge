import { randomUUID } from 'crypto';
import { recordIamFailure } from './iam-metrics';

/**
 * Side-effect outbox (Platform Core 5.B00, DATA-02).
 *
 * A side effect that must not be lost (provision a portal account, notify
 * another service) is written as an `OUTBOX#<id>` item in the same
 * transaction as the primary write, so either both land or neither does.
 * Delivery happens afterwards: a dispatch message names the item, the worker
 * runs its handler, and a periodic sweep re-dispatches anything still due.
 *
 * A pending item is also in the sparse GSI15 (`gsi15pk = PENDING#OUTBOX`,
 * `gsi15sk = nextAttemptAt`), the same index the job janitors use, so the
 * sweep is one Query across tenants. Delivered, dead and cancelled items
 * leave it; only a pending item is ever delivered.
 *
 * Handlers must be idempotent: an item can be delivered twice (a sweep that
 * races a dispatch, or a redelivered message), and a replay after delivery
 * is a no-op here.
 */
export const OUTBOX_PENDING_PK = 'PENDING#OUTBOX';
export const OUTBOX_MAX_ATTEMPTS = 6;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 60 * 60_000;

export type OutboxStatus = 'pending' | 'delivered' | 'dead' | 'cancelled';

export interface OutboxItem<P extends Record<string, unknown> = Record<string, unknown>> {
  tenantId: string;
  entityKey: string;
  entityType: 'OUTBOX';
  outboxId: string;
  kind: string;
  payload: P;
  status: OutboxStatus;
  attempts: number;
  createdAt: string;
  nextAttemptAt: string;
  lastError?: string;
  deliveredAt?: string;
  deadAt?: string;
  cancelledAt?: string;
  gsi15pk?: string;
  gsi15sk?: string;
}

export function newOutboxItem<P extends Record<string, unknown>>(
  tenantId: string,
  kind: string,
  payload: P,
  now: Date = new Date(),
  outboxId: string = randomUUID(),
): OutboxItem<P> {
  const at = now.toISOString();
  return {
    tenantId,
    entityKey: `OUTBOX#${outboxId}`,
    entityType: 'OUTBOX',
    outboxId,
    kind,
    payload,
    status: 'pending',
    attempts: 0,
    createdAt: at,
    nextAttemptAt: at,
    gsi15pk: OUTBOX_PENDING_PK,
    gsi15sk: at,
  };
}

/** Wait before attempt `attempts + 1`: 30 s, 1 min, 2 min, … capped at an hour. */
export function outboxBackoffMs(attempts: number): number {
  return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

/** The writes delivery needs; the store keeps GSI15 in step with the status. */
export interface OutboxStore {
  get(tenantId: string, entityKey: string): Promise<OutboxItem | null>;
  markDelivered(item: OutboxItem, at: string): Promise<void>;
  markRetry(item: OutboxItem, attempts: number, nextAttemptAt: string, error: string): Promise<void>;
  markDead(item: OutboxItem, attempts: number, at: string, error: string): Promise<void>;
}

export type OutboxHandler = (item: OutboxItem) => Promise<void>;
export type OutboxOutcome = 'delivered' | 'already-done' | 'retry' | 'dead' | 'unknown';

/**
 * Delivers one item: runs its handler; on success marks it delivered and
 * records how old it was (`OutboxAgeSeconds`); on failure schedules the next
 * attempt with backoff, and after `OUTBOX_MAX_ATTEMPTS` keeps it as a dead
 * record (`OutboxDeadLettered`). A missing item is `unknown`; one already
 * delivered or dead is `already-done`. An item with no handler fails like
 * any other, so it is retried (a newer deployment may handle it) and then
 * dead-lettered rather than silently dropped.
 */
export async function deliverOutboxItem(
  store: OutboxStore,
  handlers: Record<string, OutboxHandler>,
  tenantId: string,
  entityKey: string,
  service: string,
  now: () => Date = () => new Date(),
): Promise<OutboxOutcome> {
  const item = await store.get(tenantId, entityKey);
  if (!item) return 'unknown';
  if (item.status !== 'pending') return 'already-done';
  try {
    const handler = handlers[item.kind];
    if (!handler) throw new Error(`no outbox handler for ${item.kind}`);
    await handler(item);
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : String(err);
    const attempts = item.attempts + 1;
    const at = now();
    if (attempts >= OUTBOX_MAX_ATTEMPTS) {
      await store.markDead(item, attempts, at.toISOString(), error);
      recordIamFailure('OutboxDeadLettered', service, { Kind: item.kind });
      return 'dead';
    }
    await store.markRetry(item, attempts, new Date(at.getTime() + outboxBackoffMs(attempts)).toISOString(), error);
    return 'retry';
  }
  const at = now();
  await store.markDelivered(item, at.toISOString());
  recordOutboxAge(service, item.kind, (at.getTime() - Date.parse(item.createdAt)) / 1000);
  return 'delivered';
}

/**
 * CORE-10.B03 — `OutboxOverdueSeconds` (dimension `Service`): how long past
 * its next attempt the most overdue item of a sweep is, 0 when none is due.
 * A failing item is rescheduled with backoff, so this grows only when items
 * are not being picked up at all.
 */
export function recordOutboxOverdue(service: string, due: ReadonlyArray<Pick<OutboxItem, 'nextAttemptAt'>>, now: Date): void {
  const oldest = due.reduce<number | undefined>((min, item) => {
    const t = Date.parse(item.nextAttemptAt);
    return Number.isFinite(t) && (min === undefined || t < min) ? t : min;
  }, undefined);
  const seconds = oldest === undefined ? 0 : Math.max(0, (now.getTime() - oldest) / 1000);
  try {
    process.stdout.write(`${JSON.stringify({
      _aws: {
        Timestamp: now.getTime(),
        CloudWatchMetrics: [{ Namespace: 'EdForge/Core', Dimensions: [['Service']], Metrics: [{ Name: 'OutboxOverdueSeconds', Unit: 'Seconds' }] }],
      },
      Service: service,
      OutboxOverdueSeconds: seconds,
    })}\n`);
  } catch {
    // A metric must never fail the sweep.
  }
}

/** `OutboxAgeSeconds` as an EMF value metric: how long the item waited before delivery. */
function recordOutboxAge(service: string, kind: string, seconds: number): void {
  try {
    process.stdout.write(`${JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [{ Namespace: 'EdForge/Core', Dimensions: [['Service', 'Kind']], Metrics: [{ Name: 'OutboxAgeSeconds', Unit: 'Seconds' }] }],
      },
      Service: service,
      Kind: kind,
      OutboxAgeSeconds: Math.max(0, seconds),
    })}\n`);
  } catch {
    // A metric must never fail delivery.
  }
}

/** The table calls an outbox store makes; both services' DynamoDB clients provide them. */
export interface OutboxTableOps<C> {
  getItem<T>(client: C, tenantId: string, entityKey: string): Promise<T | null>;
  updateItem(client: C, tenantId: string, entityKey: string, expr: string, values: Record<string, unknown>, condition?: string, names?: Record<string, string>): Promise<unknown>;
}

/** An `OutboxStore` over a service table: the status and GSI15 move together. */
export function tableOutboxStore<C>(ops: OutboxTableOps<C>, client: C): OutboxStore {
  return {
    get: (tenantId, key) => ops.getItem<OutboxItem>(client, tenantId, key),
    markDelivered: async (item, at) => {
      await ops.updateItem(client, item.tenantId, item.entityKey,
        'SET #status = :s, deliveredAt = :at REMOVE gsi15pk, gsi15sk', { ':s': 'delivered', ':at': at }, undefined, { '#status': 'status' });
    },
    markRetry: async (item, attempts, nextAttemptAt, error) => {
      await ops.updateItem(client, item.tenantId, item.entityKey,
        'SET attempts = :a, nextAttemptAt = :n, gsi15sk = :n, lastError = :e', { ':a': attempts, ':n': nextAttemptAt, ':e': error.slice(0, 500) });
    },
    markDead: async (item, attempts, at, error) => {
      await ops.updateItem(client, item.tenantId, item.entityKey,
        'SET #status = :s, attempts = :a, deadAt = :at, lastError = :e REMOVE gsi15pk, gsi15sk',
        { ':s': 'dead', ':a': attempts, ':at': at, ':e': error.slice(0, 500) }, undefined, { '#status': 'status' });
    },
  };
}

/** The GSI15 query for pending items whose next attempt is due, oldest first. */
export function dueOutboxQuery(tableName: string, now: Date, limit: number) {
  return {
    TableName: tableName,
    IndexName: 'GSI15',
    KeyConditionExpression: 'gsi15pk = :pk AND gsi15sk <= :now',
    ExpressionAttributeValues: { ':pk': OUTBOX_PENDING_PK, ':now': now.toISOString() },
    Limit: limit,
  };
}
