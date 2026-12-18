import { createHash } from 'crypto';
import { ForbiddenException } from '@nestjs/common';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import { WhatsappQueueAdapter, WhatsappQueueService, whatsappDigits } from './whatsapp-queue.service';

const TENANT = 'tenant-a';
const SCHOOL = '33333333-0000-4000-8000-000000000001';
const STUDENT = '11111111-0000-4000-8000-000000000001';
const USER = '22222222-0000-4000-8000-000000000001';
const SEND = 'a'.repeat(32);
const NOW = new Date('2026-12-18T10:00:00.000Z');
const digest = (digits: string) => createHash('sha256').update(`${TENANT}\u0000${digits}`).digest('hex');
const ctx = { tenantId: TENANT, userId: 'staff-user', jwtToken: 't', role: 'Staff' } as never;

function store(rows: Record<string, any>) {
  const sent: any[] = [];
  const ddb: any = {
    getSystemClient: () => ({ send: async (c: any) => { sent.push(c); return {}; } }),
    getTableName: () => 'tbl',
    getClient: async () => ({ send: async (c: any) => { sent.push(c); return {}; } }),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: Object.entries(rows).filter(([k]) => k.startsWith(prefix)).map(([, v]) => v) })),
  };
  return { ddb, sent };
}

const message = { title: 'Fee reminder', body: 'Term fee is due Friday.', category: 'billing' };
const guardian = (over: Record<string, unknown> = {}) => ({ guardianId: 'g-1', firstName: 'Sita', lastName: 'Rai', phone: '+977 9800000000', isPrimary: true, userId: USER, ...over });
const student = (g: unknown) => ({ studentId: STUDENT, primarySchoolId: SCHOOL, firstName: 'Anil', lastName: 'Rai', guardians: [g] });
const consent = (over: Record<string, unknown> = {}) => ({ status: 'granted', phoneDigest: digest('9779800000000'), ...over });
const queued = (party: string) => ({ entityKey: EntityKeyBuilder.waQueue(SCHOOL, NOW.toISOString(), SEND, party), sendId: SEND, party, schoolId: SCHOOL, queuedAt: NOW.toISOString() });

function service(rows: Record<string, any>, role = 'Staff') {
  const { ddb, sent } = store(rows);
  const dataScope: any = { resolveScope: jest.fn().mockResolvedValue({ role }) };
  const audit: any = { commit: jest.fn().mockResolvedValue(undefined) };
  return { svc: new WhatsappQueueService(ddb, dataScope, audit), sent, audit, ddb };
}

describe('whatsappDigits', () => {
  it('accepts only numbers that carry their country code', () => {
    expect(whatsappDigits('+977 98-0000-0000')).toEqual({ digits: '9779800000000' });
    expect(whatsappDigits('00977 9800000000')).toEqual({ digits: '9779800000000' });
    expect(whatsappDigits('9800000000')).toEqual({ reason: 'phone_needs_country_code' });
    expect(whatsappDigits('12')).toEqual({ reason: 'no_phone' });
    expect(whatsappDigits(undefined)).toEqual({ reason: 'no_phone' });
  });
});

