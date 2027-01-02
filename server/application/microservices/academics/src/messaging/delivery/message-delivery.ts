import { Logger } from '@nestjs/common';
import { SQSClient, SendMessageBatchCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import { PutCommand, UpdateCommand, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { newOutboxItem, type OutboxItem } from '@app/common-utils';
import type { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import { loadContactBlock } from '../contact-block';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/**
 * The messaging delivery spine. A send commits ONE outbox item
 * (`MESSAGE_FANOUT`) with its own rows; the item is named on the messaging
 * queue, which has its own event source mapping on the academics worker, so
 * imports on the jobs queue never hold up messages. The fan-out splits the
 * recipients into chunks of `DELIVERY_CHUNK_SIZE`, each its own queue
 * message. Before any channel step for a person the chunk writes that
 * person's delivery marker with a condition that it does not exist yet, so a
 * redelivered chunk or a re-run fan-out skips everyone already handled: a
 * nudge goes out at most once.
 */
export const MESSAGE_FANOUT = 'MESSAGE_FANOUT';
export const MESSAGING_QUEUE_URL_ENV = 'MESSAGING_QUEUE_URL';
export const DELIVERY_CHUNK_SIZE = 25;
/** Keeps the outbox item well under DynamoDB's 400 KB item limit. */
export const MAX_FANOUT_RECIPIENTS = 3000;
/** Delivery markers expire with the messages they record (DynamoDB TTL). */
export const DELIVERY_MARKER_RETENTION_DAYS = 400;

export const DELIVERY_CHANNELS = ['in_app', 'push', 'whatsapp', 'sms'] as const;
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];

/** A party key: `staff:{staffId}`, `guardian:{userId}`, `student:{studentId}`, `office:{schoolId}`, or `family:{studentId}` (a family reached only through the WhatsApp tap queue). */
const PARTY_RE = /^(staff|guardian|student|office|family|user):[0-9a-f-]{36}$/i;
export function isPartyKey(v: unknown): v is string {
  return typeof v === 'string' && PARTY_RE.test(v);
}

export interface FanoutPayload extends Record<string, unknown> {
  schoolId: string;
  /** What is being delivered: a thread message (`conv:{threadId}:{seq}`) or a system send (`send:{sendId}`). */
  sendRef: string;
  recipients: string[];
  channels: DeliveryChannel[];
}

export interface DeliveryChunkMessage {
  version: 1;
  jobType: 'messaging_chunk';
  tenantId: string;
  schoolId: string;
  sendRef: string;
  chunk: number;
  recipients: string[];
  channels: DeliveryChannel[];
}

const SEND_REF_RE = /^(conv|send):[A-Za-z0-9:._-]{1,200}$/;

function isFanoutPayload(p: unknown): p is FanoutPayload {
  const v = p as Partial<FanoutPayload> | null;
  return !!v && typeof v.schoolId === 'string' && !!v.schoolId && typeof v.sendRef === 'string' && SEND_REF_RE.test(v.sendRef)
    && Array.isArray(v.recipients) && v.recipients.every(isPartyKey)
    && Array.isArray(v.channels) && v.channels.every((c) => (DELIVERY_CHANNELS as readonly string[]).includes(c));
}

export function isDeliveryChunkMessage(m: unknown): m is DeliveryChunkMessage {
  const v = m as Partial<DeliveryChunkMessage> | null;
  return !!v && v.version === 1 && v.jobType === 'messaging_chunk' && typeof v.tenantId === 'string' && !!v.tenantId
    && typeof v.chunk === 'number' && isFanoutPayload({ schoolId: v.schoolId, sendRef: v.sendRef, recipients: v.recipients, channels: v.channels })
    && (v.recipients?.length ?? 0) <= DELIVERY_CHUNK_SIZE;
}

/**
 * The fan-out item for a send, for the caller's transaction. `notBefore` (quiet
 * hours, the WhatsApp wait) puts its first attempt later: the outbox sweep
 * delivers it then, with no scheduler.
 */
export function fanoutItem(
  tenantId: string,
  payload: FanoutPayload,
  now: Date = new Date(),
  notBefore?: Date,
): OutboxItem<FanoutPayload> {
  if (!isFanoutPayload(payload)) throw new Error('malformed fan-out payload');
  const recipients = [...new Set(payload.recipients)];
  if (recipients.length > MAX_FANOUT_RECIPIENTS) throw new Error(`a send reaches at most ${MAX_FANOUT_RECIPIENTS} recipients`);
  const item = newOutboxItem<FanoutPayload>(tenantId, MESSAGE_FANOUT, { ...payload, recipients }, now);
  if (notBefore && notBefore > now) {
    const at = notBefore.toISOString();
    item.nextAttemptAt = at;
    item.gsi15sk = at;
  }
  return item;
}

export function chunksOf(tenantId: string, p: FanoutPayload): DeliveryChunkMessage[] {
  const out: DeliveryChunkMessage[] = [];
  for (let i = 0; i < p.recipients.length; i += DELIVERY_CHUNK_SIZE) {
    out.push({
      version: 1, jobType: 'messaging_chunk', tenantId, schoolId: p.schoolId, sendRef: p.sendRef,
      chunk: i / DELIVERY_CHUNK_SIZE, recipients: p.recipients.slice(i, i + DELIVERY_CHUNK_SIZE), channels: p.channels,
    });
  }
  return out;
}

/** The messaging queue: the fan-out item's dispatch and the chunks. */
export class MessagingQueue {
  private readonly logger = new Logger(MessagingQueue.name);

  constructor(private readonly env: NodeJS.ProcessEnv = process.env, private sqs?: SQSClient) {}

  private url(): string | undefined {
    return this.env[MESSAGING_QUEUE_URL_ENV];
  }

  /** Names a committed fan-out item on the queue. Best-effort: the outbox sweep delivers it if this fails. A deferred item is left to the sweep. */
  async dispatch(item: OutboxItem, now: Date = new Date()): Promise<void> {
    const url = this.url();
    if (!url || Date.parse(item.nextAttemptAt) > now.getTime()) return;
    try {
      this.sqs ??= new SQSClient({});
      await this.sqs.send(new SendMessageCommand({
        QueueUrl: url,
        MessageBody: JSON.stringify({ version: 1, jobType: 'outbox', tenantId: item.tenantId, outboxKey: item.entityKey }),
      }));
    } catch (err: unknown) {
      this.logger.warn({ action: 'messaging.dispatch_failed', error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Sends every chunk; throws when any is refused, so the fan-out item is retried (already-handled people are skipped by their markers). */
  async sendChunks(chunks: DeliveryChunkMessage[]): Promise<void> {
    const url = this.url();
    if (!url) throw new Error(`${MESSAGING_QUEUE_URL_ENV} is not set`);
    this.sqs ??= new SQSClient({});
    for (let i = 0; i < chunks.length; i += 10) {
      const batch = chunks.slice(i, i + 10);
      const res = await this.sqs.send(new SendMessageBatchCommand({
        QueueUrl: url,
        Entries: batch.map((c) => ({ Id: String(c.chunk), MessageBody: JSON.stringify(c) })),
      }));
      if (res.Failed?.length) throw new Error(`messaging queue refused ${res.Failed.length} chunk(s): ${res.Failed.map((f) => f.Code).join(',')}`);
    }
  }
}

/** The fan-out handler: one outbox item becomes its chunks on the queue. */
export class MessageFanout {
  private readonly logger = new Logger(MessageFanout.name);

  constructor(private readonly queue: MessagingQueue) {}

  async handle(item: OutboxItem): Promise<number> {
    if (!isFanoutPayload(item.payload)) {
      this.logger.error({ action: 'messaging.fanout_malformed', outboxKey: item.entityKey });
      return 0;
    }
    const chunks = chunksOf(item.tenantId, item.payload);
    await this.queue.sendChunks(chunks);
    this.logger.log({ action: 'messaging.fanout', sendRef: item.payload.sendRef, recipients: item.payload.recipients.length, chunks: chunks.length });
    return chunks.length;
  }
}

export interface ChannelOutcome {
  status: 'sent' | 'failed' | 'skipped';
  reason?: string;
}

export interface DeliveryTarget {
  tenantId: string;
  schoolId: string;
  sendRef: string;
  party: string;
}

/** One channel's delivery to one person. A throw is recorded as `failed`, never retried. */
export interface ChannelAdapter {
  readonly channel: DeliveryChannel;
  deliver(target: DeliveryTarget): Promise<ChannelOutcome>;
}

export interface DeliveryMarkerEntity {
  tenantId: string;
  entityKey: string;
  entityType: 'MSG_DELIVERY';
  schoolId: string;
  sendRef: string;
  party: string;
  claimedAt: string;
  ttl: number;
  outcomes?: Partial<Record<DeliveryChannel, ChannelOutcome & { at: string }>>;
}

export interface ChunkResult {
  delivered: number;
  skippedAlreadyHandled: number;
}

function conditionFailed(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === 'ConditionalCheckFailedException';
}

/**
 * Runs one chunk. A person whose marker already exists is skipped. A channel
 * with no adapter yet records `skipped` / `channel_unavailable`. A failure to
 * write a marker (anything but the condition) throws, so SQS redelivers the
 * chunk; people already marked are skipped then.
 */
export async function processDeliveryChunk(
  ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'getTableName' | 'query'>,
  msg: DeliveryChunkMessage,
  adapters: Partial<Record<DeliveryChannel, ChannelAdapter>>,
  now: () => Date = () => new Date(),
): Promise<ChunkResult> {
  const client = ddb.getSystemClient();
  const table = ddb.getTableName();
  const result: ChunkResult = { delivered: 0, skippedAlreadyHandled: 0 };
  // A chunk can wait in the queue, so a "no contact" mark set since the send was made counts. Read before any marker: a failure redelivers the chunk.
  const block = msg.recipients.some((p) => p.startsWith('guardian:')) ? await loadContactBlock(ddb, msg.tenantId) : undefined;
  for (const party of msg.recipients) {
    const entityKey = EntityKeyBuilder.messageDelivery(msg.schoolId, msg.sendRef, party);
    const marker: DeliveryMarkerEntity = {
      tenantId: msg.tenantId, entityKey, entityType: 'MSG_DELIVERY',
      schoolId: msg.schoolId, sendRef: msg.sendRef, party, claimedAt: now().toISOString(),
      ttl: Math.floor(now().getTime() / 1000) + DELIVERY_MARKER_RETENTION_DAYS * 86_400,
    };
    try {
      await client.send(new PutCommand({ TableName: table, Item: marker, ConditionExpression: 'attribute_not_exists(entityKey)' }));
    } catch (err) {
      if (conditionFailed(err)) { result.skippedAlreadyHandled++; continue; }
      throw err;
    }
    const outcomes: NonNullable<DeliveryMarkerEntity['outcomes']> = {};
    for (const channel of msg.channels) {
      const adapter = adapters[channel];
      let outcome: ChannelOutcome;
      if (party.startsWith('guardian:') && block?.login(party.slice('guardian:'.length))) {
        outcome = { status: 'skipped', reason: 'contact_restricted' };
      } else if (!adapter) {
        outcome = { status: 'skipped', reason: 'channel_unavailable' };
      } else {
        try {
          outcome = await adapter.deliver({ tenantId: msg.tenantId, schoolId: msg.schoolId, sendRef: msg.sendRef, party });
        } catch (err) {
          outcome = { status: 'failed', reason: err instanceof Error ? err.message.slice(0, 200) : 'error' };
        }
      }
      outcomes[channel] = { ...outcome, at: now().toISOString() };
    }
    // Recording outcomes is best-effort: the marker already stops a second send.
    await client.send(new UpdateCommand({
      TableName: table,
      Key: { tenantId: msg.tenantId, entityKey },
      UpdateExpression: 'SET outcomes = :o',
      ExpressionAttributeValues: { ':o': outcomes },
    })).catch((err: unknown) => {
      new Logger('MessageDelivery').warn({ action: 'messaging.outcome_write_failed', sendRef: msg.sendRef, error: err instanceof Error ? err.message : String(err) });
    });
    result.delivered++;
  }
  return result;
}

/** The fan-out item's Put for a caller's TransactWriteItems. */
export function fanoutTransactPut(tableName: string, item: OutboxItem): TransactItem {
  return { Put: { TableName: tableName, Item: item, ConditionExpression: 'attribute_not_exists(entityKey)' } };
}
