import { contactBlockOf } from '@app/common-utils';
import { createHash } from 'crypto';
import { ForbiddenException } from '@nestjs/common';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import { familyGuardian, WhatsappQueueAdapter, WhatsappQueueService, whatsappDigits } from './whatsapp-queue.service';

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

/** The caller's own staff record as identity returns it; `admin_staff` at the school is the office. */
const staffRecord = (role: string, over: Record<string, unknown> = {}) => ({ staffId: 'st-1', role, employmentStatus: 'active', primarySchoolId: SCHOOL, schoolAssignments: [{ schoolId: SCHOOL, isPrimary: true, role }], ...over });

function service(rows: Record<string, any>, role = 'Staff', staff: Record<string, unknown> | null = staffRecord('admin_staff')) {
  const { ddb, sent } = store(rows);
  const dataScope: any = { resolveScope: jest.fn().mockResolvedValue({ role }) };
  const audit: any = { commit: jest.fn().mockResolvedValue(undefined) };
  const identity: any = { getOwnStaffId: jest.fn().mockResolvedValue({ staffId: staff ? 'st-1' : undefined, failed: false }), getStaffIfExists: jest.fn().mockResolvedValue(staff), getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'), getUserDisplayName: jest.fn().mockResolvedValue('Mina Shrestha') };
  return { svc: new WhatsappQueueService(ddb, dataScope, audit, identity), sent, audit, ddb, identity };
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

  it('a queued message about a child closed to this adult is not listed under a sibling, and cannot be opened', async () => {
    const rows: Record<string, any> = base(guardian(), { [consentKey]: consent() });
    const messageKey = EntityKeyBuilder.systemMessage(SCHOOL, SEND);
    rows[messageKey] = { ...rows[messageKey], studentId: 'closed-child' };
    rows[EntityKeyBuilder.student('closed-child')] = { studentId: 'closed-child', primarySchoolId: SCHOOL, guardians: [guardian()], recordAccessBlocks: [{ guardianId: 'g-1', userId: USER }] };
    const { svc, audit } = service(rows);
    expect((await svc.list(SCHOOL, undefined, ctx)).items).toEqual([]);
    await expect(svc.mark({ schoolId: SCHOOL, sendId: SEND, party: `guardian:${USER}`, queuedAt: NOW.toISOString(), status: 'opened' } as never, ctx)).rejects.toMatchObject({ response: { code: 'WHATSAPP_NOT_LINKABLE' } });
    expect(audit.commit).not.toHaveBeenCalled();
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
    ['login', { userId: USER }],
    ['number', { phone: '9800000000' }],
  ])('gives no link when a sibling\'s entry marks the same %s', async (_n, marked) => {
    const sibling = { studentId: 'sib', primarySchoolId: SCHOOL, guardians: [{ guardianId: 'g-sib', firstName: 'Other', lastName: 'Name', contactRestricted: true, ...marked }] };
    const rows = base(guardian(), { [consentKey]: consent(), [EntityKeyBuilder.student('sib')]: sibling } as never);
    const { items } = await service(rows).svc.list(SCHOOL, undefined, ctx);
    expect(items[0]).toMatchObject({ blockedReason: 'contact_restricted' });
    expect(items[0].link).toBeUndefined();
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
    expect(items[2].Put.Item).toMatchObject({ entityType: 'WA_DONE_DAY', entityKey: EntityKeyBuilder.waDoneDay(SCHOOL, '2026-12-18', NOW.toISOString(), SEND, party), by: 'staff-user' });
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

describe('WhatsappQueueService with acadAbsenceQueueRoles on (#2373)', () => {
  const OTHER = '11111111-0000-4000-8000-000000000002';
  const consentKey = EntityKeyBuilder.messageConsent(STUDENT, 'g-1', 'whatsapp');
  const rows = () => {
    const mine = queued(`family:${STUDENT}`);
    const theirs = { ...queued(`family:${OTHER}`), entityKey: EntityKeyBuilder.waQueue(SCHOOL, '2026-12-18T09:00:00.000Z', SEND, `family:${OTHER}`), queuedAt: '2026-12-18T09:00:00.000Z' };
    return {
      [theirs.entityKey]: theirs,
      [mine.entityKey]: mine,
      [EntityKeyBuilder.systemMessage(SCHOOL, SEND)]: message,
      [EntityKeyBuilder.student(STUDENT)]: student(guardian({ userId: undefined })),
      [EntityKeyBuilder.student(OTHER)]: { ...student(guardian({ userId: undefined })), studentId: OTHER },
      [consentKey]: consent(),
      [EntityKeyBuilder.messageConsent(OTHER, 'g-1', 'whatsapp')]: consent(),
    };
  };
  const scoped = (role: string, studentIds?: string[], staff?: Record<string, unknown> | null) => {
    const s = service(rows(), role, staff);
    (s.svc as any).dataScope.resolveScope.mockResolvedValue({ role, ...(studentIds && { type: 'section', studentIds }) });
    return s;
  };
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAbsenceQueueRoles: 'on' } }); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('the office reads the whole queue with links and marks', async () => {
    for (const role of ['Staff', 'TenantAdmin']) {
      const { svc } = scoped(role);
      const out = await svc.list(SCHOOL, undefined, ctx);
      expect(out.items).toHaveLength(2);
      expect(out.items.every((i) => i.link)).toBe(true);
      expect(out.readOnly).toBeUndefined();
      const party = `family:${STUDENT}`;
      expect(await svc.mark({ schoolId: SCHOOL, sendId: SEND, party, queuedAt: NOW.toISOString(), status: 'skipped' }, ctx, NOW)).toEqual({ status: 'skipped', alreadyDone: false });
    }
  });

  it('the principal and vice principal read the whole queue without links and cannot mark', async () => {
    for (const role of ['Principal', 'VicePrincipal']) {
      const { svc, audit } = scoped(role);
      const out = await svc.list(SCHOOL, undefined, ctx);
      expect(out.readOnly).toBe(true);
      expect(out.items).toHaveLength(2);
      expect(out.items.some((i) => i.link)).toBe(false);
      await expect(svc.mark({ schoolId: SCHOOL, sendId: SEND, party: `family:${STUDENT}`, queuedAt: NOW.toISOString(), status: 'skipped' }, ctx, NOW))
        .rejects.toMatchObject({ response: { code: 'WHATSAPP_QUEUE_NOT_ALLOWED' } });
      expect(audit.commit).not.toHaveBeenCalled();
    }
  });

  it('a teacher reads only their own students\' families, looking past the first page, and cannot mark', async () => {
    const { svc, ddb } = scoped('Teacher', [STUDENT]);
    const r = rows();
    const all = [`family:${OTHER}`, `family:${STUDENT}`].map((party) => Object.values(r).find((x: any) => x.party === party));
    ddb.query.mockImplementation(async (_c: unknown, _t: string, _p: string, _f: unknown, _v: unknown, _n: unknown, _l: number, start?: Record<string, string>) =>
      start ? { items: [all[1]] } : { items: [all[0]], lastEvaluatedKey: Buffer.from(JSON.stringify({ tenantId: TENANT, entityKey: (all[0] as any).entityKey })).toString('base64') });
    const out = await svc.list(SCHOOL, 1, ctx);
    expect(out).toMatchObject({ readOnly: true, items: [{ party: `family:${STUDENT}` }] });
    expect(out.items[0].link).toBeUndefined();
    expect(ddb.query.mock.calls.filter((c: unknown[]) => c[2] !== 'STUDENT#')).toHaveLength(2);
    await expect(svc.mark({ schoolId: SCHOOL, sendId: SEND, party: `family:${STUDENT}`, queuedAt: NOW.toISOString(), status: 'skipped' }, ctx, NOW))
      .rejects.toMatchObject({ response: { code: 'WHATSAPP_QUEUE_NOT_ALLOWED' } });
  });

  it('refuses other roles', async () => {
    for (const role of ['Accountant', 'Counselor', 'Nurse', 'Parent', 'Student']) {
      await expect(scoped(role).svc.list(SCHOOL, undefined, ctx)).rejects.toMatchObject({ response: { code: 'WHATSAPP_QUEUE_NOT_ALLOWED' } });
    }
  });

  it('a Staff member who is not office staff neither reads nor marks; admin staff do, read with their own token', async () => {
    const mark = { schoolId: SCHOOL, sendId: SEND, party: `family:${STUDENT}`, queuedAt: NOW.toISOString(), status: 'skipped' as const };
    for (const staffRole of ['contractor', 'it_staff', 'librarian', 'support_staff']) {
      const { svc, audit } = scoped('Staff', undefined, staffRecord(staffRole));
      await expect(svc.list(SCHOOL, undefined, ctx)).rejects.toMatchObject({ response: { code: 'WHATSAPP_QUEUE_NOT_ALLOWED' } });
      await expect(svc.mark(mark, ctx, NOW)).rejects.toMatchObject({ response: { code: 'WHATSAPP_QUEUE_NOT_ALLOWED' } });
      expect(audit.commit).not.toHaveBeenCalled();
    }
    const office = scoped('Staff');
    expect((await office.svc.list(SCHOOL, undefined, ctx)).items).toHaveLength(2);
    expect(office.identity.getOwnStaffId).toHaveBeenCalledWith('staff-user', ctx);
    expect(office.identity.getStaffIfExists).toHaveBeenCalledWith('st-1', ctx);
  });

  it('office staff only at the school they work at, while employed; no staff record or a failed read is refused', async () => {
    const refused = [
      null,
      staffRecord('admin_staff', { primarySchoolId: 'other-school', schoolAssignments: [{ schoolId: 'other-school', isPrimary: true, role: 'admin_staff' }] }),
      staffRecord('admin_staff', { schoolAssignments: [{ schoolId: SCHOOL, isPrimary: true, role: 'support_staff' }] }),
      staffRecord('admin_staff', { employmentStatus: 'Terminated' }),
    ];
    for (const staff of refused) {
      await expect(scoped('Staff', undefined, staff).svc.list(SCHOOL, undefined, ctx)).rejects.toMatchObject({ response: { code: 'WHATSAPP_QUEUE_NOT_ALLOWED' } });
    }
    const failing = scoped('Staff');
    failing.identity.getStaffIfExists.mockRejectedValue(new Error('identity down'));
    await expect(failing.svc.list(SCHOOL, undefined, ctx)).rejects.toMatchObject({ response: { code: 'WHATSAPP_QUEUE_NOT_ALLOWED' } });
    const elsewherePrimary = staffRecord('teacher', { primarySchoolId: 'other-school', schoolAssignments: [{ schoolId: SCHOOL, isPrimary: false, role: 'admin_staff' }] });
    expect((await scoped('Staff', undefined, elsewherePrimary).svc.list(SCHOOL, undefined, ctx)).items).toHaveLength(2);
  });
});

describe('a guardian marked no contact on a sibling', () => {
  const mother = guardian({ userId: undefined });
  const sibling = { studentId: 'sibling', primarySchoolId: SCHOOL, firstName: 'Mira', lastName: 'Rai', guardians: [{ ...mother, guardianId: 'g-9', contactRestricted: true }] };

  it('is passed over on a family row for the other guardian', () => {
    const father = guardian({ guardianId: 'g-2', userId: undefined, firstName: 'Hari', phone: '+977 9811111111', isPrimary: false });
    const block = contactBlockOf(sibling.guardians);
    expect(familyGuardian({ guardians: [mother, father] } as any, block)?.guardianId).toBe('g-2');
    expect(familyGuardian({ guardians: [mother] } as any, block)?.guardianId).toBe('g-1');
  });

  it('gets no number on the queue', async () => {
    const q = queued(`family:${STUDENT}`);
    const { svc } = service({
      [q.entityKey]: q,
      [EntityKeyBuilder.systemMessage(SCHOOL, SEND)]: message,
      [EntityKeyBuilder.student(STUDENT)]: student(mother),
      [EntityKeyBuilder.student('sibling')]: sibling,
    });
    const { items: [item] } = await svc.list(SCHOOL, undefined, { tenantId: TENANT, userId: 'u', jwtToken: 'j', role: 'User' } as any);
    expect(item.blockedReason).toBe('contact_restricted');
    expect(item.link).toBeUndefined();
  });
});

describe('a mark held on a sibling\'s contact record', () => {
  it('blocks the only guardian even with another number and no login', async () => {
    const q = queued(`family:${STUDENT}`);
    const { svc } = service({
      [q.entityKey]: q,
      [EntityKeyBuilder.systemMessage(SCHOOL, SEND)]: message,
      [EntityKeyBuilder.student(STUDENT)]: student(guardian({ userId: undefined, contactId: 'c-1' })),
      [EntityKeyBuilder.student('sibling')]: { studentId: 'sibling', guardians: [guardian({ guardianId: 'g-9', userId: undefined, contactId: 'c-1', phone: '+977 9822222222', contactRestricted: true })] },
      [EntityKeyBuilder.messageConsent(STUDENT, 'g-1', 'whatsapp')]: consent(),
    });
    const { items: [item] } = await svc.list(SCHOOL, undefined, { tenantId: TENANT, userId: 'u', jwtToken: 'j', role: 'User' } as any);
    expect(item.blockedReason).toBe('contact_restricted');
    expect(item.link).toBeUndefined();
  });
});

describe('WhatsappQueueService.done', () => {
  const party = `guardian:${USER}`;
  const at = NOW.toISOString();
  const doneRow = { sendId: SEND, party, status: 'opened', by: 'staff-user', at };
  const rows = {
    [EntityKeyBuilder.waDoneDay(SCHOOL, '2026-12-18', at, SEND, party)]: doneRow,
    [EntityKeyBuilder.systemMessage(SCHOOL, SEND)]: message,
    [EntityKeyBuilder.student(STUDENT)]: student(guardian()),
    [EntityKeyBuilder.guardianLink(USER, STUDENT)]: { studentId: STUDENT },
  };

  it('lists the marks made today with the family and who did it, and no phone or link', async () => {
    const out = await service(rows).svc.done(SCHOOL, undefined, ctx, NOW);
    expect(out).toEqual({ date: '2026-12-18', items: [{ sendId: SEND, party, status: 'opened', at, title: 'Fee reminder', guardianName: 'Sita Rai', studentName: 'Anil Rai', byName: 'Mina Shrestha' }] });
    expect(JSON.stringify(out)).not.toMatch(/977|wa\.me/);
  });

  it('takes the day from the school clock', async () => {
    const out = await service(rows).svc.done(SCHOOL, undefined, ctx, new Date('2026-12-18T20:00:00.000Z'));
    expect(out).toEqual({ date: '2026-12-19', items: [] });
  });

  it('leaves out a guardian closed for the child the message is about', async () => {
    const closed = {
      ...rows,
      [EntityKeyBuilder.systemMessage(SCHOOL, SEND)]: { ...message, studentId: STUDENT },
      [EntityKeyBuilder.student(STUDENT)]: { ...student(guardian()), recordAccessBlocks: [{ userId: USER }] },
    };
    expect((await service(closed).svc.done(SCHOOL, undefined, ctx, NOW)).items).toEqual([]);
  });

  it('shows a teacher only their own students\' families', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAbsenceQueueRoles: 'on' } });
    const other = '11111111-0000-4000-8000-000000000002';
    const two = {
      ...rows,
      [EntityKeyBuilder.waDoneDay(SCHOOL, '2026-12-18', at, SEND, `family:${STUDENT}`)]: { ...doneRow, party: `family:${STUDENT}` },
      [EntityKeyBuilder.waDoneDay(SCHOOL, '2026-12-18', at, SEND, `family:${other}`)]: { ...doneRow, party: `family:${other}` },
      [EntityKeyBuilder.student(other)]: { ...student(guardian({ userId: undefined })), studentId: other },
    };
    const s = service(two, 'Teacher', null);
    (s.svc as any).dataScope.resolveScope.mockResolvedValue({ role: 'Teacher', type: 'section', studentIds: [other] });
    try {
      expect((await s.svc.done(SCHOOL, undefined, ctx, NOW)).items.map((i) => i.party)).toEqual([`family:${other}`]);
    } finally {
      delete process.env.CORE_FLAGS_JSON;
    }
  });

  it('refuses a teacher account without queue access', async () => {
    await expect(service(rows, 'Teacher', null).svc.done(SCHOOL, undefined, ctx, NOW)).rejects.toThrow(ForbiddenException);
  });
});
