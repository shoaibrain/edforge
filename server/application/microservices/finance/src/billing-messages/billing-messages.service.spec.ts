import { ConflictException, NotFoundException } from '@nestjs/common';
import { FinanceFlagGuard } from '../common/flags/finance-flag.guard';
import { billingMessageStatusQuerySchema, sendBillingMessagesSchema } from './billing-messages.controller';
import { BillingMessagesService, type BillingMessageEntity } from './billing-messages.service';
import { BillingMessagesClient } from './billing-messages.client';
import { BillingMessagesController } from './billing-messages.controller';
import { billingMessageId, channelState, peopleStatus, type SendDelivery } from './billing-message-state';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const STUDENT = '55555555-0000-4000-8000-000000000001';
const G1 = 'guardian:44444444-0000-4000-8000-000000000001';
const G2 = 'guardian:44444444-0000-4000-8000-000000000002';
const NOW = new Date('2026-12-23T09:15:00.000Z');
const context = { tenantId: TENANT, userId: 'staff-1', jwtToken: 't', email: '', role: 'Accountant', schoolRole: 'Accountant' } as never;
const as = (schoolRole: string) => ({ tenantId: TENANT, userId: 'staff-1', jwtToken: 't', email: '', role: 'Staff', schoolRole }) as never;

function build(rows: Record<string, any> = {}) {
  const store = new Map<string, any>(Object.entries(rows));
  const ddb: any = {
    getClient: jest.fn(async () => ({})),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => store.get(key) ?? null),
    putItem: jest.fn(async (_c: unknown, item: any, cond?: string) => {
      if (cond && store.has(item.entityKey)) throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
      store.set(item.entityKey, item);
    }),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: [...store.values()].filter((r) => r.entityKey?.startsWith(prefix)), hasMore: false })),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string, u: string, v: any, _cond: string, names: Record<string, string> = {}) => {
      const row = store.get(key);
      const want = v[':p'] ?? v[':nd'];
      if (!row || row.delivery !== want) throw new ConflictException('modified');
      const [setPart, removePart] = u.replace(/^SET /, '').split(' REMOVE ');
      for (const pair of setPart.split(', ')) {
        const [lhs, rhs] = pair.split(' = ');
        row[names[lhs] ?? lhs] = v[rhs];
      }
      for (const k of removePart ? removePart.split(', ') : []) delete row[names[k] ?? k];
      return { ...row };
    }),
  };
  const identity: any = { getTenantTimezone: jest.fn(async () => 'Asia/Kathmandu') };
  const atSend: any[] = [];
  const messaging: any = {
    send: jest.fn(async (req: { schoolId: string; kind: string; documentId: string; messageId: string }) => (atSend.push(structuredClone(store.get(`BILLING_MSG#${req.schoolId}#${req.kind}#${req.documentId}#${req.messageId}`))), { status: 'queued', sendIds: ['a'.repeat(32), 'b'.repeat(32)], reach: { inApp: 2, push: 2, whatsapp: 0 }, recipients: [{ party: G1, name: 'Sarah Carter' }, { party: G2, name: 'Tom Carter' }] })),
    delivery: jest.fn(async () => new Map()),
  };
  return { svc: new BillingMessagesService(ddb, identity, messaging), ddb, messaging, store, atSend, identity };
}

const invoice = (over: Record<string, any> = {}) => ({
  [`INVOICE#${SCHOOL}#inv-1`]: { entityKey: `INVOICE#${SCHOOL}#inv-1`, invoiceId: 'inv-1', schoolId: SCHOOL, studentId: STUDENT, invoiceNumber: 'INV-0042', status: 'issued', amountDue: 7500.5, currency: 'NPR', dueDate: '2026-12-31', ...over },
});
const payment = (over: Record<string, any> = {}) => ({
  [`PAYMENT#${SCHOOL}#pay-1`]: { entityKey: `PAYMENT#${SCHOOL}#pay-1`, paymentId: 'pay-1', schoolId: SCHOOL, studentId: STUDENT, receiptNumber: 'R-0042', status: 'completed', amount: 1200, currency: 'NPR', paidAt: '2026-12-22T20:00:00.000Z', ...over },
});

