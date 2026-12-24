import { ConflictException } from '@nestjs/common';
import { FeeRemindersService } from './fee-reminders.service';
import { billsOf, nextAllowedOn, reminderNoteId } from './fee-reminders';
import { FeeRemindersController, sendFeeRemindersSchema } from './fee-reminders.controller';
import { FeeReminderMessagingClient } from './fee-reminder-messaging';
import { noteToDto } from './promise-state';
import { isLiveNote } from '../common/entities/collection-note.entity';
import { toPaisa } from '../common/utils/money';

const T = 'tenant-a';
const S = '22222222-2222-4222-8222-222222222222';
const STU = '11111111-1111-4111-8111-111111111111';
const STU2 = '33333333-3333-4333-8333-333333333333';
const ctx = { tenantId: T, userId: 'user-accountant', jwtToken: 'j', role: 'Accountant', schoolRole: 'Accountant' } as any;
const NOW = new Date('2083-03-10T04:00:00.000Z');
const TODAY = '2083-03-10';

const condFail = () => Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });

function invoice(n: number, amountDue: number, dueDate: string, over: Record<string, unknown> = {}) {
  return { invoiceId: `inv-${n}`, invoiceNumber: `INV-${String(n).padStart(4, '0')}`, schoolId: S, status: 'issued', amountDue, dueDate, currency: 'USD', ...over };
}

function build(opts: { invoices?: Record<string, unknown[]>; accounts?: string[]; notes?: any[]; delivery?: any } = {}) {
  const store = new Map<string, any>();
  for (const id of opts.accounts ?? [STU, STU2]) store.set(`BILLING_ACCOUNT#${S}#${id}`, { studentId: id, totalPaid: 0 });
  const notes: any[] = [...(opts.notes ?? [])];
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      if (key.startsWith('COLLECTION#')) return notes.find((n) => n.entityKey === key) ?? null;
      return store.get(key) ?? null;
    }),
    putItem: jest.fn(async (_c: unknown, item: any) => {
      if (notes.some((n) => n.entityKey === item.entityKey)) throw condFail();
      notes.push(item);
    }),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string, u: string, v: any) => {
      if (key.startsWith('COLLECTION#')) {
        const note = notes.find((n) => n.entityKey === key);
        const want = v[':p'] ?? v[':w'] ?? v[':nd'];
        if (!note || note.reminder?.delivery !== want) throw new ConflictException('modified');
        if (u.startsWith('SET #r = :r')) Object.assign(note, { reminder: v[':r'], channel: v[':ch'], text: v[':tx'], createdAt: v[':at'], createdBy: v[':by'], gsi1sk: v[':sk'] });
        else if (v[':q'] && v[':at']) Object.assign(note, { createdAt: v[':at'], gsi1sk: v[':sk'], reminder: { ...note.reminder, delivery: 'queued' } });
        else if (v[':q']) Object.assign(note, { channel: v[':ch'], reminder: { ...note.reminder, delivery: v[':q'], reach: v[':reach'] } });
        else note.reminder = { ...note.reminder, delivery: 'not_delivered', reason: v[':why'] };
        return { ...note };
      }
      const cur = store.get(key);
      if (cur && !(cur.lastDay <= v[':cutoff'] || cur.noteId === v[':nid'])) throw new ConflictException('modified');
      store.set(key, { entityKey: key, lastDay: v[':today'], sentAt: v[':at'], noteId: v[':nid'] });
    }),
    deleteItem: jest.fn(async (_c: unknown, _t: string, key: string, _cond: string, v: any) => {
      if (store.get(key)?.noteId !== v[':nid']) throw condFail();
      store.delete(key);
    }),
    queryGSI: jest.fn(async (_c: unknown, index: string, pk: string, sk: string) => {
      if (index === 'GSI2') {
        const id = pk.split('#STUDENT#')[1];
        return { items: opts.invoices?.[id] ?? [], hasMore: false };
      }
      const student = sk.slice('COLLECTION#'.length, -1);
      return { items: notes.filter((n) => n.studentId === student).sort((a, b) => b.createdAt.localeCompare(a.createdAt)), hasMore: false };
    }),
  };
  const identity: any = { getTenantTimezone: jest.fn().mockResolvedValue('UTC') };
  const atDelivery: any[] = [];
  const messaging = {
    deliver: jest.fn(async (req: { noteId: string }) => {
      atDelivery.push(structuredClone(notes.find((n) => n.noteId === req.noteId)));
      return opts.delivery ?? { status: 'queued', reach: { inApp: 2, push: 2, whatsapp: 0 } };
    }),
  };
  const service = new FeeRemindersService(ddb, identity, messaging as unknown as FeeReminderMessagingClient);
  return { service, ddb, messaging, notes, store, atDelivery };
}

