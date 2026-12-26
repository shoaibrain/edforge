/**
 * #1798 slice 1 — the messaging delivery spine: one fan-out item per send,
 * chunks of 25 on the messaging queue, a conditional marker per person so a
 * retry reaches nobody twice, and channel failures recorded, not retried.
 */
import { SendMessageBatchCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import { OUTBOX_PENDING_PK } from '@app/common-utils';
import {
  DELIVERY_CHUNK_SIZE, MAX_FANOUT_RECIPIENTS, MESSAGE_FANOUT, MessageFanout, MessagingQueue,
  chunksOf, fanoutItem, fanoutTransactPut, isDeliveryChunkMessage, processDeliveryChunk, type DeliveryChunkMessage,
} from './message-delivery';

const SCHOOL = '33333333-0000-4000-8000-000000000001';
const G = (n: number) => `guardian:44444444-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = new Date('2026-12-17T10:00:00.000Z');
const payload = (n: number, over: Record<string, unknown> = {}) => ({
  schoolId: SCHOOL, sendRef: 'send:s1', recipients: Array.from({ length: n }, (_, i) => G(i)), channels: ['push' as const], ...over,
});

function fakeSqs(failed: Array<{ Id: string; Code: string }> = []) {
  const sent: unknown[] = [];
  const sqs = { send: jest.fn(async (cmd: unknown) => { sent.push(cmd); return cmd instanceof SendMessageBatchCommand ? { Failed: failed } : {}; }) };
  return { sqs, sent };
}

function fakeTable(opts: { failPutFor?: string; failUpdate?: boolean; students?: Array<Record<string, unknown>>; failStudents?: boolean } = {}) {
  const rows = new Map<string, Record<string, any>>();
  const client = {
    send: jest.fn(async (cmd: { input?: Record<string, any>; params?: Record<string, any> }) => {
      const i = (cmd.input ?? cmd.params)!;
      if (i.Item) {
        if (opts.failPutFor && i.Item.party === opts.failPutFor) throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
        if (rows.has(i.Item.entityKey)) throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
        rows.set(i.Item.entityKey, { ...i.Item });
        return {};
      }
      if (opts.failUpdate) throw new Error('update failed');
      Object.assign(rows.get(i.Key.entityKey)!, { outcomes: i.ExpressionAttributeValues[':o'] });
      return {};
    }),
  };
  const query = jest.fn(async () => {
    if (opts.failStudents) throw new Error('students unreadable');
    return { items: opts.students ?? [] };
  });
  return { ddb: { getSystemClient: () => client, getTableName: () => 't', query } as never, rows, client };
}

const chunk = (recipients: string[], over: Partial<DeliveryChunkMessage> = {}): DeliveryChunkMessage => ({
  version: 1, jobType: 'messaging_chunk', tenantId: 'tenant-1', schoolId: SCHOOL, sendRef: 'send:s1', chunk: 0, recipients, channels: ['push'], ...over,
});

describe('fanoutItem', () => {
  it('is one outbox item of kind MESSAGE_FANOUT, recipients deduplicated', () => {
    const item = fanoutItem('tenant-1', payload(2, { recipients: [G(1), G(1), G(2)] }), NOW);
    expect(item).toMatchObject({ kind: MESSAGE_FANOUT, status: 'pending', gsi15pk: OUTBOX_PENDING_PK, nextAttemptAt: NOW.toISOString() });
    expect(item.payload.recipients).toEqual([G(1), G(2)]);
  });

  it('a later notBefore defers the first attempt to the sweep', () => {
    const later = new Date('2026-12-17T14:00:00.000Z');
    const item = fanoutItem('tenant-1', payload(1), NOW, later);
    expect(item.nextAttemptAt).toBe(later.toISOString());
    expect(item.gsi15sk).toBe(later.toISOString());
    expect(fanoutItem('tenant-1', payload(1), NOW, new Date('2026-12-17T09:00:00.000Z')).nextAttemptAt).toBe(NOW.toISOString());
  });

  it('refuses a malformed payload and more than the recipient cap', () => {
    expect(() => fanoutItem('tenant-1', payload(1, { recipients: ['guardian:not-a-uuid'] }), NOW)).toThrow('malformed');
    expect(() => fanoutItem('tenant-1', payload(1, { channels: ['email'] }), NOW)).toThrow('malformed');
    expect(() => fanoutItem('tenant-1', payload(1, { sendRef: 'other:x' }), NOW)).toThrow('malformed');
    expect(() => fanoutItem('tenant-1', payload(MAX_FANOUT_RECIPIENTS + 1), NOW)).toThrow(`at most ${MAX_FANOUT_RECIPIENTS}`);
    expect(() => fanoutItem('tenant-1', payload(MAX_FANOUT_RECIPIENTS), NOW)).not.toThrow();
  });

  it('a cap-size item stays well under the DynamoDB item limit', () => {
    expect(Buffer.byteLength(JSON.stringify(fanoutItem('tenant-1', payload(MAX_FANOUT_RECIPIENTS), NOW)))).toBeLessThan(200 * 1024);
  });

  it('commits with a condition so the same item is never written twice', () => {
    const item = fanoutItem('tenant-1', payload(1), NOW);
    expect(fanoutTransactPut('t', item)).toEqual({ Put: { TableName: 't', Item: item, ConditionExpression: 'attribute_not_exists(entityKey)' } });
  });
});

describe('chunksOf', () => {
  it('splits into chunks of 25, numbered, each a valid chunk message', () => {
    const chunks = chunksOf('tenant-1', payload(60));
    expect(chunks.map((c) => c.recipients.length)).toEqual([DELIVERY_CHUNK_SIZE, DELIVERY_CHUNK_SIZE, 10]);
    expect(chunks.map((c) => c.chunk)).toEqual([0, 1, 2]);
    expect(chunks.every(isDeliveryChunkMessage)).toBe(true);
    expect(chunks.flatMap((c) => c.recipients)).toEqual(payload(60).recipients);
  });

  it('a chunk over 25 people, or with a bad party or tenant, is not a chunk message', () => {
    expect(isDeliveryChunkMessage(chunk(Array.from({ length: 26 }, (_, i) => G(i))))).toBe(false);
    expect(isDeliveryChunkMessage(chunk(['nobody']))).toBe(false);
    expect(isDeliveryChunkMessage({ ...chunk([G(1)]), tenantId: '' })).toBe(false);
  });
});

describe('MessagingQueue', () => {
  const env = { MESSAGING_QUEUE_URL: 'https://queue.example/messaging' };

  it('dispatch names the item on the messaging queue; a deferred item, a missing URL or a failed send leaves it to the sweep', async () => {
    const { sqs, sent } = fakeSqs();
    const q = new MessagingQueue(env, sqs as never);
    const item = fanoutItem('tenant-1', payload(1), NOW);
    await q.dispatch(item, NOW);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeInstanceOf(SendMessageCommand);
    expect(JSON.parse((sent[0] as SendMessageCommand).input.MessageBody!)).toEqual({ version: 1, jobType: 'outbox', tenantId: 'tenant-1', outboxKey: item.entityKey });

    await q.dispatch(fanoutItem('tenant-1', payload(1), NOW, new Date('2026-12-17T14:00:00.000Z')), NOW);
    await new MessagingQueue({}, sqs as never).dispatch(item, NOW);
    expect(sent).toHaveLength(1);

    const broken = { send: jest.fn().mockRejectedValue(new Error('down')) };
    await expect(new MessagingQueue(env, broken as never).dispatch(item, NOW)).resolves.toBeUndefined();
  });

  it('sends chunks in batches of 10 and throws on a refused entry or a missing URL', async () => {
    const { sqs, sent } = fakeSqs();
    await new MessagingQueue(env, sqs as never).sendChunks(chunksOf('tenant-1', payload(25 * 11)));
    expect(sent.map((c) => (c as SendMessageBatchCommand).input.Entries!.length)).toEqual([10, 1]);

    const refused = fakeSqs([{ Id: '3', Code: 'InternalError' }]);
    await expect(new MessagingQueue(env, refused.sqs as never).sendChunks(chunksOf('tenant-1', payload(5)))).rejects.toThrow('refused 1');
    await expect(new MessagingQueue({}, sqs as never).sendChunks([])).rejects.toThrow('MESSAGING_QUEUE_URL');
  });
});

describe('MessageFanout', () => {
  it('turns one item into its chunks; a malformed payload is dropped, not retried', async () => {
    const queue = { sendChunks: jest.fn().mockResolvedValue(undefined) };
    const fanout = new MessageFanout(queue as never);
    expect(await fanout.handle(fanoutItem('tenant-1', payload(30), NOW))).toBe(2);
    expect(queue.sendChunks.mock.calls[0][0].map((c: DeliveryChunkMessage) => c.recipients.length)).toEqual([25, 5]);
    const bad = { ...fanoutItem('tenant-1', payload(1), NOW), payload: { schoolId: SCHOOL } };
    expect(await fanout.handle(bad as never)).toBe(0);
    expect(queue.sendChunks).toHaveBeenCalledTimes(1);
  });

  it('a queue failure throws, so the outbox retries the item', async () => {
    const fanout = new MessageFanout({ sendChunks: jest.fn().mockRejectedValue(new Error('refused')) } as never);
    await expect(fanout.handle(fanoutItem('tenant-1', payload(3), NOW))).rejects.toThrow('refused');
  });
});

describe('processDeliveryChunk', () => {
  const clock = () => NOW;

  it('a mark set while the chunk waited in the queue is honoured on every channel, for a sibling record too', async () => {
    const login = (n: number) => G(n).slice('guardian:'.length);
    const { ddb, rows } = fakeTable({ students: [
      { guardians: [{ userId: login(1), email: 'pat@example.test' }] },
      { guardians: [{ email: 'pat@example.test', contactRestricted: true }] },
      { guardians: [{ userId: login(2), email: 'sam@example.test' }] },
    ] });
    const deliver = jest.fn().mockResolvedValue({ status: 'sent' });
    await processDeliveryChunk(ddb, chunk([G(1), G(2)], { channels: ['push', 'whatsapp'] }), { push: { channel: 'push', deliver } }, clock);
    expect(deliver.mock.calls.map((c) => c[0].party)).toEqual([G(2)]);
    const skipped = { status: 'skipped', reason: 'contact_restricted', at: NOW.toISOString() };
    expect(rows.get(`MSG_DELIVERY#${SCHOOL}#send:s1#${G(1)}`)!.outcomes).toEqual({ push: skipped, whatsapp: skipped });
  });

  it('when the marks cannot be read nobody is claimed or reached, so the chunk is redelivered', async () => {
    const { ddb, rows } = fakeTable({ failStudents: true });
    const deliver = jest.fn();
    await expect(processDeliveryChunk(ddb, chunk([G(1)]), { push: { channel: 'push', deliver } }, clock)).rejects.toThrow('students unreadable');
    expect(deliver).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
  });

  it('marks each person before any channel step and records the outcome per channel', async () => {
    const { ddb, rows } = fakeTable();
    const deliver = jest.fn().mockResolvedValue({ status: 'sent' });
    const r = await processDeliveryChunk(ddb, chunk([G(1), G(2)], { channels: ['push', 'whatsapp'] }), { push: { channel: 'push', deliver } }, clock);
    expect(r).toEqual({ delivered: 2, skippedAlreadyHandled: 0 });
    expect(deliver).toHaveBeenCalledWith({ tenantId: 'tenant-1', schoolId: SCHOOL, sendRef: 'send:s1', party: G(1) });
    const row = rows.get(`MSG_DELIVERY#${SCHOOL}#send:s1#${G(1)}`)!;
    expect(row).toMatchObject({ tenantId: 'tenant-1', entityType: 'MSG_DELIVERY', party: G(1) });
    expect(row.outcomes).toEqual({
      push: { status: 'sent', at: NOW.toISOString() },
      whatsapp: { status: 'skipped', reason: 'channel_unavailable', at: NOW.toISOString() },
    });
  });

  it('a redelivered chunk skips everyone already marked: nobody is reached twice', async () => {
    const { ddb } = fakeTable();
    const deliver = jest.fn().mockResolvedValue({ status: 'sent' });
    await processDeliveryChunk(ddb, chunk([G(1)]), { push: { channel: 'push', deliver } }, clock);
    expect(await processDeliveryChunk(ddb, chunk([G(1), G(2)]), { push: { channel: 'push', deliver } }, clock)).toEqual({ delivered: 1, skippedAlreadyHandled: 1 });
    expect(deliver.mock.calls.map((c) => c[0].party)).toEqual([G(1), G(2)]);
  });

  it('an adapter that throws is recorded as failed and the chunk goes on', async () => {
    const { ddb, rows } = fakeTable();
    const deliver = jest.fn().mockRejectedValueOnce(new Error('push service 410')).mockResolvedValue({ status: 'sent' });
    expect(await processDeliveryChunk(ddb, chunk([G(1), G(2)]), { push: { channel: 'push', deliver } }, clock)).toEqual({ delivered: 2, skippedAlreadyHandled: 0 });
    expect(rows.get(`MSG_DELIVERY#${SCHOOL}#send:s1#${G(1)}`)!.outcomes.push).toEqual({ status: 'failed', reason: 'push service 410', at: NOW.toISOString() });
  });

  it('a marker write that fails throws, so SQS redelivers; people marked before it are skipped then', async () => {
    const { ddb, rows } = fakeTable({ failPutFor: G(2) });
    const deliver = jest.fn().mockResolvedValue({ status: 'sent' });
    await expect(processDeliveryChunk(ddb, chunk([G(1), G(2), G(3)]), { push: { channel: 'push', deliver } }, clock)).rejects.toThrow('throttled');
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(rows.size).toBe(1);
  });

  it('a failed outcome write does not fail the chunk: the marker already stops a second send', async () => {
    const { ddb } = fakeTable({ failUpdate: true });
    expect(await processDeliveryChunk(ddb, chunk([G(1)]), {}, clock)).toEqual({ delivered: 1, skippedAlreadyHandled: 0 });
  });
});
