/**
 * #1798 slice 3 — system messages: the input rules, the flag gate, one
 * message row and one fan-out item per send, idempotency per source, the
 * in-app inbox row and the inbox read.
 */
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import { MESSAGE_FANOUT, processDeliveryChunk, type DeliveryChunkMessage } from '../delivery/message-delivery';
import {
  SYSTEM_BODY_MAX, SYSTEM_MESSAGE_RETENTION_DAYS, SystemInboxAdapter, SystemMessageError, SystemMessagesService, systemSendId, validateSystemMessage,
  type SystemMessageInput, messageChild
} from './system-messages.service';

const TENANT = 'tenant-1';
const SCHOOL = '33333333-0000-4000-8000-000000000001';
const G = (n: number) => `guardian:44444444-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = new Date('2026-12-17T10:00:00.000Z');
const flags = (mode: string, tenant?: string) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: tenant ? { [`acadSystemMessages@tenant:${tenant}`]: mode } : { acadSystemMessages: mode } });
};
const input = (over: Partial<SystemMessageInput> = {}): SystemMessageInput => ({
  schoolId: SCHOOL, source: 'transport.bus_alert', dedupeKey: 'route-1:2026-12-17:late', category: 'transport',
  recipients: [G(1), G(2)], title: 'Bus 4 is running late', body: 'About 15 minutes late this morning.', link: '/transport/routes/r1', ...over,
});
const code = (fn: () => unknown) => { try { fn(); return 'ok'; } catch (e) { return (e as SystemMessageError).code; } };

function fakeDdb() {
  const rows = new Map<string, Record<string, any>>();
  const ddb: any = {
    getTableName: () => 't',
    getSystemClient: () => client,
    transactWrite: jest.fn(async (_c: unknown, items: Array<{ Put: { Item: Record<string, any> } }>) => {
      if (items.some((i) => rows.has(i.Put.Item.entityKey))) {
        throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }] });
      }
      for (const i of items) rows.set(i.Put.Item.entityKey, { ...i.Put.Item });
    }),
    query: jest.fn(async (_c: unknown, tenantId: string, prefix: string, _f: unknown, _v: unknown, _n: unknown, limit: number) => {
      const items = [...rows.values()].filter((r) => r.tenantId === tenantId && r.entityKey.startsWith(prefix)).sort((a, b) => (a.entityKey < b.entityKey ? -1 : 1));
      return { items: items.slice(0, limit), hasMore: items.length > limit };
    }),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.map((k) => rows.get(k.entityKey)).filter(Boolean)),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string, _e: string, v: Record<string, string>) => {
      const row = rows.get(key);
      if (!row) throw Object.assign(new Error('no'), { name: 'ConditionalCheckFailedException' });
      row.readAt ??= v[':at'];
      return row;
    }),
  };
  const client = {
    send: jest.fn(async (cmd: { input?: Record<string, any>; params?: Record<string, any> }) => {
      const i = (cmd.input ?? cmd.params)!;
      if (i.Item) {
        if (i.ConditionExpression && rows.has(i.Item.entityKey)) throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
        rows.set(i.Item.entityKey, { ...i.Item });
      } else if (i.Key) {
        Object.assign(rows.get(i.Key.entityKey) ?? {}, { outcomes: i.ExpressionAttributeValues[':o'] });
      }
      return {};
    }),
  };
  return { ddb, rows, client };
}

function build() {
  const t = fakeDdb();
  const svc = new SystemMessagesService(t.ddb);
  const dispatch = jest.fn().mockResolvedValue(undefined);
  svc.queue = { dispatch } as never;
  return { svc, dispatch, ...t };
}

afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

describe('validateSystemMessage', () => {
  it('accepts a well-formed message', () => expect(code(() => validateSystemMessage(input()))).toBe('ok'));

  it.each([
    ['SYSTEM_MESSAGE_SOURCE_INVALID', { source: 'Bus' }],
    ['SYSTEM_MESSAGE_DEDUPE_INVALID', { dedupeKey: '' }],
    ['SYSTEM_MESSAGE_CATEGORY_INVALID', { category: 'marketing' as never }],
    ['SYSTEM_MESSAGE_TITLE_INVALID', { title: '  ' }],
    ['SYSTEM_MESSAGE_BODY_INVALID', { body: 'x'.repeat(SYSTEM_BODY_MAX + 1) }],
    ['SYSTEM_MESSAGE_LINK_INVALID', { link: 'https://evil.example/x' }],
    ['SYSTEM_MESSAGE_LINK_INVALID', { link: '//evil.example/x' }],
    ['SYSTEM_MESSAGE_NO_RECIPIENTS', { recipients: [] }],
    ['SYSTEM_MESSAGE_RECIPIENT_INVALID', { recipients: [`office:${SCHOOL}`] }],
    ['SYSTEM_MESSAGE_RECIPIENT_INVALID', { recipients: ['guardian:not-a-uuid'] }],
    ['SYSTEM_MESSAGE_CHANNEL_INVALID', { channels: ['sms' as never] }],
    ['SYSTEM_MESSAGE_CHANNEL_INVALID', { channels: [] }],
    ['SYSTEM_MESSAGE_FAMILY_WHATSAPP_ONLY', { recipients: [`family:${SCHOOL}`], channels: ['in_app', 'whatsapp'] as never }],
    ['SYSTEM_MESSAGE_FAMILY_WHATSAPP_ONLY', { recipients: [`family:${SCHOOL}`] }],
    ['SYSTEM_MESSAGE_TIME_CRITICAL_INVALID', { timeCritical: 'yes' as never }],
    ['SYSTEM_MESSAGE_STALE_AFTER_INVALID', { staleAfter: '2026-12-17T10:30:00Z' as never }],
    ['SYSTEM_MESSAGE_STALE_AFTER_INVALID', { staleAfter: new Date('not a date') }],
  ])('refuses %s', (expected, over) => expect(code(() => validateSystemMessage(input(over)))).toBe(expected));
});

it('accepts a family: recipient on whatsapp alone', () => {
  expect(() => validateSystemMessage(input({ recipients: [`family:${SCHOOL}`], channels: ['whatsapp'] }))).not.toThrow();
});

it('checks the student fields', () => {
  expect(code(() => validateSystemMessage(input({ studentId: 'stu-1', studentFirstName: 'Asha' })))).toBe('ok');
  expect(code(() => validateSystemMessage(input({ studentId: 'STUDENT#x' })))).toBe('SYSTEM_MESSAGE_STUDENT_INVALID');
  expect(code(() => validateSystemMessage(input({ studentFirstName: 'Asha' })))).toBe('SYSTEM_MESSAGE_STUDENT_NAME_INVALID');
  expect(code(() => validateSystemMessage(input({ studentId: 'stu-1', studentFirstName: 'x'.repeat(61) })))).toBe('SYSTEM_MESSAGE_STUDENT_NAME_INVALID');
});

describe('SystemMessagesService.send', () => {
  it('with the flag off writes nothing and says disabled', async () => {
    const { svc, ddb, dispatch } = build();
    flags('off');
    expect(await svc.send({ tenantId: TENANT }, input(), NOW)).toMatchObject({ status: 'disabled', recipients: 0 });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('a sender may keep its message for fewer days, never more than the default', async () => {
    const { svc, rows } = build();
    flags('on', TENANT);
    const short = await svc.send({ tenantId: TENANT }, input({ retentionDays: 90 }), NOW);
    expect(rows.get(`SYS_MSG#${SCHOOL}#${short.sendId}`)!.ttl).toBe(Math.floor(NOW.getTime() / 1000) + 90 * 86_400);
    const long = await svc.send({ tenantId: TENANT }, input({ dedupeKey: 'other', retentionDays: 9999 }), NOW);
    expect(rows.get(`SYS_MSG#${SCHOOL}#${long.sendId}`)!.ttl).toBe(Math.floor(NOW.getTime() / 1000) + SYSTEM_MESSAGE_RETENTION_DAYS * 86_400);
  });

  it('writes one message row and one fan-out item in one transaction, then dispatches', async () => {
    const { svc, ddb, rows, dispatch } = build();
    flags('on', TENANT);
    const r = await svc.send({ tenantId: TENANT }, input({ recipients: [G(1), G(2), G(1)], title: ' Bus 4 is late\u0007 ' }), NOW);
    expect(r).toEqual({ status: 'queued', sendId: systemSendId(TENANT, SCHOOL, 'transport.bus_alert', 'route-1:2026-12-17:late'), recipients: 2 });
    expect(ddb.transactWrite).toHaveBeenCalledTimes(1);
    expect(ddb.transactWrite.mock.calls[0][1]).toHaveLength(2);
    const msg = rows.get(`SYS_MSG#${SCHOOL}#${r.sendId}`)!;
    expect(msg).toMatchObject({ entityType: 'SYS_MSG', title: 'Bus 4 is late', channels: ['in_app'], recipientCount: 2, source: 'transport.bus_alert' });
    expect(msg.ttl).toBe(Math.floor(NOW.getTime() / 1000) + SYSTEM_MESSAGE_RETENTION_DAYS * 86_400);
    const outbox = [...rows.values()].find((x) => x.entityType === 'OUTBOX')!;
    expect(outbox).toMatchObject({ kind: MESSAGE_FANOUT, payload: { schoolId: SCHOOL, sendRef: `send:${r.sendId}`, recipients: [G(1), G(2)], channels: ['in_app'] } });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ entityKey: outbox.entityKey }), NOW);
  });

  it('the same source and dedupeKey sends once; later calls say duplicate', async () => {
    const { svc, ddb } = build();
    flags('on');
    expect((await svc.send({ tenantId: TENANT }, input(), NOW)).status).toBe('queued');
    expect((await svc.send({ tenantId: TENANT }, input({ body: 'changed' }), NOW)).status).toBe('duplicate');
    expect((await svc.send({ tenantId: TENANT }, input({ dedupeKey: 'route-1:2026-12-18:late' }), NOW)).status).toBe('queued');
    expect(ddb.transactWrite).toHaveBeenCalledTimes(3);
  });

  it('a later notBefore is kept on the message and defers the fan-out to the sweep', async () => {
    const { svc, rows } = build();
    flags('on');
    const later = new Date('2026-12-17T14:00:00.000Z');
    const r = await svc.send({ tenantId: TENANT }, input({ notBefore: later }), NOW);
    expect(rows.get(`SYS_MSG#${SCHOOL}#${r.sendId}`)!.notBefore).toBe(later.toISOString());
    expect([...rows.values()].find((x) => x.entityType === 'OUTBOX')!.nextAttemptAt).toBe(later.toISOString());
  });

  describe('how the push treats quiet hours is fixed at send time (#2370)', () => {
    const both = (hold: string) => {
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSystemMessages: 'on', [`acadPushQuietHold@tenant:${TENANT}`]: hold } });
    };
    const sent = async (over: Partial<SystemMessageInput>, hold = 'on', tenant = TENANT) => {
      const { svc, rows } = build();
      both(hold);
      const r = await svc.send({ tenantId: tenant }, input({ channels: ['in_app', 'push'], ...over }), NOW);
      return rows.get(`SYS_MSG#${SCHOOL}#${r.sendId}`)!;
    };

    it('a bus alert is time-critical and goes stale after 30 minutes; the switch, read for the verified tenant, is recorded', async () => {
      expect(await sent({})).toMatchObject({ timeCritical: true, staleAfter: '2026-12-17T10:30:00.000Z', quietHold: true });
    });

    it('a same-day attendance alert is time-critical and goes stale after 6 hours', async () => {
      expect(await sent({ category: 'attendance', source: 'attendance.absence_alert' })).toMatchObject({ timeCritical: true, staleAfter: '2026-12-17T16:00:00.000Z' });
    });

    it('a notice is not time-critical and never goes stale', async () => {
      const msg = await sent({ category: 'notice', source: 'notices.published' });
      expect(msg.timeCritical).toBe(false);
      expect(msg.staleAfter).toBeUndefined();
      expect(msg.quietHold).toBe(true);
    });

    it('the sender may set both explicitly; a deferred send counts its stale time from notBefore', async () => {
      const stale = new Date('2026-12-17T10:05:00.000Z');
      expect(await sent({ category: 'general', source: 'today.nudge', timeCritical: true, staleAfter: stale })).toMatchObject({ timeCritical: true, staleAfter: stale.toISOString() });
      expect((await sent({ timeCritical: false })).staleAfter).toBeUndefined();
      expect((await sent({ notBefore: new Date('2026-12-17T12:00:00.000Z') })).staleAfter).toBe('2026-12-17T12:30:00.000Z');
    });

    it('with the switch off for this tenant, or on only for another, nothing says hold', async () => {
      expect((await sent({}, 'off')).quietHold).toBeUndefined();
      expect((await sent({}, 'on', 'tenant-2')).quietHold).toBeUndefined();
    });

    it('an in-app-only send carries none of it', async () => {
      const msg = await sent({ channels: ['in_app'] });
      expect(msg).not.toHaveProperty('timeCritical');
      expect(msg).not.toHaveProperty('staleAfter');
      expect(msg).not.toHaveProperty('quietHold');
    });
  });

  it('refuses a send without a tenant and passes other errors through', async () => {
    const { svc, ddb } = build();
    flags('on');
    await expect(svc.send({ tenantId: '' }, input(), NOW)).rejects.toMatchObject({ code: 'SYSTEM_MESSAGE_TENANT_REQUIRED' });
    ddb.transactWrite.mockRejectedValueOnce(new Error('throttled'));
    await expect(svc.send({ tenantId: TENANT }, input(), NOW)).rejects.toThrow('throttled');
  });
});