describe('sendFeeRemindersSchema', () => {
  it('takes 1 to 100 accounts and a key, nothing else', () => {
    expect(sendFeeRemindersSchema.safeParse({ studentIds: [STU], idempotencyKey: 'remind-0001' }).success).toBe(true);
    expect(sendFeeRemindersSchema.safeParse({ studentIds: [], idempotencyKey: 'remind-0001' }).success).toBe(false);
    expect(sendFeeRemindersSchema.safeParse({ studentIds: Array(101).fill(STU), idempotencyKey: 'remind-0001' }).success).toBe(false);
    expect(sendFeeRemindersSchema.safeParse({ studentIds: [STU], idempotencyKey: 'short' }).success).toBe(false);
    expect(sendFeeRemindersSchema.safeParse({ studentIds: [STU], idempotencyKey: 'remind-0001', text: 'free text' }).success).toBe(false);
  });
});

describe('billsOf', () => {
  it('lists only open bills at the school that owe money, oldest due first, in whole paisa', () => {
    const r = billsOf([
      invoice(2, 500.1, '2083-02-15'),
      invoice(1, 750, '2083-02-01', { status: 'overdue' }),
      invoice(3, 0, '2083-01-01'),
      invoice(4, 100, '2083-01-01', { status: 'paid' }),
      invoice(5, 100, '2083-01-01', { status: 'draft' }),
      invoice(6, 100, '2083-01-01', { schoolId: 'other-school' }),
    ] as never, S, TODAY);
    expect(r.bills.map((b) => b.invoiceNumber)).toEqual(['INV-0001', 'INV-0002']);
    expect(r.bills.map((b) => b.amountDuePaisa)).toEqual([75000, 50010]);
    expect(r.totalPaisa).toBe(125010);
    expect(r.currency).toBe('USD');
  });

  it('the total is the exact sum of the bills in every seeded case', () => {
    let seed = 2359;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let run = 0; run < 3000; run++) {
      const n = 1 + Math.floor(rand() * 12);
      const rows = Array.from({ length: n }, (_, i) => invoice(i, Math.round(rand() * 5_000_000) / 100, `2083-0${1 + (i % 9)}-1${i % 10}`));
      const { bills, totalPaisa } = billsOf(rows as never, S, '2083-12-30');
      expect(Number.isSafeInteger(totalPaisa)).toBe(true);
      expect(totalPaisa).toBe(rows.filter((r) => r.amountDue > 0).reduce((s, r) => s + toPaisa(r.amountDue), 0));
      expect(bills.reduce((s, b) => s + b.amountDuePaisa, 0)).toBe(totalPaisa);
    }
  });
});

describe('nextAllowedOn', () => {
  it('holds a reminder for the quiet days after the last one', () => {
    expect(nextAllowedOn(undefined, TODAY, 7)).toBeUndefined();
    expect(nextAllowedOn('2083-03-04', TODAY, 7)).toBe('2083-03-11');
    expect(nextAllowedOn('2083-03-03', TODAY, 7)).toBeUndefined();
    expect(nextAllowedOn(TODAY, TODAY, 7)).toBe('2083-03-17');
  });
});

describe('reminderNoteId', () => {
  it('is stable per key and account, and differs otherwise', () => {
    const a = reminderNoteId(T, S, STU, 'remind-0001');
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(reminderNoteId(T, S, STU, 'remind-0001')).toBe(a);
    expect(reminderNoteId(T, S, STU2, 'remind-0001')).not.toBe(a);
    expect(reminderNoteId(T, S, STU, 'remind-0002')).not.toBe(a);
  });
});