describe('request shapes', () => {
  it('send takes 1 to 50 documents and an idempotency key', () => {
    expect(sendBillingMessagesSchema.safeParse({ items: [{ kind: 'receipt', id: 'pay-1' }], idempotencyKey: 'send-2026-12-23' }).success).toBe(true);
    expect(sendBillingMessagesSchema.safeParse({ items: [], idempotencyKey: 'send-2026-12-23' }).success).toBe(false);
    expect(sendBillingMessagesSchema.safeParse({ items: [{ kind: 'statement', id: 'x' }], idempotencyKey: 'send-2026-12-23' }).success).toBe(false);
    expect(sendBillingMessagesSchema.safeParse({ items: [{ kind: 'receipt', id: 'pay-1' }], idempotencyKey: 'short' }).success).toBe(false);
    expect(sendBillingMessagesSchema.safeParse({ items: Array.from({ length: 51 }, (_, i) => ({ kind: 'receipt', id: `p${i}` })), idempotencyKey: 'send-2026-12-23' }).success).toBe(false);
  });

  it('status reads one kind and 1 to 50 ids', () => {
    expect(billingMessageStatusQuerySchema.parse({ kind: 'receipt', ids: 'a,b,a' }).ids).toEqual(['a', 'b']);
    expect(billingMessageStatusQuerySchema.safeParse({ kind: 'receipt', ids: '' }).success).toBe(false);
    expect(billingMessageStatusQuerySchema.safeParse({ ids: 'a' }).success).toBe(false);
  });
});

describe('channel and person states never claim more than was recorded', () => {
  const at = '2026-12-23T09:16:00.000Z';
  it('maps each channel outcome', () => {
    expect(channelState('in_app', { status: 'sent', at })).toEqual({ state: 'delivered', at });
    expect(channelState('in_app', { status: 'sent', at, readAt: '2026-12-23T10:00:00.000Z' })).toEqual({ state: 'read', at: '2026-12-23T10:00:00.000Z' });
    expect(channelState('push', { status: 'sent', at })).toEqual({ state: 'delivered', at });
    expect(channelState('push', { status: 'skipped', at, reason: 'quiet_hours' })).toEqual({ state: 'not_sent', at, reason: 'quiet_hours' });
    expect(channelState('push', { status: 'failed', at, reason: 'gone' })).toEqual({ state: 'failed', at, reason: 'gone' });
    expect(channelState('whatsapp', { status: 'sent', at, reason: 'queued_for_staff' })).toEqual({ state: 'queued', at });
    expect(channelState('whatsapp', { status: 'sent', at, staff: { status: 'opened', at: 'x' } })).toEqual({ state: 'sent', at: 'x' });
    expect(channelState('whatsapp', { status: 'sent', at, staff: { status: 'skipped', at: 'x' } })).toEqual({ state: 'not_sent', at: 'x', reason: 'skipped_by_staff' });
  });

  it('a person is the best of their channels across sends; no record yet is queued', () => {
    const sends: SendDelivery[] = [
      { sendId: 'in', found: true, people: [{ party: G1, claimedAt: at, outcomes: { in_app: { status: 'sent', at, readAt: '2026-12-23T10:00:00.000Z' } } }] },
      { sendId: 'push', found: true, people: [{ party: G1, claimedAt: at, outcomes: { push: { status: 'skipped', at, reason: 'push_off' } } }] },
    ];
    const [sarah, tom] = peopleStatus([{ party: G1, name: 'Sarah' }, { party: G2, name: 'Tom' }], sends, NOW.toISOString());
    expect(sarah).toEqual({ name: 'Sarah', state: 'read', at: '2026-12-23T10:00:00.000Z', channels: { inApp: { state: 'read', at: '2026-12-23T10:00:00.000Z' }, push: { state: 'not_sent', at, reason: 'push_off' } } });
    expect(tom).toEqual({ name: 'Tom', state: 'queued', at: NOW.toISOString(), channels: {} });
  });
});