describe('in-app delivery and the inbox', () => {
  it('a chunk writes each person an inbox row; the inbox reads it back newest first; read is idempotent', async () => {
    const { svc, ddb, rows } = build();
    flags('on');
    const first = await svc.send({ tenantId: TENANT }, input(), NOW);
    const second = await svc.send({ tenantId: TENANT }, input({ dedupeKey: 'route-1:2026-12-17:arrived', title: 'Bus 4 arrived' }), NOW);
    let clock = new Date('2026-12-17T10:01:00.000Z');
    const adapter = new SystemInboxAdapter(ddb, () => clock, 0);
    const chunk = (sendId: string): DeliveryChunkMessage => ({ version: 1, jobType: 'messaging_chunk', tenantId: TENANT, schoolId: SCHOOL, sendRef: `send:${sendId}`, chunk: 0, recipients: [G(1), G(2)], channels: ['in_app', 'push'] });
    await processDeliveryChunk(ddb, chunk(first.sendId), { in_app: adapter }, () => clock);
    clock = new Date('2026-12-17T10:05:00.000Z');
    await processDeliveryChunk(ddb, chunk(second.sendId), { in_app: adapter }, () => clock);

    const inbox = await svc.inbox(TENANT, G(1), SCHOOL);
    expect(inbox.items.map((i) => i.title)).toEqual(['Bus 4 arrived', 'Bus 4 is running late']);
    expect(inbox.items[1]).toMatchObject({ category: 'transport', link: '/transport/routes/r1', deliveredAt: '2026-12-17T10:01:00.000Z' });
    expect(inbox.items[1].readAt).toBeUndefined();
    expect((await svc.inbox(TENANT, G(3), SCHOOL)).items).toEqual([]);

    const item = inbox.items[1];
    expect(await svc.markRead(TENANT, G(1), SCHOOL, item.sendId, item.deliveredAt, new Date('2026-12-17T11:00:00.000Z'))).toBe(true);
    expect(await svc.markRead(TENANT, G(1), SCHOOL, item.sendId, item.deliveredAt, new Date('2026-12-17T12:00:00.000Z'))).toBe(true);
    expect((await svc.inbox(TENANT, G(1), SCHOOL)).items[1].readAt).toBe('2026-12-17T11:00:00.000Z');
    expect(await svc.markRead(TENANT, G(3), SCHOOL, item.sendId, item.deliveredAt)).toBe(false);
    expect(await svc.markRead(TENANT, G(1), SCHOOL, 'nope', item.deliveredAt)).toBe(false);

    const marker = rows.get(`MSG_DELIVERY#${SCHOOL}#send:${first.sendId}#${G(1)}`)!;
    expect(marker.outcomes.in_app.status).toBe('sent');
    expect(marker.ttl).toBe(Math.floor(Date.parse('2026-12-17T10:01:00.000Z') / 1000) + 400 * 86_400);
    const inboxRow = [...rows.values()].find((r) => r.entityType === 'SYS_INBOX' && r.sendId === first.sendId && r.party === G(1))!;
    expect(inboxRow.ttl).toBe(Math.floor(Date.parse('2026-12-17T10:01:00.000Z') / 1000) + SYSTEM_MESSAGE_RETENTION_DAYS * 86_400);
    expect(marker.outcomes.push).toMatchObject({ status: 'skipped', reason: 'channel_unavailable' });
  });

  it('copies the first open onto the delivery marker (#2360)', async () => {
    const { svc, ddb, rows } = build();
    flags('on');
    const sent = await svc.send({ tenantId: TENANT }, input(), NOW);
    const clock = new Date('2026-12-17T10:01:00.000Z');
    await processDeliveryChunk(ddb, { version: 1, jobType: 'messaging_chunk', tenantId: TENANT, schoolId: SCHOOL, sendRef: `send:${sent.sendId}`, chunk: 0, recipients: [G(1)], channels: ['in_app'] },
      { in_app: new SystemInboxAdapter(ddb, () => clock, 0) }, () => clock);
    const item = (await svc.inbox(TENANT, G(1), SCHOOL)).items[0];
    const marker = rows.get(`MSG_DELIVERY#${SCHOOL}#send:${sent.sendId}#${G(1)}`)!;
    expect(marker.readAt).toBeUndefined();
    expect(await svc.markRead(TENANT, G(1), SCHOOL, item.sendId, item.deliveredAt, new Date('2026-12-17T11:00:00.000Z'))).toBe(true);
    expect(await svc.markRead(TENANT, G(1), SCHOOL, item.sendId, item.deliveredAt, new Date('2026-12-17T12:00:00.000Z'))).toBe(true);
    expect(marker.readAt).toBe('2026-12-17T11:00:00.000Z');
  });

  it('a read still counts when the marker is missing or its write fails (#2360)', async () => {
    const { svc, ddb, rows } = build();
    flags('on');
    const sent = await svc.send({ tenantId: TENANT }, input(), NOW);
    const at = '2026-12-17T10:01:00.000Z';
    const key = EntityKeyBuilder.systemInbox(G(1), SCHOOL, at, sent.sendId);
    rows.set(key, { tenantId: TENANT, entityKey: key, sendId: sent.sendId });
    expect(await svc.markRead(TENANT, G(1), SCHOOL, sent.sendId, at)).toBe(true);
    ddb.updateItem.mockImplementationOnce(async () => ({})).mockRejectedValueOnce(new Error('throttled'));
    expect(await svc.markRead(TENANT, G(1), SCHOOL, sent.sendId, at)).toBe(true);
  });

  it('keeps the student on the message row and returns it only to a reader linked to that student', async () => {
    const { svc, ddb, rows } = build();
    flags('on');
    const sent = await svc.send({ tenantId: TENANT }, input({ studentId: 'stu-1', studentFirstName: ' Asha ' }), NOW);
    const plain = await svc.send({ tenantId: TENANT }, input({ dedupeKey: 'route-1:near' }), NOW);
    expect(rows.get(`SYS_MSG#${SCHOOL}#${sent.sendId}`)).toMatchObject({ studentId: 'stu-1', studentFirstName: 'Asha' });
    expect(rows.get(`SYS_MSG#${SCHOOL}#${plain.sendId}`)).not.toHaveProperty('studentId');
    const adapter = new SystemInboxAdapter(ddb, () => NOW, 0);
    for (const id of [sent.sendId, plain.sendId]) {
      await processDeliveryChunk(ddb, { version: 1, jobType: 'messaging_chunk', tenantId: TENANT, schoolId: SCHOOL, sendRef: `send:${id}`, chunk: 0, recipients: [G(1)], channels: ['in_app'] }, { in_app: adapter }, () => NOW);
    }
    const about = (items: Array<{ sendId: string }>) => items.find((i) => i.sendId === sent.sendId);
    expect(about((await svc.inbox(TENANT, G(1), SCHOOL, undefined, new Set(['stu-1']))).items)).toMatchObject({ studentId: 'stu-1', studentFirstName: 'Asha' });
    const other = about((await svc.inbox(TENANT, G(1), SCHOOL, undefined, new Set(['stu-2']))).items)!;
    expect(other).not.toHaveProperty('studentId');
    expect(other).not.toHaveProperty('studentFirstName');
    expect(about((await svc.inbox(TENANT, G(1), SCHOOL)).items)).not.toHaveProperty('studentId');
    expect((await svc.inbox(TENANT, G(1), SCHOOL, undefined, new Set(['stu-1']))).items.find((i) => i.sendId === plain.sendId)).not.toHaveProperty('studentId');
  });

  it('a message about a child whose record is closed to this adult is not shown, even one delivered before; other adults and other children are unaffected', async () => {
    const { svc, ddb, rows } = build();
    flags('on');
    const closed = '55555555-0000-4000-8000-000000000001';
    const open = '55555555-0000-4000-8000-000000000002';
    const about = await svc.send({ tenantId: TENANT }, input({ studentId: closed, title: 'About the closed child' }), NOW);
    const other = await svc.send({ tenantId: TENANT }, input({ studentId: open, dedupeKey: 'other', title: 'About a sibling' }), NOW);
    const adapter = new SystemInboxAdapter(ddb, () => NOW, 0);
    for (const s of [about, other]) {
      await processDeliveryChunk(ddb, { version: 1, jobType: 'messaging_chunk', tenantId: TENANT, schoolId: SCHOOL, sendRef: `send:${s.sendId}`, chunk: 0, recipients: [G(1), G(2)], channels: ['in_app'] }, { in_app: adapter }, () => NOW);
    }
    const blocks = [{ guardianId: 'g-1', userId: G(1).slice('guardian:'.length) }];
    rows.set(EntityKeyBuilder.student(closed), { tenantId: TENANT, entityKey: EntityKeyBuilder.student(closed), studentId: closed, guardians: [], recordAccessBlocks: blocks });

    expect((await svc.inbox(TENANT, G(1), SCHOOL)).items.map((i) => i.title)).toEqual(['About a sibling']);
    expect((await svc.inbox(TENANT, G(2), SCHOOL)).items).toHaveLength(2);
  });

  it('an old message holding a merged-away id stays hidden after the surviving record is closed', async () => {
    const { svc, ddb, rows } = build();
    flags('on');
    const gone = '55555555-0000-4000-8000-000000000003';
    const kept = '55555555-0000-4000-8000-000000000004';
    const sent = await svc.send({ tenantId: TENANT }, input({ studentId: gone }), NOW);
    await processDeliveryChunk(ddb, { version: 1, jobType: 'messaging_chunk', tenantId: TENANT, schoolId: SCHOOL, sendRef: `send:${sent.sendId}`, chunk: 0, recipients: [G(1), G(2)], channels: ['in_app'] }, { in_app: new SystemInboxAdapter(ddb, () => NOW, 0) }, () => NOW);
    rows.set(EntityKeyBuilder.student(gone), { tenantId: TENANT, entityKey: EntityKeyBuilder.student(gone), studentId: gone, guardians: [], mergedIntoStudentId: kept });
    rows.set(EntityKeyBuilder.student(kept), { tenantId: TENANT, entityKey: EntityKeyBuilder.student(kept), studentId: kept, guardians: [], recordAccessBlocks: [{ guardianId: 'g-1', userId: G(1).slice('guardian:'.length) }] });

    expect((await svc.inbox(TENANT, G(1), SCHOOL)).items).toEqual([]);
    expect((await svc.inbox(TENANT, G(2), SCHOOL)).items).toHaveLength(1);
  });

  it('refuses a cursor from another inbox', async () => {
    const { svc } = build();
    const foreign = Buffer.from(JSON.stringify({ tenantId: TENANT, entityKey: `SYS_INBOX#${G(2)}#${SCHOOL}#0#x` })).toString('base64');
    await expect(svc.inbox(TENANT, G(1), SCHOOL, foreign)).rejects.toMatchObject({ code: 'SYSTEM_INBOX_CURSOR_INVALID' });
  });

  it('the adapter skips thread messages and retries a failed write before giving up', async () => {
    const { ddb, client } = fakeDdb();
    const adapter = new SystemInboxAdapter(ddb, () => NOW, 0);
    expect(await adapter.deliver({ tenantId: TENANT, schoolId: SCHOOL, sendRef: 'conv:t1:1', party: G(1) })).toEqual({ status: 'skipped', reason: 'not_a_system_message' });
    client.send.mockRejectedValueOnce(new Error('throttled'));
    expect(await adapter.deliver({ tenantId: TENANT, schoolId: SCHOOL, sendRef: 'send:abc', party: G(1) })).toEqual({ status: 'sent' });
    client.send.mockRejectedValue(new Error('down'));
    await expect(adapter.deliver({ tenantId: TENANT, schoolId: SCHOOL, sendRef: 'send:abc', party: G(1) })).rejects.toThrow('down');
  });
});

