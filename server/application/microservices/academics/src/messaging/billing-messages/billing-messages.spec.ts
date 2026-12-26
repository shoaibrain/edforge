import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { BillingMessagesFlagGuard } from './billing-messages-flag.guard';
import {
  BILLING_PUSH_BODY, BillingMessagesService, billingDeliveryQuerySchema, billingMessageSchema, billingMessageText, type BillingMessageDto,
} from './billing-messages.service';
import { BillingMessagesController } from './billing-messages.controller';
import { FinanceBillingMessageReader, type FinanceBillingMessage } from './finance-billing-message-reader';

const TENANT = 'tenant-1';
const SCHOOL = '33333333-0000-4000-8000-000000000001';
const STUDENT = '55555555-0000-4000-8000-000000000001';
const U1 = '44444444-0000-4000-8000-000000000001';
const U2 = '44444444-0000-4000-8000-000000000002';
const S1 = 'a'.repeat(32);
const S2 = 'b'.repeat(32);
const context = { tenantId: TENANT, userId: 'staff-user', jwtToken: 'token', email: '', role: 'Staff' } as never;

const MID = 'c'.repeat(32);
const dto = (over: Partial<BillingMessageDto> = {}): BillingMessageDto => ({ schoolId: SCHOOL, studentId: STUDENT, kind: 'receipt', documentId: 'pay-1', messageId: MID, ...over });
const doc = (over: Partial<FinanceBillingMessage> = {}): FinanceBillingMessage => ({
  messageId: MID, kind: 'receipt', documentId: 'pay-1', studentId: STUDENT, number: 'R-0042', amountPaisa: 1250000, currency: 'USD', paidOn: '2026-12-23', ...over,
});

function build(role = 'Accountant', rows: Record<string, any> = {}, recorded: FinanceBillingMessage | null = doc()) {
  const ddb: any = {
    getClient: jest.fn(async () => ({})),
    getSystemClient: () => ({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.map((k) => rows[k.entityKey]).filter(Boolean)),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: Object.values(rows).filter((r) => r.entityKey?.startsWith(prefix)), hasMore: false })),
  };
  const dataScope: any = { resolveScope: jest.fn(async () => ({ role })) };
  let n = 0;
  const messages: any = { send: jest.fn(async () => ({ status: 'queued', sendId: String(++n).repeat(32).slice(0, 32), recipients: 1 })) };
  const finance = { message: jest.fn(async () => recorded) };
  return { svc: new BillingMessagesService(ddb, dataScope, messages, finance as unknown as FinanceBillingMessageReader), ddb, messages, finance };
}

const student = (guardians: unknown[]) => ({ [`STUDENT#${STUDENT}`]: { studentId: STUDENT, primarySchoolId: SCHOOL, firstName: 'Ava', lastName: 'Lane', guardians } });

describe('billing message input', () => {
  it('takes ids only: no figures, no text', () => {
    expect(billingMessageSchema.safeParse(dto()).success).toBe(true);
    expect(billingMessageSchema.safeParse({ ...dto(), body: 'hello' }).success).toBe(false);
    expect(billingMessageSchema.safeParse({ ...dto(), amountPaisa: 1 }).success).toBe(false);
    expect(billingMessageSchema.safeParse({ ...dto(), number: 'R-9999' }).success).toBe(false);
    expect(billingMessageSchema.safeParse(dto({ messageId: 'not-hex' })).success).toBe(false);
  });

  it('reads 1 to 100 distinct send ids', () => {
    expect(billingDeliveryQuerySchema.parse({ schoolId: SCHOOL, sendIds: `${S1},${S2},${S1}` }).sendIds).toEqual([S1, S2]);
    expect(billingDeliveryQuerySchema.safeParse({ schoolId: SCHOOL, sendIds: 'nope' }).success).toBe(false);
    expect(billingDeliveryQuerySchema.safeParse({ schoolId: SCHOOL, sendIds: Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(32, '0')).join(',') }).success).toBe(false);
  });

  it('writes the words for an invoice and a receipt', () => {
    expect(billingMessageText('Ava Lane', doc({ kind: 'invoice', number: 'INV-0042', dueDate: '2026-12-31', paidOn: undefined }))).toEqual({
      title: 'Invoice INV-0042', body: 'Invoice INV-0042 for Ava Lane.\nAmount due: $12,500.00, due 2026-12-31.',
    });
    expect(billingMessageText('Ava Lane', doc()).title).toBe('Receipt R-0042');
    expect(billingMessageText('Ava Lane', doc()).body).toContain('on 2026-12-23');
  });
});