describe('BillingMessagesService.send', () => {
  it('refuses the vice principal and anyone not admitted as a sender, reading and sending nothing', async () => {
    for (const role of ['VicePrincipal', '']) {
      const { svc, ddb, messaging, identity } = build({ ...payment(), ...invoice() });
      await expect(svc.send(SCHOOL, [{ kind: 'receipt', id: 'pay-1' }], 'send-2026-12-23', as(role), NOW))
        .rejects.toMatchObject({ status: 403, response: { code: 'BILLING_MESSAGE_NOT_ALLOWED' } });
      expect(ddb.getClient).not.toHaveBeenCalled();
      expect(ddb.getItem).not.toHaveBeenCalled();
      expect(ddb.putItem).not.toHaveBeenCalled();
      expect(identity.getTenantTimezone).not.toHaveBeenCalled();
      expect(messaging.send).not.toHaveBeenCalled();
    }
  });

  it('lets the principal, an accountant and an admin send', async () => {
    for (const role of ['Principal', 'Accountant', 'TenantAdmin']) {
      const { svc } = build(payment());
      expect((await svc.send(SCHOOL, [{ kind: 'receipt', id: 'pay-1' }], 'send-2026-12-23', as(role), NOW)).results[0].status).toBe('sent');
    }
  });

  it('records the receipt with its ledger figures first, then asks messaging by id only', async () => {
    const { svc, messaging, store, atSend } = build(payment());
    const { results } = await svc.send(SCHOOL, [{ kind: 'receipt', id: 'pay-1' }], 'send-2026-12-23', context, NOW);
    const messageId = billingMessageId(TENANT, SCHOOL, 'receipt', 'pay-1', 'send-2026-12-23');
    expect(results).toEqual([{ kind: 'receipt', id: 'pay-1', status: 'sent', messageId, sentAt: NOW.toISOString(), sentBy: 'staff-1', reach: { inApp: 2, push: 2, whatsapp: 0 } }]);
    expect(messaging.send.mock.calls[0][0]).toEqual({ schoolId: SCHOOL, studentId: STUDENT, kind: 'receipt', documentId: 'pay-1', messageId });
    expect(atSend[0]).toMatchObject({ delivery: 'pending', number: 'R-0042', amountPaisa: 120000, currency: 'NPR', paidOn: '2026-12-23' });
    const record = store.get(`BILLING_MSG#${SCHOOL}#receipt#pay-1#${messageId}`) as BillingMessageEntity;
    expect(record).toMatchObject({ delivery: 'queued', sendIds: ['a'.repeat(32), 'b'.repeat(32)], recipients: [{ party: G1, name: 'Sarah Carter' }, { party: G2, name: 'Tom Carter' }] });
  });

  it('a repeat of a send left pending asks messaging again and sends nothing new', async () => {
    const { svc, messaging, store } = build(payment());
    messaging.send.mockRejectedValueOnce(new Error('lost'));
    await expect(svc.send(SCHOOL, [{ kind: 'receipt', id: 'pay-1' }], 'send-2026-12-23', context, NOW)).rejects.toThrow('lost');
    const messageId = billingMessageId(TENANT, SCHOOL, 'receipt', 'pay-1', 'send-2026-12-23');
    expect(store.get(`BILLING_MSG#${SCHOOL}#receipt#pay-1#${messageId}`).delivery).toBe('pending');
    const again = await svc.send(SCHOOL, [{ kind: 'receipt', id: 'pay-1' }], 'send-2026-12-23', context, NOW);
    expect(again.results[0]).toMatchObject({ status: 'sent', messageId });
    expect(store.get(`BILLING_MSG#${SCHOOL}#receipt#pay-1#${messageId}`).delivery).toBe('queued');
  });

  it('the same key never sends twice; a new key sends again', async () => {
    const { svc, messaging } = build(payment());
    await svc.send(SCHOOL, [{ kind: 'receipt', id: 'pay-1' }], 'send-2026-12-23', context, NOW);
    const again = await svc.send(SCHOOL, [{ kind: 'receipt', id: 'pay-1' }, { kind: 'receipt', id: 'pay-1' }], 'send-2026-12-23', context, NOW);
    expect(again.results).toHaveLength(1);
    expect(again.results[0].status).toBe('already_sent');
    expect(messaging.send).toHaveBeenCalledTimes(1);
    expect((await svc.send(SCHOOL, [{ kind: 'receipt', id: 'pay-1' }], 'resend-2026-12-24', context, NOW)).results[0].status).toBe('sent');
  });

  it('an invoice sends its amount due in exact paisa and due date', async () => {
    const { svc, messaging } = build(invoice());
    expect((await svc.send(SCHOOL, [{ kind: 'invoice', id: 'inv-1' }], 'send-2026-12-23', context, NOW)).results[0].status).toBe('sent');
    const messageId = billingMessageId(TENANT, SCHOOL, 'invoice', 'inv-1', 'send-2026-12-23');
    expect(await svc.forDelivery(SCHOOL, 'invoice', 'inv-1', messageId, context).catch((e) => e.status)).toBe(404);
    expect(messaging.send.mock.calls[0][0]).toEqual({ schoolId: SCHOOL, studentId: STUDENT, kind: 'invoice', documentId: 'inv-1', messageId });
  });

  it('messaging reads the invoice\'s amount due in exact paisa and due date from the pending record', async () => {
    const { svc, messaging } = build(invoice());
    const messageId = billingMessageId(TENANT, SCHOOL, 'invoice', 'inv-1', 'send-2026-12-23');
    let read: unknown;
    messaging.send.mockImplementationOnce(async () => { read = await svc.forDelivery(SCHOOL, 'invoice', 'inv-1', messageId, context); return { status: 'messaging_off' }; });
    await svc.send(SCHOOL, [{ kind: 'invoice', id: 'inv-1' }], 'send-2026-12-23', context, NOW);
    expect(read).toEqual({ messageId, kind: 'invoice', documentId: 'inv-1', studentId: STUDENT, number: 'INV-0042', amountPaisa: 750050, currency: 'NPR', dueDate: '2026-12-31' });
  });

  it.each([
    [{ status: 'draft' }, 'draft'], [{ status: 'cancelled' }, 'cancelled'], [{ status: 'written_off' }, 'written_off'],
    [{ status: 'paid', amountDue: 0 }, 'paid'],
  ])('an invoice %j is not sendable (%s)', async (over, reason) => {
    const { svc, messaging } = build(invoice(over));
    expect((await svc.send(SCHOOL, [{ kind: 'invoice', id: 'inv-1' }], 'send-2026-12-23', context, NOW)).results[0]).toEqual({ kind: 'invoice', id: 'inv-1', status: 'not_sendable', reason });
    expect(messaging.send).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: 'pending' }, 'not_completed'], [{ status: 'refunded' }, 'not_completed'], [{ receiptNumber: null }, 'no_receipt'], [{ studentId: null }, 'family_payment'],
  ])('a payment %j is not sendable (%s)', async (over, reason) => {
    const { svc } = build(payment(over));
    expect((await svc.send(SCHOOL, [{ kind: 'receipt', id: 'pay-1' }], 'send-2026-12-23', context, NOW)).results[0]).toMatchObject({ status: 'not_sendable', reason });
  });

  it('another school\'s document, or none, is not found', async () => {
    const { svc } = build(payment({ schoolId: 'school-2' }));
    expect((await svc.send(SCHOOL, [{ kind: 'receipt', id: 'pay-1' }, { kind: 'invoice', id: 'nope' }], 'send-2026-12-23', context, NOW)).results.map((r) => r.status)).toEqual(['not_found', 'not_found']);
  });

  it('keeps the record as not delivered, off the status read, when messaging did not take it; the same key can try again', async () => {
    const { svc, messaging, store } = build(payment());
    for (const status of ['messaging_off', 'no_family', 'messaging_unavailable']) {
      messaging.send.mockResolvedValueOnce({ status });
      expect((await svc.send(SCHOOL, [{ kind: 'receipt', id: 'pay-1' }], `key-${status}`, context, NOW)).results[0]).toEqual({ kind: 'receipt', id: 'pay-1', status: 'not_delivered', reason: status });
      expect(store.get(`BILLING_MSG#${SCHOOL}#receipt#pay-1#${billingMessageId(TENANT, SCHOOL, 'receipt', 'pay-1', `key-${status}`)}`)).toMatchObject({ delivery: 'not_delivered', reason: status });
    }
    expect((await svc.status(SCHOOL, 'receipt', ['pay-1'], context)).items[0]).toMatchObject({ state: 'not_sent', messages: [] });
    const retry = await svc.send(SCHOOL, [{ kind: 'receipt', id: 'pay-1' }], 'key-messaging_off', context, NOW);
    expect(retry.results[0]).toMatchObject({ status: 'sent' });
    const row = store.get(`BILLING_MSG#${SCHOOL}#receipt#pay-1#${billingMessageId(TENANT, SCHOOL, 'receipt', 'pay-1', 'key-messaging_off')}`);
    expect(row).toMatchObject({ delivery: 'queued', amountPaisa: 120000 });
    expect(row).not.toHaveProperty('reason');
  });
});