describe('which child a stored message is about', () => {
  it('uses the stored id, else the one an older link carries', () => {
    expect(messageChild({ studentId: 'stu-1', link: '/incidents/i1?studentId=stu-2' })).toBe('stu-1');
    expect(messageChild({ link: '/incidents/i1?studentId=stu-2' })).toBe('stu-2');
    expect(messageChild({ link: '/health-room/v1?studentId=stu-3' })).toBe('stu-3');
    expect(messageChild({ link: '/transport/students/stu-4/bus' })).toBe('stu-4');
    expect(messageChild({ link: '/notices/n1' })).toBeUndefined();
    expect(messageChild({})).toBeUndefined();
  });
});

describe('a safety alert', () => {
  it('is marked on the stored message, which is what lets its push through', async () => {
    flags('on');
    const { svc, rows } = build();
    const sent = async (over: Partial<SystemMessageInput>) => {
      const r = await svc.send({ tenantId: TENANT }, input({ channels: ['in_app', 'push'], ...over }), NOW);
      return rows.get(EntityKeyBuilder.systemMessage(SCHOOL, r.sendId))!;
    };
    expect(await sent({ safetyAlert: true })).toMatchObject({ safetyAlert: true });
    expect(await sent({ dedupeKey: 'other' })).not.toHaveProperty('safetyAlert');
  });
});