describe('WhatsappQueueAdapter', () => {
  const run = (rows: Record<string, any>, party: string, sendRef = `send:${SEND}`) => {
    const { ddb, sent } = store(rows);
    return new WhatsappQueueAdapter(ddb, () => NOW).deliver({ tenantId: TENANT, schoolId: SCHOOL, sendRef, party }).then((r) => ({ r, sent }));
  };
  const msgRow = { [EntityKeyBuilder.systemMessage(SCHOOL, SEND)]: message };

  it('puts a guardian or a family on the queue without storing any phone number', async () => {
    for (const party of [`guardian:${USER}`, `family:${STUDENT}`]) {
      const { r, sent } = await run(msgRow, party);
      expect(r).toEqual({ status: 'sent', reason: 'queued_for_staff' });
      const item = sent[0].params.Item;
      expect(item).toMatchObject({ entityType: 'WA_QUEUE', sendId: SEND, party, schoolId: SCHOOL });
      expect(item.entityKey).toBe(EntityKeyBuilder.waQueue(SCHOOL, NOW.toISOString(), SEND, party));
      expect(JSON.stringify(item)).not.toMatch(/977|phone/);
      expect(item.ttl).toBe(Math.floor(NOW.getTime() / 1000) + 30 * 86_400);
    }
  });

  it('skips staff and students, thread messages, a missing message and a muted category', async () => {
    expect((await run(msgRow, `staff:${USER}`)).r.reason).toBe('not_a_family');
    expect((await run(msgRow, `guardian:${USER}`, 'conv:x:1')).r.reason).toBe('not_a_system_message');
    expect((await run({}, `guardian:${USER}`)).r.reason).toBe('message_missing');
    const muted = { ...msgRow, [EntityKeyBuilder.messagePrefs(`guardian:${USER}`)]: { mutedCategories: ['billing'] } };
    const out = await run(muted, `guardian:${USER}`);
    expect(out.r.reason).toBe('category_muted');
    expect(out.sent).toHaveLength(0);
  });
});

describe('WhatsappQueueService.list', () => {
  const base = (g: any, extra: Record<string, any> = {}, party = `guardian:${USER}`) => {
    const q = queued(party);
    return {
      [q.entityKey]: q,
      [EntityKeyBuilder.systemMessage(SCHOOL, SEND)]: message,
      [EntityKeyBuilder.student(STUDENT)]: student(g),
      [EntityKeyBuilder.guardianLink(USER, STUDENT)]: { studentId: STUDENT },
      ...extra,
    };
  };
  const consentKey = EntityKeyBuilder.messageConsent(STUDENT, 'g-1', 'whatsapp');

  it('gives a wa.me link with the message filled in when consent covers the same number', async () => {
    const { svc } = service(base(guardian(), { [consentKey]: consent() }));
    const { items } = await svc.list(SCHOOL, undefined, ctx);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ guardianName: 'Sita Rai', studentName: 'Anil Rai', title: 'Fee reminder' });
    expect(items[0].link).toBe(`https://wa.me/9779800000000?text=${encodeURIComponent('Fee reminder\nTerm fee is due Friday.')}`);
    expect(items[0].blockedReason).toBeUndefined();
  });

  it('reaches a family with no login through the student\'s primary guardian', async () => {
    const rows = base(guardian({ userId: undefined }), { [consentKey]: consent() }, `family:${STUDENT}`);
    const { items } = await service(rows).svc.list(SCHOOL, undefined, ctx);
    expect(items[0].link).toContain('https://wa.me/9779800000000');
  });

  it('falls back from a contact-restricted primary guardian to another guardian for a family: party', async () => {
    const restricted = guardian({ isPrimary: true, contactRestricted: true });
    const other = guardian({ guardianId: 'g-2', isPrimary: false, phone: '+977 9822222222', userId: undefined });
    const rows = base(restricted, { [EntityKeyBuilder.messageConsent(STUDENT, 'g-2', 'whatsapp')]: consent({ phoneDigest: digest('9779822222222') }) }, `family:${STUDENT}`);
    (rows[EntityKeyBuilder.student(STUDENT)] as any).guardians = [restricted, other];
    const { items } = await service(rows).svc.list(SCHOOL, undefined, ctx);
    expect(items[0].link).toContain('https://wa.me/9779822222222');
  });

  it.each([
    ['no consent', guardian(), {}, 'no_consent'],
    ['withdrawn consent', guardian(), { [consentKey]: consent({ status: 'withdrawn' }) }, 'consent_withdrawn'],
    ['a changed number', guardian({ phone: '+977 9811111111' }), { [consentKey]: consent() }, 'consent_phone_changed'],
    ['a contact restriction', guardian({ contactRestricted: true }), { [consentKey]: consent() }, 'contact_restricted'],
    ['no phone', guardian({ phone: undefined }), { [consentKey]: consent() }, 'no_phone'],
    ['a local number', guardian({ phone: '9800000000' }), { [consentKey]: consent() }, 'phone_needs_country_code'],
  ])('gives no link for %s', async (_n, g, extra, reason) => {
    const { items } = await service(base(g, extra as never)).svc.list(SCHOOL, undefined, ctx);
    expect(items[0]).toMatchObject({ blockedReason: reason });
    expect(items[0].link).toBeUndefined();
  });

  it('hides families staff already handled, and refuses teachers and parents', async () => {
    const done = { [EntityKeyBuilder.waDone(SCHOOL, SEND, `guardian:${USER}`)]: { status: 'opened' } };
    expect((await service(base(guardian(), { ...done, [consentKey]: consent() })).svc.list(SCHOOL, undefined, ctx)).items).toEqual([]);
    for (const role of ['Teacher', 'Parent', 'Student']) {
      await expect(service(base(guardian()), role).svc.list(SCHOOL, undefined, ctx)).rejects.toBeInstanceOf(ForbiddenException);
    }
  });
});