describe('BillingMessagesService.forDelivery (what messaging reads)', () => {
  it('refuses the vice principal before reading anything', async () => {
    const { svc, ddb } = build(payment());
    const messageId = billingMessageId(TENANT, SCHOOL, 'receipt', 'pay-1', 'send-2026-12-23');
    await expect(svc.forDelivery(SCHOOL, 'receipt', 'pay-1', messageId, as('VicePrincipal'))).rejects.toMatchObject({ status: 403, response: { code: 'BILLING_MESSAGE_NOT_ALLOWED' } });
    expect(ddb.getItem).not.toHaveBeenCalled();
  });

  it('answers 404 unless the send is recorded and waiting', async () => {
    const { svc, store } = build(payment());
    const messageId = billingMessageId(TENANT, SCHOOL, 'receipt', 'pay-1', 'send-2026-12-23');
    await expect(svc.forDelivery(SCHOOL, 'receipt', 'pay-1', messageId, context)).rejects.toMatchObject({ status: 404, response: { code: 'BILLING_MESSAGE_NOT_FOUND' } });
    await svc.send(SCHOOL, [{ kind: 'receipt', id: 'pay-1' }], 'send-2026-12-23', context, NOW);
    await expect(svc.forDelivery(SCHOOL, 'receipt', 'pay-1', messageId, context)).rejects.toMatchObject({ status: 404 });
    store.get(`BILLING_MSG#${SCHOOL}#receipt#pay-1#${messageId}`).delivery = 'pending';
    await expect(svc.forDelivery(SCHOOL, 'receipt', 'pay-1', messageId, context)).resolves.toMatchObject({ number: 'R-0042', amountPaisa: 120000 });
  });

  it('the read route refuses ids that are not ones', async () => {
    const { svc } = build(payment());
    const c = new BillingMessagesController(svc);
    const req = { headers: { authorization: 'Bearer t' }, financeSchoolRole: 'Accountant' } as any;
    await expect(c.forDelivery(SCHOOL, 'statement', 'pay-1', 'c'.repeat(32), { tenantId: TENANT, userId: 'u' }, req)).rejects.toMatchObject({ status: 404 });
    await expect(c.forDelivery(SCHOOL, 'receipt', '../x', 'c'.repeat(32), { tenantId: TENANT, userId: 'u' }, req)).rejects.toMatchObject({ status: 404 });
    await expect(c.forDelivery(SCHOOL, 'receipt', 'pay-1', 'nope', { tenantId: TENANT, userId: 'u' }, req)).rejects.toMatchObject({ status: 404 });
  });
});