describe('FeeRemindersService.send', () => {
  it.each(['TenantAdmin', 'Principal', 'Accountant'])('lets %s send', async (role) => {
    const { service } = build({ invoices: { [STU]: [invoice(1, 750, '2083-02-01')] } });
    await expect(service.send(S, [STU], 'remind-0001', { ...ctx, schoolRole: role }, NOW)).resolves.toMatchObject({ results: [{ status: 'sent' }] });
  });

  it.each([['VicePrincipal'], [undefined]])('refuses school role %s with 403 before reading or sending anything', async (role) => {
    const { service, ddb, messaging } = build({ invoices: { [STU]: [invoice(1, 750, '2083-02-01')] } });
    await expect(service.send(S, [STU], 'remind-0001', { ...ctx, schoolRole: role }, NOW))
      .rejects.toMatchObject({ status: 403, response: { code: 'FEE_REMINDER_NOT_ALLOWED' } });
    expect(ddb.getClient).not.toHaveBeenCalled();
    expect(messaging.deliver).not.toHaveBeenCalled();
  });

  it('the route gives a vice principal admitted as finance staff 403', async () => {
    const { service, messaging } = build({ invoices: { [STU]: [invoice(1, 750, '2020-02-01')] } });
    const controller = new FeeRemindersController(service);
    const tenant = { tenantId: T, userId: 'user-vp', email: '', globalRole: 'VicePrincipal' };
    const req = { headers: { authorization: 'Bearer j' }, financeSchoolRole: 'VicePrincipal' } as any;
    await expect(controller.send(S, { studentIds: [STU], idempotencyKey: 'remind-0001' }, tenant, req))
      .rejects.toMatchObject({ status: 403, response: { code: 'FEE_REMINDER_NOT_ALLOWED' } });
    expect(messaging.deliver).not.toHaveBeenCalled();
    await expect(controller.send(S, { studentIds: [STU], idempotencyKey: 'remind-0001' }, tenant, { ...req, financeSchoolRole: 'Accountant' }))
      .resolves.toMatchObject({ results: [{ status: 'sent' }] });
  });

  it('records the reminder first, then asks messaging by id only, and keeps when, who and which bills', async () => {
    const { service, messaging, notes, atDelivery } = build({ invoices: { [STU]: [invoice(1, 750, '2083-02-01'), invoice(2, 500, '2083-02-15')] } });
    const r = await service.send(S, [STU], 'remind-0001', ctx, NOW);
    expect(r.quietDays).toBe(7);
    expect(r.results[0]).toMatchObject({
      studentId: STU, status: 'sent', sentAt: NOW.toISOString(), sentBy: 'user-accountant', totalPaisa: 125000,
      bills: [{ invoiceId: 'inv-1', invoiceNumber: 'INV-0001', amountDuePaisa: 75000, dueDate: '2083-02-01' }, { invoiceId: 'inv-2', invoiceNumber: 'INV-0002', amountDuePaisa: 50000, dueDate: '2083-02-15' }],
      reach: { inApp: 2, push: 2, whatsapp: 0 },
    });
    expect(messaging.deliver).toHaveBeenCalledWith({ schoolId: S, studentId: STU, noteId: r.results[0].noteId }, ctx);
    expect(atDelivery[0]).toMatchObject({ kind: 'notice', reminder: { delivery: 'pending', totalPaisa: 125000, currency: 'USD' } });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ kind: 'notice', channel: 'in_app', createdBy: 'user-accountant', reminder: { idempotencyKey: 'remind-0001', totalPaisa: 125000, delivery: 'queued' } });
    expect(noteToDto(notes[0])).toMatchObject({ kind: 'notice', reminder: { totalPaisa: 125000, delivery: 'queued', reach: { inApp: 2, push: 2, whatsapp: 0 } } });
    expect(noteToDto(notes[0])).not.toHaveProperty('reminder.idempotencyKey');
  });

  it('a repeat of a send left pending asks messaging again with the recorded note and sends nothing new', async () => {
    const { service, messaging, notes } = build({ invoices: { [STU]: [invoice(1, 750, '2083-02-01')] } });
    messaging.deliver.mockRejectedValueOnce(new Error('lost'));
    await expect(service.send(S, [STU], 'remind-0001', ctx, NOW)).rejects.toThrow('lost');
    expect(notes[0].reminder.delivery).toBe('pending');
    messaging.deliver.mockResolvedValueOnce({ status: 'duplicate', reach: { inApp: 2, push: 2, whatsapp: 0 } });
    const again = await service.send(S, [STU], 'remind-0001', ctx, NOW);
    expect(again.results[0]).toMatchObject({ status: 'sent', noteId: notes[0].noteId });
    expect(messaging.deliver).toHaveBeenLastCalledWith({ schoolId: S, studentId: STU, noteId: notes[0].noteId }, ctx);
    expect(notes).toHaveLength(1);
    expect(notes[0].reminder.delivery).toBe('queued');
  });

  it('is safe to repeat: the same key sends once and answers already_sent', async () => {
    const { service, messaging, notes } = build({ invoices: { [STU]: [invoice(1, 750, '2083-02-01')] } });
    const first = await service.send(S, [STU], 'remind-0001', ctx, NOW);
    const again = await service.send(S, [STU, STU], 'remind-0001', ctx, new Date('2083-03-10T05:00:00.000Z'));
    expect(again.results).toHaveLength(1);
    expect(again.results[0]).toMatchObject({ status: 'already_sent', noteId: first.results[0].noteId, sentAt: NOW.toISOString(), totalPaisa: 75000 });
    expect(messaging.deliver).toHaveBeenCalledTimes(1);
    expect(notes).toHaveLength(1);
  });

  it('holds a second reminder with another key inside the quiet days', async () => {
    const { service, messaging } = build({ invoices: { [STU]: [invoice(1, 750, '2083-02-01')] } });
    await service.send(S, [STU], 'remind-0001', ctx, NOW);
    const r = await service.send(S, [STU], 'remind-0002', ctx, new Date('2083-03-12T04:00:00.000Z'));
    expect(r.results[0]).toEqual({ studentId: STU, status: 'too_soon', lastSentAt: NOW.toISOString(), nextAllowedOn: '2083-03-17' });
    expect(messaging.deliver).toHaveBeenCalledTimes(1);
    const later = await service.send(S, [STU], 'remind-0003', ctx, new Date('2083-03-17T04:00:00.000Z'));
    expect(later.results[0].status).toBe('sent');
  });

  it('counts a reminder recorded by hand', async () => {
    const manual = { entityKey: `COLLECTION#${S}#m1`, noteId: 'm1', kind: 'notice', studentId: STU, channel: 'phone', createdAt: '2083-03-08T09:00:00.000Z', createdBy: 'x' };
    const { service, messaging } = build({ invoices: { [STU]: [invoice(1, 750, '2083-02-01')] }, notes: [manual] });
    const r = await service.send(S, [STU], 'remind-0001', ctx, NOW);
    expect(r.results[0]).toMatchObject({ status: 'too_soon', nextAllowedOn: '2083-03-15' });
    expect(messaging.deliver).not.toHaveBeenCalled();
  });

  it('a reminder window held by a send in flight refuses a second one', async () => {
    const { service, store, messaging } = build({ invoices: { [STU]: [invoice(1, 750, '2083-02-01')] } });
    store.set(`FEE_REMINDER_WINDOW#${S}#${STU}`, { lastDay: TODAY, sentAt: NOW.toISOString(), noteId: 'other' });
    const r = await service.send(S, [STU], 'remind-0001', ctx, NOW);
    expect(r.results[0]).toMatchObject({ status: 'too_soon', nextAllowedOn: '2083-03-17' });
    expect(messaging.deliver).not.toHaveBeenCalled();
  });

  it('answers many accounts in one call, each on its own', async () => {
    const { service } = build({ accounts: [STU], invoices: { [STU]: [invoice(1, 750, '2083-02-01')] } });
    const r = await service.send(S, [STU, STU2], 'remind-0001', ctx, NOW);
    expect(r.results.map((x) => [x.studentId, x.status])).toEqual([[STU, 'sent'], [STU2, 'no_account']]);
  });

  it('sends nothing to an account with nothing owed', async () => {
    const { service, messaging } = build({ invoices: { [STU]: [invoice(1, 750, '2083-02-01', { status: 'paid' })] } });
    expect((await service.send(S, [STU], 'remind-0001', ctx, NOW)).results[0].status).toBe('nothing_owed');
    expect(messaging.deliver).not.toHaveBeenCalled();
  });

  it.each(['messaging_off', 'no_family', 'messaging_unavailable'] as const)('keeps the record as not delivered, off the account, and frees the window when delivery answers %s', async (status) => {
    const { service, notes, store, messaging } = build({ invoices: { [STU]: [invoice(1, 750, '2083-02-01')] }, delivery: { status } });
    const r = await service.send(S, [STU], 'remind-0001', ctx, NOW);
    expect(r.results[0]).toEqual({ studentId: STU, status: 'not_delivered', reason: status });
    expect(notes).toHaveLength(1);
    expect(notes[0].reminder).toMatchObject({ delivery: 'not_delivered', reason: status });
    expect(isLiveNote(notes[0])).toBe(false);
    expect(store.has(`FEE_REMINDER_WINDOW#${S}#${STU}`)).toBe(false);
    messaging.deliver.mockResolvedValueOnce({ status: 'queued', reach: { inApp: 0, push: 0, whatsapp: 1 } });
    const retry = await service.send(S, [STU], 'remind-0001', ctx, NOW);
    expect(retry.results[0]).toMatchObject({ status: 'waiting', reach: { inApp: 0, push: 0, whatsapp: 1 } });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ channel: 'whatsapp', reminder: { delivery: 'waiting' } });
  });

  it('a reminder messaging did not queue does not count against the quiet days', async () => {
    const { service, messaging } = build({ invoices: { [STU]: [invoice(1, 750, '2083-02-01')] }, delivery: { status: 'messaging_off' } });
    await service.send(S, [STU], 'remind-0001', ctx, NOW);
    messaging.deliver.mockResolvedValueOnce({ status: 'queued', reach: { inApp: 1, push: 1, whatsapp: 0 } });
    expect((await service.send(S, [STU], 'remind-0002', ctx, NOW)).results[0].status).toBe('sent');
  });
});