describe('WhatsappQueueService.mark', () => {
  const party = `guardian:${USER}`;
  const dto = { schoolId: SCHOOL, sendId: SEND, party, queuedAt: NOW.toISOString(), status: 'opened' as const };
  const q = queued(party);
  const consentKey = EntityKeyBuilder.messageConsent(STUDENT, 'g-1', 'whatsapp');
  const linkable = (g = guardian(), extra: Record<string, any> = { [consentKey]: consent() }) => ({
    [q.entityKey]: q,
    [EntityKeyBuilder.systemMessage(SCHOOL, SEND)]: message,
    [EntityKeyBuilder.student(STUDENT)]: student(g),
    [EntityKeyBuilder.guardianLink(USER, STUDENT)]: { studentId: STUDENT },
    ...extra,
  });

  it('moves the family from the queue to the done record and audits it in the same transaction', async () => {
    const { svc, audit } = service(linkable());
    expect(await svc.mark(dto, ctx, NOW)).toEqual({ status: 'opened', alreadyDone: false });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put.Item).toMatchObject({ entityType: 'WA_DONE', status: 'opened', by: 'staff-user' });
    expect(items[0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(items[1].Delete.Key.entityKey).toBe(q.entityKey);
    expect(items[1].Delete.ConditionExpression).toBe('attribute_exists(entityKey)');
    expect(events[0]).toMatchObject({ action: 'WHATSAPP_QUEUE_MARKED', after: { status: 'opened', party } });
  });

  it('refuses to record "opened" for a family that has no link, but lets staff skip it', async () => {
    const blocked = linkable(guardian(), {});
    await expect(service(blocked).svc.mark(dto, ctx, NOW)).rejects.toMatchObject({ response: { code: 'WHATSAPP_NOT_LINKABLE', meta: { blockedReason: 'no_consent' } } });
    const r = service(blocked);
    expect(await r.svc.mark({ ...dto, status: 'skipped' }, ctx, NOW)).toEqual({ status: 'skipped', alreadyDone: false });
  });

  it('answers a repeat tap with what was recorded and changes nothing', async () => {
    const { svc, audit } = service({ [EntityKeyBuilder.waDone(SCHOOL, SEND, party)]: { status: 'skipped' } });
    expect(await svc.mark(dto, ctx, NOW)).toEqual({ status: 'skipped', alreadyDone: true });
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('refuses a family that is not on the queue, a lost race with another tap, and non-office roles', async () => {
    await expect(service({}).svc.mark(dto, ctx, NOW)).rejects.toMatchObject({ response: { code: 'WHATSAPP_NOT_QUEUED' } });
    const raced = service({ ...linkable(), });
    raced.audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    raced.ddb.getItem.mockImplementationOnce(async () => null).mockImplementationOnce(async () => q);
    await expect(raced.svc.mark({ ...dto, status: 'skipped' }, ctx, NOW)).rejects.toMatchObject({ response: { code: 'WHATSAPP_NOT_QUEUED' } });
    await expect(service(linkable(), 'Teacher').svc.mark(dto, ctx, NOW)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