describe('BillingMessagesClient', () => {
  const req = { schoolId: SCHOOL, studentId: STUDENT, kind: 'receipt' as const, documentId: 'pay-1', messageId: 'c'.repeat(32) };
  it('posts ids only and maps a bare 404 to messaging_off, a coded 404 to messaging_unavailable', async () => {
    const http = { post: jest.fn().mockResolvedValue({ data: { status: 'no_family' } }) };
    expect(await new BillingMessagesClient(http as never).send(req, context)).toEqual({ status: 'no_family' });
    expect(Object.keys(http.post.mock.calls[0][1]).sort()).toEqual(['documentId', 'kind', 'messageId', 'schoolId', 'studentId']);
    const bare = { post: jest.fn().mockRejectedValue(Object.assign(new Error('nf'), { response: { status: 404 } })) };
    expect(await new BillingMessagesClient(bare as never).send(req, context)).toEqual({ status: 'messaging_off' });
    const coded = { post: jest.fn().mockRejectedValue(Object.assign(new Error('nf'), { response: { status: 404, data: { code: 'BILLING_MESSAGE_NOT_FOUND' } } })) };
    expect(await new BillingMessagesClient(coded as never).send(req, context)).toEqual({ status: 'messaging_unavailable' });
  });
});

describe('BillingMessagesService.status', () => {
  const at = '2026-12-23T09:16:00.000Z';
  const record = (messageId: string, sentAt: string, sendIds: string[]): Record<string, BillingMessageEntity> => ({
    [`BILLING_MSG#${SCHOOL}#receipt#pay-1#${messageId}`]: {
      tenantId: TENANT, entityKey: `BILLING_MSG#${SCHOOL}#receipt#pay-1#${messageId}`, entityType: 'BILLING_MSG', schoolId: SCHOOL, kind: 'receipt', documentId: 'pay-1',
      studentId: STUDENT, messageId, sentAt, sentBy: 'staff-1', number: 'R-0042', amountPaisa: 120000, sendIds, recipients: [{ party: G1, name: 'Sarah Carter' }], reach: { inApp: 1, push: 1, whatsapp: 0 }, createdAt: sentAt, updatedAt: sentAt,
    },
  });

  it('the vice principal may read delivery status', async () => {
    const { svc, messaging } = build(record('m1', '2026-12-20T08:00:00.000Z', ['s1']));
    messaging.delivery.mockResolvedValue(new Map<string, SendDelivery>([['s1', { sendId: 's1', found: true, people: [{ party: G1, claimedAt: at, outcomes: { in_app: { status: 'sent', at } } }] }]]));
    const { items: [doc] } = await svc.status(SCHOOL, 'receipt', ['pay-1'], as('VicePrincipal'));
    expect(doc).toMatchObject({ state: 'delivered', deliveryKnown: true });
  });

  it('a document never sent is not_sent with no messages (Receipt not sent)', async () => {
    const { svc, messaging } = build();
    expect(await svc.status(SCHOOL, 'receipt', ['pay-9'], context)).toEqual({ items: [{ kind: 'receipt', id: 'pay-9', state: 'not_sent', deliveryKnown: true, messages: [] }] });
    expect(messaging.delivery).not.toHaveBeenCalled();
  });

  it('reads each message\'s people from the delivery spine, newest first; the document is the best', async () => {
    const { svc, messaging } = build({ ...record('m1', '2026-12-20T08:00:00.000Z', ['s1']), ...record('m2', '2026-12-23T09:15:00.000Z', ['s2', 's3']) });
    messaging.delivery.mockResolvedValue(new Map<string, SendDelivery>([
      ['s1', { sendId: 's1', found: true, people: [{ party: G1, claimedAt: at, outcomes: { in_app: { status: 'sent', at: '2026-12-20T08:00:05.000Z', readAt: '2026-12-20T18:00:00.000Z' } } }] }],
      ['s2', { sendId: 's2', found: true, people: [{ party: G1, claimedAt: at, outcomes: { in_app: { status: 'sent', at } } }] }],
      ['s3', { sendId: 's3', found: false, people: [] }],
    ]));
    const { items: [doc] } = await svc.status(SCHOOL, 'receipt', ['pay-1'], context);
    expect(messaging.delivery).toHaveBeenCalledWith(SCHOOL, ['s1', 's2', 's3'], context);
    expect(doc.messages.map((m) => [m.messageId, m.state])).toEqual([['m2', 'delivered'], ['m1', 'read']]);
    expect(doc).toMatchObject({ state: 'read', at: '2026-12-20T18:00:00.000Z', deliveryKnown: true });
    expect(doc.messages[0].people).toEqual([{ name: 'Sarah Carter', state: 'delivered', at, channels: { inApp: { state: 'delivered', at } } }]);
  });

  it('messaging off or unreachable falls back to sent, flagged deliveryKnown false', async () => {
    const { svc, messaging } = build(record('m1', '2026-12-23T09:15:00.000Z', ['s1']));
    messaging.delivery.mockResolvedValue(undefined);
    const { items: [doc] } = await svc.status(SCHOOL, 'receipt', ['pay-1'], context);
    expect(doc).toMatchObject({ state: 'sent', at: '2026-12-23T09:15:00.000Z', deliveryKnown: false });
    expect(doc.messages[0].people).toEqual([{ name: 'Sarah Carter', state: 'sent', at: '2026-12-23T09:15:00.000Z', channels: {} }]);
  });
});

describe('finDeliveryStatus switch', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  const ctx = (tenantId?: string) => ({ switchToHttp: () => ({ getRequest: () => ({ user: tenantId ? { tenantId } : undefined }) }) }) as never;

  it('404s until on for the tenant', async () => {
    const guard = new (FinanceFlagGuard('finDeliveryStatus'))();
    await expect(guard.canActivate(ctx(TENANT))).rejects.toBeInstanceOf(NotFoundException);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { [`finDeliveryStatus@tenant:${TENANT}`]: 'on' } });
    await expect(guard.canActivate(ctx(TENANT))).resolves.toBe(true);
    await expect(guard.canActivate(ctx('tenant-2'))).rejects.toBeInstanceOf(NotFoundException);
  });
});