describe('a reminder that has not reached the family yet', () => {
  const LISTED = { status: 'queued' as const, reach: { inApp: 0, push: 0, whatsapp: 1 } };
  const owed = { [STU]: [invoice(1, 750, '2083-02-01')] };
  const later = (day: string) => new Date(`${day}T04:00:00.000Z`);
  const WINDOW = `FEE_REMINDER_WINDOW#${S}#${STU}`;

  it('on the WhatsApp list answers waiting, not sent, and starts no quiet days', async () => {
    const { service, notes, store } = build({ invoices: owed, delivery: LISTED });
    const r = await service.send(S, [STU], 'remind-0001', ctx, NOW);
    expect(r.results[0]).toMatchObject({ status: 'waiting', reach: LISTED.reach, totalPaisa: 75000 });
    expect(notes[0]).toMatchObject({ channel: 'whatsapp', reminder: { delivery: 'waiting' } });
    expect(isLiveNote(notes[0])).toBe(false);
    expect(store.has(WINDOW)).toBe(false);
  });

  it('a later press asks about the same reminder and lists nothing twice', async () => {
    const { service, notes, messaging } = build({ invoices: owed, delivery: LISTED });
    const first = await service.send(S, [STU], 'remind-0001', ctx, NOW);
    messaging.deliver.mockResolvedValueOnce({ status: 'waiting' } as never);
    const r = await service.send(S, [STU], 'remind-0002', ctx, later('2083-03-11'));
    expect(r.results[0]).toMatchObject({ status: 'waiting', noteId: first.results[0].noteId });
    messaging.deliver.mockResolvedValueOnce({ status: 'waiting' } as never);
    expect((await service.send(S, [STU], 'remind-0001', ctx, NOW)).results[0].status).toBe('waiting');
    expect(notes).toHaveLength(1);
  });

  it('starts the quiet days on the day the office reached the family', async () => {
    const { service, notes, messaging } = build({ invoices: owed, delivery: LISTED });
    await service.send(S, [STU], 'remind-0001', ctx, NOW);
    messaging.deliver.mockResolvedValueOnce({ status: 'reached', at: '2083-03-14T08:00:00.000Z' } as never);
    const r = await service.send(S, [STU], 'remind-0002', ctx, later('2083-03-15'));
    expect(r.results[0]).toEqual({ studentId: STU, status: 'too_soon', lastSentAt: '2083-03-14T08:00:00.000Z', nextAllowedOn: '2083-03-21' });
    expect(notes).toHaveLength(1);
    expect(isLiveNote(notes[0])).toBe(true);
  });

  it('that the office skipped is not delivered, and a new one may go at once', async () => {
    const { service, notes, messaging } = build({ invoices: owed, delivery: LISTED });
    await service.send(S, [STU], 'remind-0001', ctx, NOW);
    messaging.deliver.mockResolvedValueOnce({ status: 'not_reachable', reason: 'skipped' } as never);
    messaging.deliver.mockResolvedValueOnce({ status: 'queued', reach: { inApp: 1, push: 1, whatsapp: 0 } });
    const r = await service.send(S, [STU], 'remind-0002', ctx, later('2083-03-11'));
    expect(r.results[0].status).toBe('sent');
    expect(notes.map((n) => n.reminder.delivery)).toEqual(['not_delivered', 'queued']);
  });

  it('that lapsed from the list after 30 days is not delivered, and a new one is listed', async () => {
    const { service, notes } = build({ invoices: owed, delivery: LISTED });
    await service.send(S, [STU], 'remind-0001', ctx, NOW);
    const r = await service.send(S, [STU], 'remind-0002', ctx, later('2083-04-12'));
    expect(r.results[0].status).toBe('waiting');
    expect(notes.map((n) => n.reminder.delivery)).toEqual(['not_delivered', 'waiting']);
  });

  it.each(['no_consent', 'no_phone', 'whatsapp_off'] as const)('to a family that cannot be reached (%s) says why and starts no quiet days', async (reason) => {
    const { service, notes, store } = build({ invoices: owed, delivery: { status: 'not_reachable', reason } });
    const r = await service.send(S, [STU], 'remind-0001', ctx, NOW);
    expect(r.results[0]).toEqual({ studentId: STU, status: 'not_delivered', reason });
    expect(isLiveNote(notes[0])).toBe(false);
    expect(store.has(WINDOW)).toBe(false);
  });
});