describe('BillingMessagesService.send', () => {
  it('refuses anyone but the principal, an accountant or an admin at the school, the vice principal too, reading and sending nothing', async () => {
    for (const role of ['VicePrincipal', 'Teacher', 'Parent', 'Staff', '']) {
      const { svc, messages, finance, ddb } = build(role, student([{ userId: U1, firstName: 'S', lastName: 'L' }]));
      await expect(svc.send(dto(), context)).rejects.toMatchObject({ response: { code: 'BILLING_MESSAGE_NOT_ALLOWED' } });
      expect(ddb.getItem).not.toHaveBeenCalled();
      expect(finance.message).not.toHaveBeenCalled();
      expect(messages.send).not.toHaveBeenCalled();
    }
  });

  it('lets the principal, an accountant and an admin send', async () => {
    for (const role of ['Principal', 'Accountant', 'TenantAdmin']) {
      const { svc, messages } = build(role, student([{ userId: U1, firstName: 'S', lastName: 'L' }]));
      await expect(svc.send(dto(), context)).resolves.toMatchObject({ status: 'queued' });
      expect(messages.send).toHaveBeenCalled();
    }
  });

  it('refuses a send finance has not recorded, or one for another document or student, and sends nothing', async () => {
    for (const recorded of [null, doc({ studentId: U1 }), doc({ documentId: 'pay-2' }), doc({ kind: 'invoice' })]) {
      const { svc, messages } = build('Accountant', student([{ userId: U1, firstName: 'S', lastName: 'L' }]), recorded);
      await expect(svc.send(dto(), context)).rejects.toMatchObject({ status: 404, response: { code: 'BILLING_MESSAGE_NOT_FOUND' } });
      expect(messages.send).not.toHaveBeenCalled();
    }
  });

  it('404s a student of another school', async () => {
    const { svc } = build('Principal', { [`STUDENT#${STUDENT}`]: { primarySchoolId: 'other', guardians: [] } });
    await expect(svc.send(dto(), context)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('queues no family tap for a guardian marked on a sibling\'s contact record, under another number', async () => {
    const { svc, messages } = build('Principal', {
      ...student([{ firstName: 'Nan', lastName: 'Lane', contactId: 'c-1', phone: '15550101' }]),
      'STUDENT#sibling': { entityKey: 'STUDENT#sibling', guardians: [{ contactId: 'c-1', phone: '15550199', contactRestricted: true }] },
    });
    await expect(svc.send(dto(), context)).resolves.toEqual({ status: 'no_family' });
    expect(messages.send).not.toHaveBeenCalled();
  });

  it('in-app and a content-free push to each guardian with a login, never one with a contact restriction', async () => {
    const { svc, messages } = build('Principal', student([
      { userId: U1, firstName: 'Sarah', lastName: 'Lane', isPrimary: true },
      { userId: U2, firstName: 'Tom', lastName: 'Lane', contactRestricted: true },
      { firstName: 'Nan', lastName: 'Lane' },
    ]));
    const res = await svc.send(dto(), context);
    expect(res).toMatchObject({ status: 'queued', reach: { inApp: 1, push: 1, whatsapp: 0 }, recipients: [{ party: `guardian:${U1}`, name: 'Sarah Lane' }] });
    expect((res as { sendIds: string[] }).sendIds).toHaveLength(2);
    const [inbox, push] = messages.send.mock.calls.map((c: unknown[]) => c[1]);
    expect(inbox).toMatchObject({ studentId: STUDENT, source: 'finance.receipt', category: 'billing', channels: ['in_app'], recipients: [`guardian:${U1}`], title: 'Receipt R-0042', link: '/fees' });
    expect(push).toMatchObject({ channels: ['push'], body: BILLING_PUSH_BODY });
    expect(push.body).not.toContain('Ava');
  });

  it('a family with no login goes on the WhatsApp tap queue', async () => {
    const { svc, messages } = build('Accountant', student([{ firstName: 'Sarah', lastName: 'Lane', isPrimary: true }]), doc({ kind: 'invoice', documentId: 'inv-1', number: 'INV-0042', dueDate: '2026-12-31', paidOn: undefined }));
    const res = await svc.send(dto({ kind: 'invoice', documentId: 'inv-1' }), context);
    expect(res).toMatchObject({ status: 'queued', reach: { inApp: 0, push: 0, whatsapp: 1 }, recipients: [{ party: `family:${STUDENT}`, name: 'Sarah Lane' }] });
    expect(messages.send.mock.calls[0][1]).toMatchObject({ studentId: STUDENT, source: 'finance.invoice', channels: ['whatsapp'], recipients: [`family:${STUDENT}`] });
  });

  it('answers no_family and disabled without sending more', async () => {
    expect(await build('Accountant', student([])).svc.send(dto(), context)).toEqual({ status: 'no_family' });
    expect(await build('Accountant', student([{ firstName: 'X', lastName: 'Y', contactRestricted: true }])).svc.send(dto(), context)).toEqual({ status: 'no_family' });
    const off = build('Accountant', student([{ userId: U1, firstName: 'S', lastName: 'L' }]));
    off.messages.send.mockResolvedValue({ status: 'disabled', sendId: S1, recipients: 0 });
    expect(await off.svc.send(dto(), context)).toEqual({ status: 'disabled' });
    expect(off.messages.send).toHaveBeenCalledTimes(1);
  });

  it('a repeat answers duplicate', async () => {
    const { svc, messages } = build('Accountant', student([{ userId: U1, firstName: 'S', lastName: 'L' }]));
    messages.send.mockResolvedValue({ status: 'duplicate', sendId: S1, recipients: 1 });
    expect(await svc.send(dto(), context)).toMatchObject({ status: 'duplicate' });
  });
});

describe('POST /messages/billing-documents', () => {
  const tenant = { tenantId: TENANT, userId: 'staff-user', email: '', emailVerified: true, globalRole: 'Accountant', username: 'u' } as never;
  const req = { headers: { authorization: 'Bearer token' } } as never;

  it('refuses a made-up amount in the request with 400 and sends nothing', async () => {
    const { svc, messages, finance } = build('Accountant', student([{ userId: U1, firstName: 'S', lastName: 'L' }]));
    await expect(new BillingMessagesController(svc).send({ ...dto(), amountPaisa: 1, number: 'R-0042' }, tenant, req))
      .rejects.toMatchObject({ status: 400, response: { code: 'BILLING_MESSAGE_INVALID' } });
    expect(finance.message).not.toHaveBeenCalled();
    expect(messages.send).not.toHaveBeenCalled();
  });

  it('puts finance\'s recorded figures in the message, read under the caller\'s token', async () => {
    const { svc, messages, finance } = build('Accountant', student([{ userId: U1, firstName: 'S', lastName: 'L' }]), doc({ amountPaisa: 4200, number: 'R-0777' }));
    await new BillingMessagesController(svc).send(dto(), tenant, req);
    expect(finance.message).toHaveBeenCalledWith(SCHOOL, 'receipt', 'pay-1', MID, expect.objectContaining({ tenantId: TENANT, jwtToken: 'token' }));
    expect(messages.send.mock.calls[0][1]).toMatchObject({ title: 'Receipt R-0777', body: 'Receipt R-0777 for Ava Lane.\nPaid: $42.00 on 2026-12-23.', dedupeKey: `${MID}:inbox` });
  });
});

describe('FinanceBillingMessageReader', () => {
  it('reads the recorded send from finance under the caller token; null on 404; refuses an answer it cannot read', async () => {
    const http = { get: jest.fn().mockResolvedValue({ data: doc() }) };
    await expect(new FinanceBillingMessageReader(http as never).message(SCHOOL, 'receipt', 'pay-1', MID, context)).resolves.toEqual(doc());
    expect(http.get).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`/finance/schools/${SCHOOL}/billing-messages/receipt/pay-1/${MID}$`)), {}, context);
    const nf = { get: jest.fn().mockRejectedValue(Object.assign(new Error('nf'), { response: { status: 404 } })) };
    await expect(new FinanceBillingMessageReader(nf as never).message(SCHOOL, 'receipt', 'pay-1', MID, context)).resolves.toBeNull();
    const bad = { get: jest.fn().mockResolvedValue({ data: { ...doc(), amountPaisa: -1 } }) };
    await expect(new FinanceBillingMessageReader(bad as never).message(SCHOOL, 'receipt', 'pay-1', MID, context)).rejects.toThrow();
  });
});