describe('only what is due or late', () => {
  it('leaves out a bill that is not due yet, and keeps one due today', async () => {
    const { service } = build({ invoices: { [STU]: [invoice(1, 450, '2083-02-01'), invoice(2, 100, TODAY), invoice(3, 82150, '2083-04-01')] } });
    const r = await service.send(S, [STU], 'remind-0001', ctx, NOW);
    expect(r.results[0]).toMatchObject({ totalPaisa: 55000 });
    expect(r.results[0].bills?.map((b) => b.invoiceNumber)).toEqual(['INV-0001', 'INV-0002']);
  });

  it('sends nothing when every open bill is still to come due', async () => {
    const { service, messaging } = build({ invoices: { [STU]: [invoice(1, 82150, '2083-04-01')] } });
    expect((await service.send(S, [STU], 'remind-0001', ctx, NOW)).results[0].status).toBe('nothing_owed');
    expect(messaging.deliver).not.toHaveBeenCalled();
  });
});

describe('FeeRemindersService.forDelivery (what messaging reads)', () => {
  async function pending(rows: unknown[]) {
    const b = build({ invoices: { [STU]: rows } });
    b.messaging.deliver.mockImplementationOnce(async () => { throw new Error('stop'); });
    await b.service.send(S, [STU], 'remind-0001', ctx, NOW).catch(() => undefined);
    return { ...b, noteId: b.notes[0].noteId as string };
  }

  it('answers the ledger figures recorded on the note, at most ten bills, with the total of all of them', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => invoice(i + 1, 100, `2083-01-${String(i + 10)}`));
    const { service, noteId } = await pending(rows);
    const r = await service.forDelivery(S, noteId, ctx);
    expect(r).toMatchObject({ noteId, studentId: STU, currency: 'USD', totalPaisa: 120000, billCount: 12 });
    expect(r.bills).toHaveLength(10);
    expect(r.bills[0]).toEqual({ invoiceNumber: 'INV-0001', amountDuePaisa: 10000, dueDate: '2083-01-10' });
  });

  it('refuses the vice principal with 403', async () => {
    const { service, noteId } = await pending([invoice(1, 750, '2083-02-01')]);
    await expect(service.forDelivery(S, noteId, { ...ctx, schoolRole: 'VicePrincipal' })).rejects.toMatchObject({ status: 403, response: { code: 'FEE_REMINDER_NOT_ALLOWED' } });
  });

  it('answers 404 for a reminder already delivered, not delivered, another school\'s, or a plain note', async () => {
    const { service, notes, noteId } = await pending([invoice(1, 750, '2083-02-01')]);
    await expect(service.forDelivery('other-school', noteId, ctx)).rejects.toMatchObject({ status: 404, response: { code: 'FEE_REMINDER_NOT_FOUND' } });
    for (const delivery of ['queued', 'not_delivered']) {
      notes[0].reminder.delivery = delivery;
      await expect(service.forDelivery(S, noteId, ctx)).rejects.toMatchObject({ status: 404 });
    }
    notes[0].reminder = undefined;
    await expect(service.forDelivery(S, noteId, ctx)).rejects.toMatchObject({ status: 404 });
  });

  it('the read route refuses a note id that is not one', async () => {
    const { service } = await pending([invoice(1, 750, '2083-02-01')]);
    const req = { headers: { authorization: 'Bearer j' }, financeSchoolRole: 'Accountant' } as any;
    await expect(new FeeRemindersController(service).forDelivery(S, '../x', { tenantId: T, userId: 'u' }, req)).rejects.toMatchObject({ status: 404 });
  });
});

describe('FeeReminderMessagingClient', () => {
  const answer = (data: unknown) => ({ post: jest.fn().mockResolvedValue({ data }) });
  const req = { schoolId: S, studentId: STU, noteId: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f' };

  it('posts ids only to academics under the caller token and reads the answer', async () => {
    const http = answer({ status: 'queued', reach: { inApp: 1, push: 1, whatsapp: 0 } });
    const r = await new FeeReminderMessagingClient(http as never).deliver(req, ctx);
    expect(r).toEqual({ status: 'queued', reach: { inApp: 1, push: 1, whatsapp: 0 } });
    expect(http.post).toHaveBeenCalledWith(expect.stringMatching(/\/messages\/fee-reminders$/), req, {}, expect.objectContaining({ tenantId: T, jwtToken: 'j' }));
    expect(Object.keys(http.post.mock.calls[0][1]).sort()).toEqual(['noteId', 'schoolId', 'studentId']);
  });

  it('reads where a listed reminder stands', async () => {
    for (const body of [{ status: 'waiting' }, { status: 'reached', at: '2083-03-14T08:00:00.000Z' }, { status: 'not_reachable', reason: 'no_consent' }]) {
      expect(await new FeeReminderMessagingClient(answer(body) as never).deliver(req, ctx)).toEqual(body);
    }
  });

  it('maps a switched-off or failing academics to not delivered', async () => {
    expect(await new FeeReminderMessagingClient(answer({ status: 'disabled' }) as never).deliver(req, ctx)).toEqual({ status: 'messaging_off' });
    expect(await new FeeReminderMessagingClient(answer({ status: 'no_family' }) as never).deliver(req, ctx)).toEqual({ status: 'no_family' });
    const notFound = { post: jest.fn().mockRejectedValue(Object.assign(new Error('nf'), { response: { status: 404 } })) };
    expect(await new FeeReminderMessagingClient(notFound as never).deliver(req, ctx)).toEqual({ status: 'messaging_off' });
    const noReminder = { post: jest.fn().mockRejectedValue(Object.assign(new Error('nf'), { response: { status: 404, data: { code: 'FEE_REMINDER_NOT_FOUND' } } })) };
    expect(await new FeeReminderMessagingClient(noReminder as never).deliver(req, ctx)).toEqual({ status: 'messaging_unavailable' });
    const down = { post: jest.fn().mockRejectedValue(Object.assign(new Error('down'), { response: { status: 503 } })) };
    expect(await new FeeReminderMessagingClient(down as never).deliver(req, ctx)).toEqual({ status: 'messaging_unavailable' });
  });
});