describe('BillingMessagesService.delivery', () => {
  const sys = (sendId: string, source: string) => ({ [`SYS_MSG#${SCHOOL}#${sendId}`]: { sendId, schoolId: SCHOOL, source, channels: ['in_app'], createdAt: '2026-12-23T09:00:00.000Z' } });
  const marker = (sendId: string, party: string, outcomes: Record<string, unknown>, readAt?: string) => ({
    [`MSG_DELIVERY#${SCHOOL}#send:${sendId}#${party}`]: { entityKey: `MSG_DELIVERY#${SCHOOL}#send:${sendId}#${party}`, party, claimedAt: '2026-12-23T09:00:05.000Z', outcomes, ...(readAt ? { readAt } : {}) },
  });

  it('returns each person\'s channel outcomes, the open time, and what staff did on the tap queue', async () => {
    const fam = `family:${STUDENT}`;
    const { svc } = build('Principal', {
      ...sys(S1, 'finance.receipt'),
      ...marker(S1, `guardian:${U1}`, { in_app: { status: 'sent', at: '2026-12-23T09:00:06.000Z' } }, '2026-12-23T10:00:00.000Z'),
      ...sys(S2, 'finance.invoice'),
      ...marker(S2, fam, { whatsapp: { status: 'sent', reason: 'queued_for_staff', at: '2026-12-23T09:00:06.000Z' } }),
      [`WA_DONE#${SCHOOL}#${S2}#${fam}`]: { status: 'opened', at: '2026-12-23T09:30:00.000Z' },
    });
    const { items } = await svc.delivery({ schoolId: SCHOOL, sendIds: [S1, S2] }, context);
    expect(items[0]).toMatchObject({ sendId: S1, found: true, people: [{ party: `guardian:${U1}`, outcomes: { in_app: { status: 'sent', readAt: '2026-12-23T10:00:00.000Z' } } }] });
    expect(items[1].people[0].outcomes.whatsapp).toEqual({ status: 'sent', reason: 'queued_for_staff', at: '2026-12-23T09:00:06.000Z', staff: { status: 'opened', at: '2026-12-23T09:30:00.000Z' } });
  });

  it('names a person withheld as "no contact" and why', async () => {
    const rows = sys(S1, 'finance.invoice');
    Object.assign(Object.values(rows)[0], { withheldNoContact: [`guardian:${U1}`] });
    const { items } = await build('Principal', rows).svc.delivery({ schoolId: SCHOOL, sendIds: [S1] }, context);
    expect(items[0].people).toEqual([{ party: `guardian:${U1}`, claimedAt: '2026-12-23T09:00:00.000Z', outcomes: { in_app: { status: 'skipped', reason: 'contact_restricted', at: '2026-12-23T09:00:00.000Z' } } }]);
  });

  it('a send that is not a finance send, or unknown, reads as not found', async () => {
    const { svc, ddb } = build('Accountant', { ...sys(S1, 'transport.bus_alert'), ...marker(S1, `guardian:${U1}`, { in_app: { status: 'sent', at: 'x' } }) });
    const { items } = await svc.delivery({ schoolId: SCHOOL, sendIds: [S1, S2] }, context);
    expect(items).toEqual([{ sendId: S1, found: false, people: [] }, { sendId: S2, found: false, people: [] }]);
    expect(ddb.query).not.toHaveBeenCalled();
  });

  it('refuses anyone but finance staff', async () => {
    await expect(build('Teacher').svc.delivery({ schoolId: SCHOOL, sendIds: [S1] }, context)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('lets the vice principal read delivery', async () => {
    const { svc } = build('VicePrincipal', sys(S1, 'finance.receipt'));
    await expect(svc.delivery({ schoolId: SCHOOL, sendIds: [S1] }, context)).resolves.toMatchObject({ items: [{ sendId: S1, found: true }] });
  });
});

describe('BillingMessagesFlagGuard', () => {
  const ctx = (tenantId?: string) => ({ switchToHttp: () => ({ getRequest: () => ({ user: tenantId ? { tenantId } : undefined }) }) }) as never;
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('404s unless acadBillingMessages is on for the tenant', async () => {
    const guard = new BillingMessagesFlagGuard();
    await expect(guard.canActivate(ctx(TENANT))).rejects.toBeInstanceOf(NotFoundException);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { [`acadBillingMessages@tenant:${TENANT}`]: 'on' } });
    await expect(guard.canActivate(ctx(TENANT))).resolves.toBe(true);
    await expect(guard.canActivate(ctx('other'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(guard.canActivate(ctx())).rejects.toBeInstanceOf(NotFoundException);
  });
});
