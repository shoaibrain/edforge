/**
 * #1798 — conversations (staff to staff): membership, numbering, retries,
 * the inbox, read positions, and who is refused.
 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, type ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import { ConversationsController } from './conversations.controller';
import { ConversationsFlagGuard } from './conversations-flag.guard';
import { CONVERSATION_IDLE_HIDE_DAYS, CONVERSATION_PAGE, ConversationsService } from './conversations.service';

const TENANT = 'tenant-a';
const SCHOOL = '33333333-0000-4000-8000-000000000001';
const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ME = `staff:${sid(1)}`;
const cid = (n: number) => `99999999-0000-4000-8000-${String(n).padStart(12, '0')}`;
const context = (userId = 'u-1') => ({ tenantId: TENANT, userId, jwtToken: 'j', role: 'User' }) as never;
const T0 = new Date('2026-12-17T10:00:00.000Z');

type Row = Record<string, unknown> & { tenantId: string; entityKey: string };

/** An in-memory table with the few DynamoDB behaviours the service relies on. */
function fakeDdb() {
  const rows = new Map<string, Row>();
  const k = (t: string, e: string) => `${t}|${e}`;
  const cond = (row: Row | undefined, expr: string | undefined, values: Record<string, unknown> = {}): boolean => {
    if (!expr) return true;
    if (expr.includes(' AND ')) return expr.split(' AND ').every((part) => cond(row, part, values));
    if (expr === '(attribute_not_exists(officeVersion) OR officeVersion = :ov)') return !!row && (row.officeVersion === undefined || row.officeVersion === values[':ov']);
    if (expr === 'officeVersion = :ov') return !!row && row.officeVersion === values[':ov'];
    if (expr === 'attribute_not_exists(entityKey)') return !row;
    if (expr === 'attribute_exists(entityKey)') return !!row;
    if (expr === 'attState = :pending') return !!row && row.attState === values[':pending'];
    if (expr === 'lastSeq = :cur') return !!row && row.lastSeq === values[':cur'];
    if (expr === 'lastReadSeq < :seq') return !!row && (row.lastReadSeq as number) < (values[':seq'] as number);
    throw new Error(`unsupported condition ${expr}`);
  };
  const applySet = (row: Row, expr: string, values: Record<string, unknown>, names: Record<string, string> = {}) => {
    // DynamoDB rejects reserved words (ttl) used bare; every placeholder must be defined.
    if (/(^|[\s,])ttl\s*=/.test(expr)) throw new Error('ValidationException: reserved keyword: ttl');
    for (const part of expr.replace(/^SET /, '').split(',')) {
      const [rawName, value] = part.split('=').map((s) => s.trim());
      if (rawName.startsWith('#') && !names[rawName]) throw new Error(`ValidationException: undefined attribute name ${rawName}`);
      (row as Record<string, unknown>)[names[rawName] ?? rawName] = values[value];
    }
  };
  const err = (name: string) => Object.assign(new Error(name), { name });
  const ddb = {
    getSystemClient: () => ({}),
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c: unknown, t: string, e: string) => rows.get(k(t, e)) ?? null),
    putItem: jest.fn(async (_c: unknown, item: Row) => { rows.set(k(item.tenantId, item.entityKey), { ...item }); }),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ tenantId: string; entityKey: string }>) => keys.map((x) => rows.get(k(x.tenantId, x.entityKey))).filter(Boolean)),
    query: jest.fn(async (_c: unknown, t: string, prefix: string, _f?: unknown, _v?: unknown, _n?: unknown, limit = 1000, start?: { entityKey: string }) => {
      const all = [...rows.values()].filter((r) => r.tenantId === t && r.entityKey.startsWith(prefix)).sort((a, b) => a.entityKey.localeCompare(b.entityKey))
        .filter((r) => !start || r.entityKey > start.entityKey);
      const items = all.slice(0, limit);
      return { items, hasMore: all.length > limit, lastEvaluatedKey: all.length > limit ? Buffer.from(JSON.stringify({ tenantId: t, entityKey: items[items.length - 1].entityKey })).toString('base64') : undefined };
    }),
    updateItem: jest.fn(async (_c: unknown, t: string, e: string, expr: string, values: Record<string, unknown>, condition?: string, names?: Record<string, string>) => {
      const row = rows.get(k(t, e));
      if (!cond(row, condition, values)) throw err('ConditionalCheckFailedException');
      applySet(row as Row, expr, values, names);
    }),
    transactWrite: jest.fn(async (_c: unknown, items: Array<Record<string, any>>) => {
      for (const it of items) {
        if (it.Put) { if (!cond(rows.get(k(it.Put.Item.tenantId, it.Put.Item.entityKey)), it.Put.ConditionExpression)) throw err('TransactionCanceledException'); }
        else if (it.Update && !cond(rows.get(k(it.Update.Key.tenantId, it.Update.Key.entityKey)), it.Update.ConditionExpression, it.Update.ExpressionAttributeValues)) throw err('TransactionCanceledException');
      }
      for (const it of items) {
        if (it.Put) rows.set(k(it.Put.Item.tenantId, it.Put.Item.entityKey), { ...it.Put.Item });
        else applySet(rows.get(k(it.Update.Key.tenantId, it.Update.Key.entityKey)) as Row, it.Update.UpdateExpression, it.Update.ExpressionAttributeValues, it.Update.ExpressionAttributeNames);
      }
    }),
  };
  return { ddb, rows };
}

const STUDENT = sid(50);
const OTHER_CHILD = sid(51);
const G1 = sid(60);
const G2 = sid(61);

function build(opts: { party?: string; staffAtSchool?: Set<string>; studentIds?: string[]; teachers?: Set<string> } = {}) {
  const { ddb, rows } = fakeDdb();
  const k = (e: string) => `${TENANT}|${e}`;
  const student = (id: string, firstName: string) => ({
    tenantId: TENANT, entityKey: EntityKeyBuilder.student(id), studentId: id, firstName, lastName: 'Rai', status: 'active',
    guardians: [{ userId: G1, firstName: 'Gita', lastName: 'Rai' }, { userId: G2, firstName: 'Hari', lastName: 'Rai' }, { firstName: 'No', lastName: 'Login' }],
  });
  rows.set(k(EntityKeyBuilder.student(STUDENT)), student(STUDENT, 'Sam') as never);
  rows.set(k(EntityKeyBuilder.student(OTHER_CHILD)), student(OTHER_CHILD, 'Tia') as never);
  const party = { party: jest.fn().mockResolvedValue(opts.party ?? ME) };
  const scope: { studentIds: string[]; role?: string } = { studentIds: opts.studentIds ?? [] };
  const dataScope = { resolveScope: jest.fn(async () => scope) };
  const teachers = { set: opts.teachers ?? new Set<string>() };
  const childTeachers = { teachingStaffIds: jest.fn(async () => teachers.set) };
  const staffAt = opts.staffAtSchool ?? new Set([sid(1), sid(2), sid(3), sid(4)]);
  const identity = {
    getStaffIfExists: jest.fn(async (id: string) => (staffAt.has(id) ? { staffId: id, firstName: `Name${id.slice(-2)}`, lastSurname: 'Teacher', primarySchoolId: SCHOOL, employmentStatus: 'Active' } : null)),
    getStaffNames: jest.fn(async (_school: string, ids: string[]) => new Map(ids.filter((id) => staffAt.has(id)).map((id) => [id, { name: `Name${id.slice(-2)} Teacher`, role: 'teacher' }]))),
  };
  const systemMessages = { send: jest.fn().mockResolvedValue({ status: 'queued', sendId: 'x', recipients: 1 }) };
  const audit = { commit: jest.fn().mockResolvedValue('committed') };
  const storage = {
    uploadUrl: jest.fn(async () => 'https://upload.example/x'),
    downloadUrl: jest.fn(async () => 'https://download.example/x'),
    head: jest.fn(async () => ({ contentType: 'application/pdf', contentLength: 1000 }) as { contentType?: string; contentLength?: number } | null),
    scanState: jest.fn(async () => 'clean' as 'clean' | 'pending' | 'rejected' | null),
    copy: jest.fn(async () => undefined),
  };
  const svc = new ConversationsService(ddb as never, party as never, identity as never, systemMessages as never, dataScope as never, childTeachers as never, audit as never, storage as never);
  /** Acts as someone else on the next calls. */
  const as = (p: string, studentIds: string[] = []) => { party.party.mockResolvedValue(p); scope.studentIds = studentIds; };
  return { svc, rows, ddb, party, identity, systemMessages, scope, teachers, childTeachers, audit, storage, as };
}

const startDirect = (svc: ConversationsService, other = 2, n = 1, now = T0) =>
  svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'staff', id: sid(other) }], text: 'Hello', clientMessageId: cid(n) }, context(), now);

describe('starting a conversation', () => {
  it('creates a direct conversation with the first message, a link per member, and "New message" to the other person only', async () => {
    const { svc, rows, systemMessages } = build();
    const r = await startDirect(svc);
    expect(r.message).toMatchObject({ seq: 1, text: 'Hello', sender: { kind: 'staff', id: sid(1) } });
    expect(r.conversation).toMatchObject({ kind: 'direct', lastSeq: 1, unread: 0 });
    const keys = [...rows.keys()];
    expect(keys.filter((x) => x.includes('|MY_CONV#'))).toHaveLength(2);
    expect(keys.some((x) => x.includes('|CONV_DIRECT#'))).toBe(true);
    expect(systemMessages.send).toHaveBeenCalledTimes(1);
    const [ctx, input] = systemMessages.send.mock.calls[0];
    expect(ctx).toEqual({ tenantId: TENANT });
    expect(input).toMatchObject({ source: 'messages.new', recipients: [`staff:${sid(2)}`], body: 'New message', channels: ['push'] });
    expect(JSON.stringify(input)).not.toContain('Hello');
  });

  it('a retry with the same client message id answers the first result and sends nothing twice', async () => {
    const { svc, systemMessages } = build();
    const a = await startDirect(svc);
    const b = await startDirect(svc);
    expect(b.conversation.conversationId).toBe(a.conversation.conversationId);
    expect(b.message.seq).toBe(1);
    expect(systemMessages.send).toHaveBeenCalledTimes(1);
  });

  it('a second direct start with the same person adds to the existing conversation', async () => {
    const { svc } = build();
    const a = await startDirect(svc, 2, 1);
    const b = await startDirect(svc, 2, 2);
    expect(b.conversation.conversationId).toBe(a.conversation.conversationId);
    expect(b.message.seq).toBe(2);
  });

  it('a group takes a title and up to everyone named, each as a member', async () => {
    const { svc } = build();
    const r = await svc.start({ schoolId: SCHOOL, kind: 'group', title: 'Grade 6', parties: [{ kind: 'staff', id: sid(2) }, { kind: 'staff', id: sid(3) }], text: 'Hi all', clientMessageId: cid(1) }, context(), T0);
    expect(r.conversation.members).toHaveLength(3);
    expect(r.conversation.title).toBe('Grade 6');
  });

  it('refuses yourself, someone who is not staff at this school, a non-staff party, and non-staff callers', async () => {
    const { svc } = build();
    await expect(svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'staff', id: sid(1) }], text: 'x', clientMessageId: cid(1) }, context(), T0)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'staff', id: sid(99) }], text: 'x', clientMessageId: cid(1) }, context(), T0)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'guardian', id: G1 }], text: 'x', clientMessageId: cid(1) }, context(), T0)).rejects.toBeInstanceOf(BadRequestException);
    const parent = build({ party: `guardian:${G1}`, studentIds: [STUDENT] });
    await expect(startDirect(parent.svc)).rejects.toBeInstanceOf(BadRequestException);
    const none = build();
    none.party.party.mockResolvedValue(undefined);
    await expect(startDirect(none.svc)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a staff member who left the school cannot be messaged', async () => {
    const { svc, identity } = build();
    identity.getStaffIfExists.mockResolvedValueOnce({ staffId: sid(2), firstName: 'A', lastSurname: 'B', primarySchoolId: SCHOOL, employmentStatus: 'Terminated' } as never);
    await expect(startDirect(svc)).rejects.toBeInstanceOf(BadRequestException);
    identity.getStaffIfExists.mockResolvedValueOnce({ staffId: sid(2), firstName: 'A', lastSurname: 'B', primarySchoolId: 'other-school', employmentStatus: 'Active' } as never);
    await expect(startDirect(svc)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('sending, reading and the inbox', () => {
  async function seeded() {
    const h = build();
    const first = await startDirect(h.svc);
    const conversationId = first.conversation.conversationId;
    return { ...h, conversationId };
  }

  it('numbers messages one after another, and the sender has read their own', async () => {
    const { svc, conversationId, as, rows } = await seeded();
    const m = await svc.send(conversationId, { schoolId: SCHOOL, text: 'Second', clientMessageId: cid(2) }, context(), T0);
    expect(m.seq).toBe(2);
    const list = await svc.list({ schoolId: SCHOOL }, context(), T0);
    expect(list.items[0]).toMatchObject({ lastSeq: 2, unread: 0, lastMessagePreview: 'Second' });
    expect(list.items[0].lastSender).toEqual({ kind: 'you' });
    const name = list.items[0].members.find((x) => x.party.id === list.items[0].members[0].party.id)!.label;
    as(`staff:${sid(2)}`);
    expect((await svc.list({ schoolId: SCHOOL }, context('u-2'), T0)).items[0].lastSender).toEqual({ kind: 'member', name });
    // A row written before the sender was recorded, or since by older code, names no one.
    (rows.get(`${TENANT}|${EntityKeyBuilder.conversation(SCHOOL, conversationId)}`) as unknown as { lastSeq: number }).lastSeq += 1;
    expect((await svc.list({ schoolId: SCHOOL }, context('u-2'), T0)).items[0].lastSender).toBeUndefined();
  });

  it('the other person sees the unread count, reads up to a message, and a stale read never moves it back', async () => {
    const { svc, party, conversationId } = await seeded();
    await svc.send(conversationId, { schoolId: SCHOOL, text: 'Second', clientMessageId: cid(2) }, context(), T0);
    party.party.mockResolvedValue(`staff:${sid(2)}`);
    expect((await svc.list({ schoolId: SCHOOL }, context('u-2'), T0)).items[0].unread).toBe(2);
    await svc.markRead(conversationId, { schoolId: SCHOOL, seq: 2 }, context('u-2'));
    await svc.markRead(conversationId, { schoolId: SCHOOL, seq: 1 }, context('u-2'));
    expect((await svc.list({ schoolId: SCHOOL }, context('u-2'), T0)).items[0].unread).toBe(0);
    const page = await svc.messages(conversationId, { schoolId: SCHOOL }, context('u-2'));
    expect(page.reads.find((r) => r.party.id === sid(2))?.lastReadSeq).toBe(2);
    await expect(svc.markRead(conversationId, { schoolId: SCHOOL, seq: 9 }, context('u-2'))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('reading refreshes the reader\'s own ttl even when the position does not move', async () => {
    const { svc, rows, party, conversationId } = await seeded();
    party.party.mockResolvedValue(`staff:${sid(2)}`);
    const link = [...rows.values()].find((r) => r.entityKey.startsWith(`MY_CONV#staff:${sid(2)}#`))!;
    await svc.markRead(conversationId, { schoolId: SCHOOL, seq: 1 }, context('u-2'));
    link.ttl = 1;
    await svc.markRead(conversationId, { schoolId: SCHOOL, seq: 1 }, context('u-2'));
    expect(link.ttl).toBeGreaterThan(1_700_000_000);
  });

  it('a retried send answers the first message and does not number a second', async () => {
    const { svc, conversationId, systemMessages } = await seeded();
    const a = await svc.send(conversationId, { schoolId: SCHOOL, text: 'Second', clientMessageId: cid(2) }, context(), T0);
    const b = await svc.send(conversationId, { schoolId: SCHOOL, text: 'Second', clientMessageId: cid(2) }, context(), T0);
    expect(b.seq).toBe(a.seq);
    expect((await svc.messages(conversationId, { schoolId: SCHOOL }, context())).items).toHaveLength(2);
    expect(systemMessages.send).toHaveBeenCalledTimes(1);
  });

  it('pushes once while a thread has unread messages, reminds every fifth, and again after a read', async () => {
    const { svc, conversationId, systemMessages, as } = await seeded();
    const send = (n: number) => svc.send(conversationId, { schoolId: SCHOOL, text: `m${n}`, clientMessageId: cid(100 + n) }, context(), T0);
    for (let n = 2; n <= 7; n++) await send(n);
    // message 1 pushed (nothing unread before it); 2..5 stay quiet; 6 is the fifth unread, so it reminds; 7 is quiet
    expect(systemMessages.send.mock.calls.map((c) => c[1].dedupeKey.split(':')[1])).toEqual(['1', '6']);
    as(`staff:${sid(2)}`);
    await svc.markRead(conversationId, { schoolId: SCHOOL, seq: 7 }, context('u-2'));
    as(ME);
    await send(8);
    expect(systemMessages.send.mock.calls.map((c) => c[1].dedupeKey.split(':')[1])).toEqual(['1', '6', '8']);
  });

  it('two sends that race for the same number both land, one after the other', async () => {
    const { svc, conversationId, ddb } = await seeded();
    const real = ddb.getItem.getMockImplementation()!;
    let stale = 0;
    // The first read of the conversation by the second sender is stale (it still sees lastSeq 1).
    ddb.getItem.mockImplementation(async (c: unknown, t: string, e: string) => {
      const row = await real(c, t, e);
      if (row && (row as { entityType?: string }).entityType === 'CONV' && stale++ === 1) return { ...row, lastSeq: 1 };
      return row;
    });
    const a = await svc.send(conversationId, { schoolId: SCHOOL, text: 'A', clientMessageId: cid(2) }, context(), T0);
    const b = await svc.send(conversationId, { schoolId: SCHOOL, text: 'B', clientMessageId: cid(3) }, context(), T0);
    expect([a.seq, b.seq]).toEqual([2, 3]);
  });

  it('messages come newest first with a way back to older ones', async () => {
    const { svc, conversationId } = await seeded();
    for (let i = 2; i <= 5; i++) await svc.send(conversationId, { schoolId: SCHOOL, text: `m${i}`, clientMessageId: cid(i) }, context(), T0);
    const first = await svc.messages(conversationId, { schoolId: SCHOOL, limit: 2 }, context());
    expect(first.items.map((m) => m.seq)).toEqual([5, 4]);
    expect(first.nextBefore).toBe(4);
    const older = await svc.messages(conversationId, { schoolId: SCHOOL, limit: 10, before: first.nextBefore }, context());
    expect(older.items.map((m) => m.seq)).toEqual([3, 2, 1]);
    expect(older.nextBefore).toBeUndefined();
  });

  it('a person outside the conversation gets a 404 for every read and write', async () => {
    const { svc, party, conversationId } = await seeded();
    party.party.mockResolvedValue(`staff:${sid(3)}`);
    await expect(svc.messages(conversationId, { schoolId: SCHOOL }, context('u-3'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.send(conversationId, { schoolId: SCHOOL, text: 'x', clientMessageId: cid(8) }, context('u-3'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.markRead(conversationId, { schoolId: SCHOOL, seq: 1 }, context('u-3'))).rejects.toBeInstanceOf(NotFoundException);
    expect((await svc.list({ schoolId: SCHOOL }, context('u-3'), T0)).items).toEqual([]);
  });

  it('a reply to a message that does not exist is refused', async () => {
    const { svc, conversationId } = await seeded();
    await expect(svc.send(conversationId, { schoolId: SCHOOL, text: 'x', clientMessageId: cid(2), replyToSeq: 9 }, context(), T0)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a notification failure never fails the send', async () => {
    const { svc, conversationId, systemMessages } = await seeded();
    systemMessages.send.mockRejectedValue(new Error('down'));
    await expect(svc.send(conversationId, { schoolId: SCHOOL, text: 'x', clientMessageId: cid(2) }, context(), T0)).resolves.toMatchObject({ seq: 2 });
  });

  it('gives up with a conflict when the conversation stays busy', async () => {
    const { svc, conversationId, ddb } = await seeded();
    ddb.transactWrite.mockRejectedValue(Object.assign(new Error('c'), { name: 'TransactionCanceledException' }));
    await expect(svc.send(conversationId, { schoolId: SCHOOL, text: 'x', clientMessageId: cid(2) }, context(), T0)).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('the inbox list', () => {
  it('sorts newest first, hides conversations idle for 90 days, and pages with a stable cursor', async () => {
    const { svc } = build();
    const day = 86_400_000;
    for (let i = 0; i < CONVERSATION_PAGE + 3; i++) {
      await svc.start({ schoolId: SCHOOL, kind: 'group', title: `g${i}`, parties: [{ kind: 'staff', id: sid(2) }], text: 'hi', clientMessageId: cid(100 + i) }, context(), new Date(T0.getTime() - i * 60_000));
    }
    await svc.start({ schoolId: SCHOOL, kind: 'group', title: 'old', parties: [{ kind: 'staff', id: sid(3) }], text: 'hi', clientMessageId: cid(500) }, context(), new Date(T0.getTime() - (CONVERSATION_IDLE_HIDE_DAYS + 1) * day));
    const first = await svc.list({ schoolId: SCHOOL }, context(), T0);
    expect(first.items).toHaveLength(CONVERSATION_PAGE);
    expect(first.items[0].title).toBe('g0');
    expect(first.cursor).toBeDefined();
    const second = await svc.list({ schoolId: SCHOOL, cursor: first.cursor }, context(), T0);
    expect(second.items.map((c) => c.title)).toEqual(['g50', 'g51', 'g52']);
    expect(second.cursor).toBeUndefined();
    await expect(svc.list({ schoolId: SCHOOL, cursor: 'not-a-cursor' }, context(), T0)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ConversationsFlagGuard', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  afterEach(() => {
    if (saved === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = saved;
  });
  const ctx = (user?: { tenantId?: string }) => ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as unknown as ExecutionContext;
  const flags = (value: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: value }); };

  it('404s when off, unset or without a verified tenant, and passes only for the tenant it is on for', async () => {
    const guard = new ConversationsFlagGuard();
    for (const f of [{}, { acadConversations: 'off' }, { acadConversations: 'warn' }]) {
      flags(f);
      await expect(guard.canActivate(ctx({ tenantId: TENANT }))).rejects.toBeInstanceOf(NotFoundException);
    }
    flags({ [`acadConversations@tenant:${TENANT}`]: 'on' });
    await expect(guard.canActivate(ctx({ tenantId: TENANT }))).resolves.toBe(true);
    await expect(guard.canActivate(ctx({ tenantId: 'tenant-b' }))).rejects.toBeInstanceOf(NotFoundException);
    await expect(guard.canActivate(ctx())).rejects.toBeInstanceOf(NotFoundException);
  });

  it('the controller applies the sign-in guard, then the flag guard, to every route', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ConversationsController)).toEqual([JwtAuthGuard, ConversationsFlagGuard]);
  });
});

describe('families and students', () => {
  const T = sid(2); // a teacher of the child
  const startFamily = (svc: ConversationsService, other: { kind: 'staff' | 'guardian' | 'student'; id: string }, studentId: string | undefined, n = 1) =>
    svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [other], studentId, text: 'Hello', clientMessageId: cid(n) }, context(), T0);
  const family = () => build({ party: `guardian:${G1}`, studentIds: [STUDENT], teachers: new Set([T]) });

  it('a guardian messages a teacher of their child, about that child; the child is not added', async () => {
    const { svc, systemMessages } = family();
    const r = await startFamily(svc, { kind: 'staff', id: T }, STUDENT);
    expect(r.conversation.studentId).toBe(STUDENT);
    expect(r.conversation.members.map((m) => m.party)).toEqual([{ kind: 'guardian', id: G1 }, { kind: 'staff', id: T }]);
    expect(systemMessages.send.mock.calls[0][1]).toMatchObject({ recipients: [`staff:${T}`], body: 'New message' });
  });

  it('a family caller gets the teacher name from the names read, never the staff record', async () => {
    const { svc, identity } = family();
    const r = await startFamily(svc, { kind: 'staff', id: T }, STUDENT);
    expect(r.conversation.members.find((m) => m.party.kind === 'staff')?.label).toBe(`Name${T.slice(-2)} Teacher`);
    expect(identity.getStaffNames).toHaveBeenCalledWith(SCHOOL, [T], expect.anything());
    expect(identity.getStaffIfExists).not.toHaveBeenCalled();
  });

  it('a names read that fails is 503 STAFF_NAMES_UNAVAILABLE, and a teacher it does not name is not at the school', async () => {
    const h = family();
    h.identity.getStaffNames.mockRejectedValueOnce(new Error('disabled'));
    await expect(startFamily(h.svc, { kind: 'staff', id: T }, STUDENT)).rejects.toMatchObject({ status: 503, response: { code: 'STAFF_NAMES_UNAVAILABLE' } });
    h.identity.getStaffNames.mockResolvedValueOnce(new Map());
    await expect(startFamily(h.svc, { kind: 'staff', id: T }, STUDENT, 2)).rejects.toMatchObject({ response: { code: 'CONVERSATION_PARTY_UNKNOWN' } });
  });

  it('refuses a child who is not theirs, a teacher who does not teach the child, and a missing child', async () => {
    const { svc, teachers } = family();
    await expect(startFamily(svc, { kind: 'staff', id: T }, OTHER_CHILD)).rejects.toMatchObject({ response: { code: 'CONVERSATION_NOT_YOUR_CHILD' } });
    await expect(startFamily(svc, { kind: 'staff', id: T }, undefined)).rejects.toMatchObject({ response: { code: 'CONVERSATION_STUDENT_REQUIRED' } });
    teachers.set = new Set([sid(3)]);
    await expect(startFamily(svc, { kind: 'staff', id: T }, STUDENT)).rejects.toMatchObject({ response: { code: 'CONVERSATION_NOT_CHILDS_TEACHER' } });
  });

  it('a guardian starts a conversation only when their own entry allows it', async () => {
    const h = family();
    const key = `${TENANT}|${EntityKeyBuilder.student(STUDENT)}`;
    const row = h.rows.get(key) as unknown as { guardians: Array<Record<string, unknown>> };
    row.guardians = row.guardians.map((g) => (g.userId === G1 ? { ...g, contactRestricted: true } : g));
    await expect(startFamily(h.svc, { kind: 'staff', id: T }, STUDENT)).rejects.toMatchObject({ response: { code: 'CONVERSATION_PARTY_NOT_ALLOWED' } });
    expect(h.identity.getStaffNames).not.toHaveBeenCalled();
  });

  it('every entry the person has on the child must allow it', async () => {
    const h = family();
    const key = `${TENANT}|${EntityKeyBuilder.student(STUDENT)}`;
    const row = h.rows.get(key) as unknown as { guardians: Array<Record<string, unknown>> };
    row.guardians = [...row.guardians, { userId: G1, firstName: 'Gita', lastName: 'Rai', contactRestricted: true }];
    await expect(startFamily(h.svc, { kind: 'staff', id: T }, STUDENT)).rejects.toMatchObject({ response: { code: 'CONVERSATION_PARTY_NOT_ALLOWED' } });
  });

  it('a student messages their own teacher; each guardian with a login watches read-only and is not pushed', async () => {
    const h = build({ party: `student:${STUDENT}`, studentIds: [STUDENT], teachers: new Set([T]) });
    const r = await startFamily(h.svc, { kind: 'staff', id: T }, STUDENT);
    expect(r.conversation.members.filter((m) => m.readOnly).map((m) => m.party.id).sort()).toEqual([G1, G2].sort());
    expect(h.systemMessages.send.mock.calls[0][1].recipients).toEqual([`staff:${T}`]);
    const id = r.conversation.conversationId;
    h.as(`guardian:${G2}`, [STUDENT]);
    expect((await h.svc.list({ schoolId: SCHOOL }, context('g2'), T0)).items[0]).toMatchObject({ readOnly: true, unread: 1 });
    expect((await h.svc.messages(id, { schoolId: SCHOOL }, context('g2'))).items).toHaveLength(1);
    await h.svc.markRead(id, { schoolId: SCHOOL, seq: 1 }, context('g2'));
    await expect(h.svc.send(id, { schoolId: SCHOOL, text: 'x', clientMessageId: cid(9) }, context('g2'), T0)).rejects.toMatchObject({ response: { code: 'CONVERSATION_READ_ONLY' } });
    h.as(`staff:${T}`);
    await h.svc.send(id, { schoolId: SCHOOL, text: 'Hi Sam', clientMessageId: cid(10) }, context('t'), T0);
    expect(h.systemMessages.send.mock.calls[1][1].recipients).toEqual([`student:${STUDENT}`]);
  });

  it('a teacher is refused a guardian under a custody or no-contact restriction, even when the id is sent directly', async () => {
    const h = build({ party: `staff:${T}`, teachers: new Set([T]) });
    const key = `${TENANT}|${EntityKeyBuilder.student(STUDENT)}`;
    const row = h.rows.get(key) as unknown as { guardians: Array<Record<string, unknown>> };
    row.guardians = row.guardians.map((g) => (g.userId === G2 ? { ...g, contactRestricted: true } : g));
    await expect(startFamily(h.svc, { kind: 'guardian', id: G2 }, STUDENT, 1)).rejects.toMatchObject({ response: { code: 'CONVERSATION_PARTY_NOT_ALLOWED' } });
    await expect(startFamily(h.svc, { kind: 'guardian', id: G1 }, STUDENT, 2)).resolves.toBeDefined();
    const r = await startFamily(h.svc, { kind: 'student', id: STUDENT }, STUDENT, 3);
    expect(r.conversation.members.filter((m) => m.readOnly).map((m) => m.party.id)).toEqual([G1]);
  });

  it('a teacher cannot post to a guardian once a sibling\'s record marks them', async () => {
    const h = build({ party: `staff:${T}`, teachers: new Set([T]) });
    const r = await startFamily(h.svc, { kind: 'guardian', id: G2 }, STUDENT, 1);
    const sibling = h.rows.get(`${TENANT}|${EntityKeyBuilder.student(OTHER_CHILD)}`) as unknown as { guardians: Array<Record<string, unknown>> };
    sibling.guardians = sibling.guardians.map((g) => (g.userId === G2 ? { ...g, contactRestricted: true } : g));
    await expect(h.svc.send(r.conversation.conversationId, { schoolId: SCHOOL, text: 'x', clientMessageId: cid(2) }, context(), T0))
      .rejects.toMatchObject({ response: { code: 'CONVERSATION_GUARDIAN_RESTRICTED' } });
  });

  it('a teacher cannot start a conversation about a child who has left the school', async () => {
    const h = build({ party: `staff:${T}`, teachers: new Set([T]) });
    (h.rows.get(`${TENANT}|${EntityKeyBuilder.student(STUDENT)}`) as unknown as { status: string }).status = 'withdrawn';
    await expect(startFamily(h.svc, { kind: 'guardian', id: G1 }, STUDENT, 1)).rejects.toMatchObject({ response: { code: 'CONVERSATION_PARTY_UNKNOWN' } });
  });

  it('a guardian with a contact restriction does not watch the child\'s conversation', async () => {
    const h = build({ party: `student:${STUDENT}`, studentIds: [STUDENT], teachers: new Set([T]) });
    const row = h.rows.get(`${TENANT}|${EntityKeyBuilder.student(STUDENT)}`) as unknown as { guardians: Array<Record<string, unknown>> };
    row.guardians[1].contactRestricted = true;
    const r = await startFamily(h.svc, { kind: 'staff', id: T }, STUDENT);
    expect(r.conversation.members.filter((m) => m.readOnly).map((m) => m.party.id)).toEqual([G1]);
  });

  it('a teacher of the child messages the child or one of their guardians, and no one else', async () => {
    const h = build({ party: `staff:${T}`, teachers: new Set([T]) });
    expect((await startFamily(h.svc, { kind: 'guardian', id: G1 }, STUDENT, 1)).conversation.members[1].label).toBe('Gita Rai');
    await startFamily(h.svc, { kind: 'student', id: STUDENT }, STUDENT, 2);
    await expect(startFamily(h.svc, { kind: 'guardian', id: sid(77) }, STUDENT, 3)).rejects.toMatchObject({ response: { code: 'CONVERSATION_PARTY_NOT_ALLOWED' } });
    await expect(startFamily(h.svc, { kind: 'student', id: OTHER_CHILD }, STUDENT, 4)).rejects.toMatchObject({ response: { code: 'CONVERSATION_PARTY_NOT_ALLOWED' } });
    h.teachers.set = new Set();
    await expect(startFamily(h.svc, { kind: 'guardian', id: G1 }, STUDENT, 5)).rejects.toMatchObject({ response: { code: 'CONVERSATION_NOT_CHILDS_TEACHER' } });
  });

  it('families and students never message each other, a group is staff only, and office is not open yet', async () => {
    const g = family();
    await expect(startFamily(g.svc, { kind: 'student', id: STUDENT }, STUDENT)).rejects.toMatchObject({ response: { code: 'CONVERSATION_PARTY_NOT_ALLOWED' } });
    await expect(startFamily(g.svc, { kind: 'guardian', id: G2 }, STUDENT)).rejects.toMatchObject({ response: { code: 'CONVERSATION_PARTY_NOT_ALLOWED' } });
    await expect(g.svc.start({ schoolId: SCHOOL, kind: 'group', title: 'x', parties: [{ kind: 'staff', id: T }, { kind: 'staff', id: sid(3) }], text: 'x', clientMessageId: cid(1) }, context(), T0)).rejects.toMatchObject({ response: { code: 'CONVERSATIONS_STAFF_ONLY' } });
    const s = build({ party: `student:${STUDENT}`, studentIds: [STUDENT] });
    await expect(startFamily(s.svc, { kind: 'guardian', id: G1 }, STUDENT)).rejects.toMatchObject({ response: { code: 'CONVERSATION_PARTY_NOT_ALLOWED' } });
    await expect(startFamily(s.svc, { kind: 'student', id: STUDENT }, STUDENT)).rejects.toBeDefined();
  });

  it('is one conversation per pair and child: a second start adds to it, another child starts another', async () => {
    const h = build({ party: `guardian:${G1}`, studentIds: [STUDENT, OTHER_CHILD], teachers: new Set([T]) });
    const a = await startFamily(h.svc, { kind: 'staff', id: T }, STUDENT, 1);
    const b = await startFamily(h.svc, { kind: 'staff', id: T }, STUDENT, 2);
    const c = await startFamily(h.svc, { kind: 'staff', id: T }, OTHER_CHILD, 3);
    expect(b.conversation.conversationId).toBe(a.conversation.conversationId);
    expect(c.conversation.conversationId).not.toBe(a.conversation.conversationId);
  });

  it('a guardian who is no longer linked to the child loses the list entry, the history and the right to write', async () => {
    const h = family();
    const id = (await startFamily(h.svc, { kind: 'staff', id: T }, STUDENT)).conversation.conversationId;
    h.as(`guardian:${G1}`, []);
    expect((await h.svc.list({ schoolId: SCHOOL }, context(), T0)).items).toEqual([]);
    await expect(h.svc.messages(id, { schoolId: SCHOOL }, context())).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.send(id, { schoolId: SCHOOL, text: 'x', clientMessageId: cid(9) }, context(), T0)).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.markRead(id, { schoolId: SCHOOL, seq: 1 }, context())).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a teacher who stops teaching the child can read the history but not write', async () => {
    const h = family();
    const id = (await startFamily(h.svc, { kind: 'staff', id: T }, STUDENT)).conversation.conversationId;
    h.as(`staff:${T}`);
    await h.svc.send(id, { schoolId: SCHOOL, text: 'reply', clientMessageId: cid(8) }, context('t'), T0);
    h.teachers.set = new Set();
    await expect(h.svc.send(id, { schoolId: SCHOOL, text: 'x', clientMessageId: cid(9) }, context('t'), T0)).rejects.toMatchObject({ response: { code: 'CONVERSATION_NOT_CHILDS_TEACHER' } });
    expect((await h.svc.messages(id, { schoolId: SCHOOL }, context('t'))).items).toHaveLength(2);
  });
});

describe('the supervised view for school leaders', () => {
  const T = sid(2);
  const setup = async () => {
    const h = build({ party: `student:${STUDENT}`, studentIds: [STUDENT], teachers: new Set([T]) });
    const id = (await h.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'staff', id: T }], studentId: STUDENT, text: 'Hello sir', clientMessageId: cid(1) }, context(), T0)).conversation.conversationId;
    await h.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'staff', id: sid(3) }], text: 'x', clientMessageId: cid(2) }, context(), T0).catch(() => undefined);
    return { ...h, id };
  };

  it('a principal sees family and student conversations of the school, never staff-only ones, and reads are audited', async () => {
    const h = await setup();
    h.as(ME); // a staff member starts a staff-only conversation
    await startDirect(h.svc, 2, 5);
    h.scope.role = 'Principal';
    const list = await h.svc.supervisedList({ schoolId: SCHOOL }, context(), T0);
    expect(list.items.map((c) => c.conversationId)).toEqual([h.id]);
    expect(list.items[0]).toMatchObject({ studentId: STUDENT, unread: 0, lastMessagePreview: '' });
    expect(list.items[0].lastSender).toBeUndefined();
    const page = await h.svc.supervisedMessages(h.id, { schoolId: SCHOOL }, context());
    expect(page.items.map((m) => m.text)).toEqual(['Hello sir']);
    expect(h.audit.commit).toHaveBeenCalledTimes(1);
    expect(h.audit.commit.mock.calls[0][3][0]).toMatchObject({ schoolId: SCHOOL, action: 'CONVERSATION_SUPERVISED_READ', target: { type: 'conversation', id: h.id } });
  });

  it('a message sent later refreshes the leaders\' link ttl so it outlives the conversation', async () => {
    const h = await setup();
    const link = [...h.rows.values()].find((r) => r.entityKey.startsWith(`MY_CONV#lead:${SCHOOL}#`))!;
    link.ttl = 1;
    h.as(`staff:${T}`);
    await h.svc.send(h.id, { schoolId: SCHOOL, text: 'Hi', clientMessageId: cid(7) }, context('t'), T0);
    expect(link.ttl).toBeGreaterThan(1_700_000_000);
  });

  it('a failed audit write refuses the read', async () => {
    const h = await setup();
    h.scope.role = 'VicePrincipal';
    h.audit.commit.mockRejectedValue(new Error('down'));
    await expect(h.svc.supervisedMessages(h.id, { schoolId: SCHOOL }, context())).rejects.toThrow('down');
  });

  it('teachers, parents, students and other staff are refused, and a staff-only conversation is 404 even to a principal', async () => {
    const h = await setup();
    for (const role of ['Teacher', 'Parent', 'Student', 'Accountant', undefined]) {
      h.scope.role = role;
      await expect(h.svc.supervisedList({ schoolId: SCHOOL }, context(), T0)).rejects.toMatchObject({ response: { code: 'SUPERVISION_NOT_ALLOWED' } });
      await expect(h.svc.supervisedMessages(h.id, { schoolId: SCHOOL }, context())).rejects.toMatchObject({ response: { code: 'SUPERVISION_NOT_ALLOWED' } });
    }
    h.as(ME);
    const staffOnly = (await startDirect(h.svc, 2, 6)).conversation.conversationId;
    h.scope.role = 'TenantAdmin';
    await expect(h.svc.supervisedMessages(staffOnly, { schoolId: SCHOOL }, context())).rejects.toBeInstanceOf(NotFoundException);
    expect(h.audit.commit).not.toHaveBeenCalled();
  });
});

describe('the school office inbox for families', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  const flag = (on: boolean) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { [`acadOfficeInbox@tenant:${TENANT}`]: on ? 'on' : 'off' } }); };
  beforeEach(() => flag(true));
  afterEach(() => {
    if (saved === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = saved;
  });
  const toOffice = (svc: ConversationsService, studentId: string | undefined = STUDENT, n = 1, id = SCHOOL) =>
    svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'office', id }], studentId, text: 'Is Sam excused on Friday?', clientMessageId: cid(n) }, context(), T0);
  const family = () => build({ party: `guardian:${G1}`, studentIds: [STUDENT] });

  it('a guardian writes to the office about their own child; the office is a member, nobody is pushed, a second start adds to it', async () => {
    const h = family();
    const a = await toOffice(h.svc);
    expect(a.conversation.members).toEqual([{ party: { kind: 'guardian', id: G1 }, label: 'Gita Rai' }, { party: { kind: 'office', id: SCHOOL }, label: 'School office' }]);
    expect(a.conversation.studentId).toBe(STUDENT);
    expect(h.systemMessages.send).not.toHaveBeenCalled();
    const b = await toOffice(h.svc, STUDENT, 2);
    expect(b.conversation.conversationId).toBe(a.conversation.conversationId);
    expect(b.conversation.lastSeq).toBe(2);
  });

  it('refuses with the flag off, a child who is not theirs, another school, a student, and staff', async () => {
    const h = family();
    flag(false);
    await expect(toOffice(h.svc)).rejects.toMatchObject({ response: { code: 'CONVERSATION_PARTY_NOT_ALLOWED' } });
    flag(true);
    await expect(toOffice(h.svc, OTHER_CHILD)).rejects.toMatchObject({ response: { code: 'CONVERSATION_NOT_YOUR_CHILD' } });
    await expect(toOffice(h.svc, null as never, 2)).rejects.toMatchObject({ response: { code: 'CONVERSATION_STUDENT_REQUIRED' } });
    await expect(toOffice(h.svc, STUDENT, 3, sid(99))).rejects.toMatchObject({ response: { code: 'CONVERSATION_PARTY_NOT_ALLOWED' } });
    h.as(`student:${STUDENT}`, [STUDENT]);
    await expect(toOffice(h.svc, STUDENT, 4)).rejects.toMatchObject({ response: { code: 'CONVERSATION_PARTY_NOT_ALLOWED' } });
    h.as(ME);
    await expect(toOffice(h.svc, STUDENT, 5)).rejects.toMatchObject({ response: { code: 'CONVERSATION_PARTY_NOT_ALLOWED' } });
  });

  it('office staff share the inbox: list with unread, read, reply as the office, and the family sees no staff name', async () => {
    const h = family();
    const id = (await toOffice(h.svc)).conversation.conversationId;
    h.as(`staff:${sid(2)}`);
    h.scope.role = 'Staff';
    const list = await h.svc.list({ schoolId: SCHOOL }, context('s2'), T0);
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ conversationId: id, unread: 1 });
    expect((await h.svc.messages(id, { schoolId: SCHOOL }, context('s2'))).items[0]).toMatchObject({ sender: { kind: 'guardian', id: G1 }, text: 'Is Sam excused on Friday?' });
    const reply = await h.svc.send(id, { schoolId: SCHOOL, text: 'Yes, noted.', clientMessageId: cid(7) }, context('s2'), T0);
    expect(reply).toMatchObject({ sender: { kind: 'office', id: SCHOOL }, sentBy: { kind: 'staff', id: sid(2) } });
    expect(h.systemMessages.send.mock.calls[0][1]).toMatchObject({ recipients: [`guardian:${G1}`], title: 'School office', body: 'New message', channels: ['push'] });
    h.as(`staff:${sid(3)}`);
    expect((await h.svc.list({ schoolId: SCHOOL }, context('s3'), T0)).items[0].unread).toBe(0);
    expect((await h.svc.messages(id, { schoolId: SCHOOL }, context('s3'))).items[0]).toMatchObject({ sender: { kind: 'office', id: SCHOOL }, sentBy: { kind: 'staff', id: sid(2) } });
    h.as(`guardian:${G1}`, [STUDENT]);
    h.scope.role = undefined;
    const mine = await h.svc.messages(id, { schoolId: SCHOOL }, context());
    expect(mine.items[0]).toMatchObject({ sender: { kind: 'office', id: SCHOOL } });
    expect(mine.items[0].sentBy).toBeUndefined();
    const seen = (await h.svc.list({ schoolId: SCHOOL }, context(), T0)).items[0];
    expect(seen.unread).toBe(1);
    expect(seen.lastSender).toEqual({ kind: 'office' });
    h.as(`staff:${sid(2)}`);
    h.scope.role = 'Staff';
    expect((await h.svc.list({ schoolId: SCHOOL }, context('s2'), T0)).items[0].lastSender).toEqual({ kind: 'you' });
    h.as(`staff:${sid(3)}`);
    expect((await h.svc.list({ schoolId: SCHOOL }, context('s3'), T0)).items[0].lastSender).toEqual({ kind: 'office' });
  });

  it('one office reader marking read clears it for the whole office', async () => {
    const h = family();
    const id = (await toOffice(h.svc)).conversation.conversationId;
    h.scope.role = 'Principal';
    h.as(`staff:${sid(2)}`);
    await h.svc.markRead(id, { schoolId: SCHOOL, seq: 1 }, context('s2'));
    h.as(`staff:${sid(3)}`);
    expect((await h.svc.list({ schoolId: SCHOOL }, context('s3'), T0)).items[0].unread).toBe(0);
  });

  it('teachers never see office conversations, and nobody does with the flag off', async () => {
    const h = family();
    const id = (await toOffice(h.svc)).conversation.conversationId;
    h.as(`staff:${sid(2)}`);
    h.scope.role = 'Teacher';
    expect((await h.svc.list({ schoolId: SCHOOL }, context('t'), T0)).items).toEqual([]);
    await expect(h.svc.messages(id, { schoolId: SCHOOL }, context('t'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.send(id, { schoolId: SCHOOL, text: 'x', clientMessageId: cid(9) }, context('t'), T0)).rejects.toBeInstanceOf(NotFoundException);
    h.scope.role = 'Staff';
    flag(false);
    expect((await h.svc.list({ schoolId: SCHOOL }, context('s'), T0)).items).toEqual([]);
    await expect(h.svc.messages(id, { schoolId: SCHOOL }, context('s'))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a guardian no longer linked to the child loses the conversation; leaders still read it in the supervised view', async () => {
    const h = family();
    const id = (await toOffice(h.svc)).conversation.conversationId;
    h.as(`guardian:${G1}`, []);
    await expect(h.svc.messages(id, { schoolId: SCHOOL }, context())).rejects.toBeInstanceOf(NotFoundException);
    h.as(`staff:${sid(2)}`);
    h.scope.role = 'Principal';
    expect((await h.svc.supervisedList({ schoolId: SCHOOL }, context('p'), T0)).items.map((c) => c.conversationId)).toEqual([id]);
  });

  it('office staff who open the inbox are pushed when a family writes, once while unread, and the guardian is not', async () => {
    const h = family();
    h.scope.role = 'Staff';
    h.as(`staff:${sid(2)}`);
    await h.svc.list({ schoolId: SCHOOL }, context('s2'), T0);
    h.as(`staff:${sid(3)}`);
    h.scope.role = 'Principal';
    await h.svc.list({ schoolId: SCHOOL }, context('s3'), T0);
    h.as(`guardian:${G1}`, [STUDENT]);
    h.scope.role = undefined;
    const id = (await toOffice(h.svc)).conversation.conversationId;
    expect(h.systemMessages.send).toHaveBeenCalledTimes(1);
    expect(h.systemMessages.send.mock.calls[0][1]).toMatchObject({ recipients: [`staff:${sid(2)}`, `staff:${sid(3)}`], title: 'Gita Rai', body: 'New message' });
    await h.svc.send(id, { schoolId: SCHOOL, text: 'Second', clientMessageId: cid(21) }, context(), T0);
    expect(h.systemMessages.send).toHaveBeenCalledTimes(1); // the office already has unread: quiet
  });

  it('a teacher or a staff member of the office who never opened the inbox is not pushed', async () => {
    const h = family();
    const id = (await toOffice(h.svc)).conversation.conversationId;
    h.as(`staff:${sid(2)}`);
    h.scope.role = 'Teacher';
    await h.svc.list({ schoolId: SCHOOL }, context('t'), T0);
    expect(h.rows.has(`${TENANT}|OFFICE_WATCH#${SCHOOL}#${sid(2)}`)).toBe(false);
    h.as(`guardian:${G1}`, [STUDENT]);
    await h.svc.send(id, { schoolId: SCHOOL, text: 'Again', clientMessageId: cid(22) }, context(), T0);
    expect(h.systemMessages.send).not.toHaveBeenCalled();
  });
});

describe('a tenant admin with no staff record', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  const flag = (on: boolean) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { [`acadOfficeInbox@tenant:${TENANT}`]: on ? 'on' : 'off' } }); };
  beforeEach(() => flag(true));
  afterEach(() => {
    if (saved === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = saved;
  });
  const admin = () => ({ tenantId: TENANT, userId: 'u-admin', jwtToken: 'j', role: 'TenantAdmin' }) as never;

  async function asked(opts: { role?: string } = {}) {
    const h = build({ party: `guardian:${G1}`, studentIds: [STUDENT] });
    const first = await h.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'office', id: SCHOOL }], studentId: STUDENT, text: 'Is Sam excused on Friday?', clientMessageId: cid(1) }, context(), T0);
    h.party.party.mockResolvedValue(undefined);
    h.scope.studentIds = [];
    h.scope.role = opts.role ?? 'TenantAdmin';
    h.systemMessages.send.mockClear();
    return { ...h, id: first.conversation.conversationId };
  }

  it('reads the office inbox and answers as the school office, and no response names the account', async () => {
    const h = await asked();
    const list = await h.svc.list({ schoolId: SCHOOL }, admin(), T0);
    expect(list.items.map((c) => c.conversationId)).toEqual([h.id]);
    expect([...h.rows.keys()].some((k) => k.includes('account:u-admin'))).toBe(false);

    const reply = await h.svc.send(h.id, { schoolId: SCHOOL, text: 'Yes, noted.', clientMessageId: cid(2) }, admin(), T0);
    expect(reply).toEqual({ seq: 2, sender: { kind: 'office', id: SCHOOL }, text: 'Yes, noted.', sentAt: T0.toISOString() });
    expect(h.systemMessages.send.mock.calls[0][1]).toMatchObject({ recipients: [`guardian:${G1}`], title: 'School office' });
    await expect(h.svc.markRead(h.id, { schoolId: SCHOOL, seq: 2 }, admin())).resolves.toEqual({ read: true });

    const seenByAdmin = await h.svc.messages(h.id, { schoolId: SCHOOL }, admin());
    h.as(`guardian:${G1}`, [STUDENT]);
    h.scope.role = 'Parent';
    const seenByFamily = await h.svc.messages(h.id, { schoolId: SCHOOL }, context());
    for (const page of [seenByAdmin, seenByFamily]) expect(JSON.stringify(page)).not.toMatch(/account|u-admin|sentBy/);
  });

  it('starts no conversation', async () => {
    const h = await asked();
    await expect(h.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'staff', id: sid(2) }], text: 'x', clientMessageId: cid(3) }, admin(), T0))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('anyone else without a staff record is still refused', async () => {
    const h = await asked({ role: 'Principal' });
    await expect(h.svc.list({ schoolId: SCHOOL }, context('u-2'), T0)).rejects.toMatchObject({ response: { code: 'NO_MESSAGE_PARTY' } });
  });

  it('the admin is refused too while the office inbox is off', async () => {
    const h = await asked();
    flag(false);
    await expect(h.svc.list({ schoolId: SCHOOL }, admin(), T0)).rejects.toMatchObject({ response: { code: 'NO_MESSAGE_PARTY' } });
  });
});

describe('muting and leaving (#2424)', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  const flags = (on: string[]) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: Object.fromEntries(on.map((f) => [`${f}@tenant:${TENANT}`, 'on'])) }); };
  beforeEach(() => flags(['acadConversationMute']));
  afterEach(() => {
    if (saved === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = saved;
  });
  const S2 = `staff:${sid(2)}`;
  const S3 = `staff:${sid(3)}`;
  const group = async (h: ReturnType<typeof build>) => (await h.svc.start({
    schoolId: SCHOOL, kind: 'group', title: 'Grade 4 team', parties: [{ kind: 'staff', id: sid(2) }, { kind: 'staff', id: sid(3) }], text: 'Hi all', clientMessageId: cid(1),
  }, context(), T0)).conversation.conversationId;
  const send = (h: ReturnType<typeof build>, id: string, n: number) => h.svc.send(id, { schoolId: SCHOOL, text: `m${n}`, clientMessageId: cid(100 + n) }, context(), T0);
  const code = async (p: Promise<unknown>) => { try { await p; return undefined; } catch (e) { return (e as { getResponse?: () => { code?: string } }).getResponse?.().code; } };

  it('both actions answer 409 with the switch named while acadConversationMute is off, and a stored mute is ignored', async () => {
    const h = build();
    const id = (await startDirect(h.svc)).conversation.conversationId;
    h.as(S2);
    await h.svc.mute(id, { schoolId: SCHOOL, muted: true }, context('u-2'));
    flags([]);
    await expect(h.svc.mute(id, { schoolId: SCHOOL, muted: false }, context('u-2'))).rejects.toBeInstanceOf(ConflictException);
    expect(await code(h.svc.leave(id, { schoolId: SCHOOL }, context('u-2'), T0))).toBe('CONVERSATION_MUTE_DISABLED');
    expect((await h.svc.list({ schoolId: SCHOOL }, context('u-2'), T0)).items[0].muted).toBeUndefined();
    h.as(ME);
    await h.svc.markRead(id, { schoolId: SCHOOL, seq: 1 }, context());
    h.systemMessages.send.mockClear();
    h.as(S2);
    await h.svc.markRead(id, { schoolId: SCHOOL, seq: 1 }, context('u-2'));
    h.as(ME);
    await send(h, id, 2);
    expect(h.systemMessages.send.mock.calls[0][1].recipients).toEqual([S2]);
  });

  it('a muted conversation is not pushed to the one who muted it, still counts unread and stays in their list; unmuting brings the push back', async () => {
    const h = build();
    const id = await group(h);
    h.as(S2);
    const r = await h.svc.mute(id, { schoolId: SCHOOL, muted: true }, context('u-2'));
    expect(r).toMatchObject({ conversationId: id, muted: true, unread: 1 });
    expect(await h.svc.mute(id, { schoolId: SCHOOL, muted: true }, context('u-2'))).toMatchObject({ muted: true });
    await h.svc.markRead(id, { schoolId: SCHOOL, seq: 1 }, context('u-2'));
    h.as(S3);
    await h.svc.markRead(id, { schoolId: SCHOOL, seq: 1 }, context('u-3'));
    h.as(ME);
    h.systemMessages.send.mockClear();
    await send(h, id, 2);
    expect(h.systemMessages.send.mock.calls[0][1].recipients).toEqual([S3]);
    h.as(S2);
    const list = await h.svc.list({ schoolId: SCHOOL }, context('u-2'), T0);
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ conversationId: id, unread: 1, muted: true });
    const off = await h.svc.mute(id, { schoolId: SCHOOL, muted: false }, context('u-2'));
    expect(off.muted).toBeUndefined();
    expect((await h.svc.list({ schoolId: SCHOOL }, context('u-2'), T0)).items[0].muted).toBeUndefined();
    await h.svc.markRead(id, { schoolId: SCHOOL, seq: 2 }, context('u-2'));
    h.as(S3);
    await h.svc.markRead(id, { schoolId: SCHOOL, seq: 2 }, context('u-3'));
    h.as(ME);
    h.systemMessages.send.mockClear();
    await send(h, id, 3);
    expect(h.systemMessages.send.mock.calls[0][1].recipients).toEqual([S2, S3]);
  });

  it('a mute is one person\'s own: another member\'s list shows no mute', async () => {
    const h = build();
    const id = await group(h);
    h.as(S2);
    await h.svc.mute(id, { schoolId: SCHOOL, muted: true }, context('u-2'));
    h.as(S3);
    expect((await h.svc.list({ schoolId: SCHOOL }, context('u-3'), T0)).items[0].muted).toBeUndefined();
  });

  it('someone not in the conversation cannot mute or leave it', async () => {
    const h = build();
    const id = await group(h);
    h.as(`staff:${sid(4)}`);
    await expect(h.svc.mute(id, { schoolId: SCHOOL, muted: true }, context('u-4'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.leave(id, { schoolId: SCHOOL }, context('u-4'), T0)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a conversation in the shared school office inbox cannot be muted by one office staff member', async () => {
    flags(['acadConversationMute', 'acadOfficeInbox']);
    const h = build({ party: `guardian:${G1}`, studentIds: [STUDENT] });
    const id = (await h.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'office', id: SCHOOL }], studentId: STUDENT, text: 'Is Sam excused?', clientMessageId: cid(1) }, context(), T0)).conversation.conversationId;
    h.as(S2);
    h.scope.role = 'Staff';
    expect(await code(h.svc.mute(id, { schoolId: SCHOOL, muted: true }, context('u-2')))).toBe('CONVERSATION_MUTE_OFFICE');
    h.as(`guardian:${G1}`, [STUDENT]);
    h.scope.role = undefined;
    expect(await h.svc.mute(id, { schoolId: SCHOOL, muted: true }, context())).toMatchObject({ muted: true });
    expect(await code(h.svc.leave(id, { schoolId: SCHOOL }, context(), T0))).toBe('CONVERSATION_CANNOT_LEAVE');
  });

  it('leaving a staff group: the others see "<name> left", the member list drops them, and it leaves their list and their reach', async () => {
    const h = build();
    const id = await group(h);
    h.as(S2);
    expect(await h.svc.leave(id, { schoolId: SCHOOL }, context('u-2'), T0)).toEqual({ left: true, conversationId: id });
    expect((await h.svc.list({ schoolId: SCHOOL }, context('u-2'), T0)).items).toEqual([]);
    await expect(h.svc.messages(id, { schoolId: SCHOOL }, context('u-2'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.send(id, { schoolId: SCHOOL, text: 'still here?', clientMessageId: cid(9) }, context('u-2'), T0)).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.leave(id, { schoolId: SCHOOL }, context('u-2'), T0)).rejects.toBeInstanceOf(NotFoundException);
    const link = h.rows.get(`${TENANT}|${EntityKeyBuilder.conversationLink(S2, SCHOOL, id)}`);
    expect(link).toMatchObject({ leftAt: T0.toISOString(), lastReadSeq: 2 });

    h.as(S3);
    const item = (await h.svc.list({ schoolId: SCHOOL }, context('u-3'), T0)).items[0];
    expect(item).toMatchObject({ lastSeq: 2, unread: 2, lastMessagePreview: 'Name02 Teacher left' });
    expect(item.lastSender).toBeUndefined();
    expect(item.members.map((m) => m.party.id)).toEqual([sid(1), sid(3)]);
    const page = await h.svc.messages(id, { schoolId: SCHOOL }, context('u-3'));
    expect(page.items[0]).toMatchObject({ seq: 2, sender: { kind: 'staff', id: sid(2) }, text: 'Name02 Teacher left', event: 'left' });
    expect(page.reads.map((r) => r.party.id)).toEqual([sid(1), sid(3)]);
    await h.svc.markRead(id, { schoolId: SCHOOL, seq: 2 }, context('u-3'));

    h.as(ME);
    h.systemMessages.send.mockClear();
    await h.svc.markRead(id, { schoolId: SCHOOL, seq: 2 }, context());
    await send(h, id, 3);
    expect(h.systemMessages.send.mock.calls[0][1].recipients).toEqual([S3]);
  });

  it('leaving pushes nobody', async () => {
    const h = build();
    const id = await group(h);
    h.systemMessages.send.mockClear();
    h.as(S2);
    await h.svc.leave(id, { schoolId: SCHOOL }, context('u-2'), T0);
    expect(h.systemMessages.send).not.toHaveBeenCalled();
  });

  it('two people leaving at once both land: the second re-reads the members after losing the race', async () => {
    const h = build();
    const id = await group(h);
    const real = h.ddb.getItem.getMockImplementation()!;
    let reads = 0;
    // The second leaver's first read of the conversation is stale: it still sees lastSeq 1 and all three members.
    let snapshot: Record<string, unknown> | undefined;
    h.ddb.getItem.mockImplementation(async (c: unknown, t: string, e: string) => {
      const row = await real(c, t, e);
      if (row && (row as { entityType?: string }).entityType === 'CONV') {
        reads++;
        if (reads === 1) snapshot = JSON.parse(JSON.stringify(row));
        if (reads === 2) return snapshot as never;
      }
      return row;
    });
    h.as(S2);
    await h.svc.leave(id, { schoolId: SCHOOL }, context('u-2'), T0);
    h.as(S3);
    await h.svc.leave(id, { schoolId: SCHOOL }, context('u-3'), T0);
    const conv = h.rows.get(`${TENANT}|${EntityKeyBuilder.conversation(SCHOOL, id)}`) as unknown as { lastSeq: number; members: Array<{ party: string }> };
    expect(conv.lastSeq).toBe(3);
    expect(conv.members.map((m) => m.party)).toEqual([ME]);
  });

  it('a direct conversation and a conversation with a family cannot be left', async () => {
    const h = build();
    const id = (await startDirect(h.svc)).conversation.conversationId;
    expect(await code(h.svc.leave(id, { schoolId: SCHOOL }, context(), T0))).toBe('CONVERSATION_CANNOT_LEAVE');
    const T = sid(2);
    const t = build({ party: `staff:${T}`, teachers: new Set([T]) });
    const fam = (await t.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'guardian', id: G1 }], studentId: STUDENT, text: 'Hello', clientMessageId: cid(1) }, context(), T0)).conversation.conversationId;
    expect(await code(t.svc.leave(fam, { schoolId: SCHOOL }, context(), T0))).toBe('CONVERSATION_CANNOT_LEAVE');
    t.as(`guardian:${G1}`, [STUDENT]);
    expect(await code(t.svc.leave(fam, { schoolId: SCHOOL }, context(), T0))).toBe('CONVERSATION_CANNOT_LEAVE');
  });
});

describe('attachments on messages', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  const flag = (on: boolean) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { [`acadMessageAttachments@tenant:${TENANT}`]: on ? 'on' : 'off' } }); };
  beforeEach(() => flag(true));
  afterEach(() => {
    if (saved === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = saved;
  });
  const file = { schoolId: SCHOOL, fileName: 'note.pdf', fileType: 'application/pdf' as const, fileSize: 1000 };
  const start = async () => {
    const h = build();
    const id = (await startDirect(h.svc)).conversation.conversationId;
    return { h, id };
  };

  it('announce, upload, send: the message carries the file and the other member downloads it once sent', async () => {
    const { h, id } = await start();
    const up = await h.svc.createAttachment(id, file, context());
    expect(up).toMatchObject({ uploadUrl: 'https://upload.example/x', uploadExpiresIn: 300 });
    expect(h.storage.uploadUrl).toHaveBeenCalledWith('j', expect.stringContaining(`/documents/messages/${SCHOOL}/${id}/${up.attachmentId}`), 'application/pdf', 1000, 'documents');
    h.storage.scanState.mockResolvedValueOnce('pending');
    expect(await h.svc.attachmentDownload(id, up.attachmentId, { schoolId: SCHOOL }, context())).toMatchObject({ scan: 'pending' });
    h.as(`staff:${sid(2)}`);
    await expect(h.svc.attachmentDownload(id, up.attachmentId, { schoolId: SCHOOL }, context('u2'))).rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_FOUND' } });
    h.as(ME);
    const sent = await h.svc.send(id, { schoolId: SCHOOL, text: 'See attached', clientMessageId: cid(30), attachmentIds: [up.attachmentId] }, context(), T0);
    expect(sent.attachments).toEqual([{ attachmentId: up.attachmentId, fileName: 'note.pdf', fileType: 'application/pdf', fileSize: 1000 }]);
    h.as(`staff:${sid(2)}`);
    expect((await h.svc.messages(id, { schoolId: SCHOOL }, context('u2'))).items[0].attachments).toHaveLength(1);
    expect(await h.svc.attachmentDownload(id, up.attachmentId, { schoolId: SCHOOL }, context('u2'))).toMatchObject({ downloadUrl: 'https://download.example/x', fileName: 'note.pdf', scan: 'clean' });
  });

  it('a file goes on one message only, and only its uploader can send it', async () => {
    const { h, id } = await start();
    const up = await h.svc.createAttachment(id, file, context());
    await h.svc.send(id, { schoolId: SCHOOL, text: 'one', clientMessageId: cid(31), attachmentIds: [up.attachmentId] }, context(), T0);
    await expect(h.svc.send(id, { schoolId: SCHOOL, text: 'two', clientMessageId: cid(32), attachmentIds: [up.attachmentId] }, context(), T0)).rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_AVAILABLE' } });
    const second = await h.svc.createAttachment(id, file, context());
    h.as(`staff:${sid(2)}`);
    await expect(h.svc.send(id, { schoolId: SCHOOL, text: 'steal', clientMessageId: cid(33), attachmentIds: [second.attachmentId] }, context('u2'), T0)).rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_AVAILABLE' } });
    await expect(h.svc.send(id, { schoolId: SCHOOL, text: 'ghost', clientMessageId: cid(34), attachmentIds: [cid(99)] }, context('u2'), T0)).rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_AVAILABLE' } });
  });

  it('only a file the scanner passed can be sent: not uploaded, still scanning, rejected, wrong type all refuse and send nothing', async () => {
    const { h, id } = await start();
    const up = await h.svc.createAttachment(id, file, context());
    const send = (n: number) => h.svc.send(id, { schoolId: SCHOOL, text: 'x', clientMessageId: cid(n), attachmentIds: [up.attachmentId] }, context(), T0);
    h.storage.scanState.mockResolvedValueOnce(null);
    await expect(send(35)).rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_UPLOADED' } });
    h.storage.scanState.mockResolvedValueOnce('pending');
    await expect(send(36)).rejects.toMatchObject({ response: { code: 'ATTACHMENT_SCANNING' } });
    h.storage.scanState.mockResolvedValueOnce('rejected');
    await expect(send(37)).rejects.toMatchObject({ response: { code: 'ATTACHMENT_REJECTED' } });
    h.storage.head.mockResolvedValueOnce({ contentType: 'image/png', contentLength: 1000 });
    await expect(send(38)).rejects.toMatchObject({ response: { code: 'ATTACHMENT_UPLOAD_MISMATCH' } });
    expect((await h.svc.messages(id, { schoolId: SCHOOL }, context())).items).toHaveLength(1);
  });

  it('an image the scanner rewrote is sent with the size it has now', async () => {
    const { h, id } = await start();
    const up = await h.svc.createAttachment(id, { ...file, fileName: 'p.png', fileType: 'image/png' }, context());
    h.storage.head.mockResolvedValueOnce({ contentType: 'image/png', contentLength: 640 });
    const sent = await h.svc.send(id, { schoolId: SCHOOL, text: 'photo', clientMessageId: cid(39), attachmentIds: [up.attachmentId] }, context(), T0);
    expect(sent.attachments?.[0]).toMatchObject({ fileType: 'image/png', fileSize: 640 });
  });

  it('is off with the flag, closed to outsiders and watchers, and a retried send does not need the file again', async () => {
    const { h, id } = await start();
    const up = await h.svc.createAttachment(id, file, context());
    const args = { schoolId: SCHOOL, text: 'x', clientMessageId: cid(37), attachmentIds: [up.attachmentId] };
    const first = await h.svc.send(id, args, context(), T0);
    expect(await h.svc.send(id, args, context(), T0)).toMatchObject({ seq: first.seq });
    h.as(`staff:${sid(4)}`);
    await expect(h.svc.createAttachment(id, file, context('u4'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.attachmentDownload(id, up.attachmentId, { schoolId: SCHOOL }, context('u4'))).rejects.toBeInstanceOf(NotFoundException);
    flag(false);
    h.as(ME);
    await expect(h.svc.createAttachment(id, file, context())).rejects.toMatchObject({ response: { code: 'MESSAGE_ATTACHMENTS_DISABLED' } });
    await expect(h.svc.send(id, { schoolId: SCHOOL, text: 'y', clientMessageId: cid(38), attachmentIds: [up.attachmentId] }, context(), T0)).rejects.toMatchObject({ response: { code: 'MESSAGE_ATTACHMENTS_DISABLED' } });
  });

  it('a watching guardian can read and download but not announce a file', async () => {
    const h = build({ party: `student:${STUDENT}`, studentIds: [STUDENT], teachers: new Set([sid(2)]) });
    const r = await h.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'staff', id: sid(2) }], studentId: STUDENT, text: 'Hello', clientMessageId: cid(1) }, context(), T0);
    const id = r.conversation.conversationId;
    const up = await h.svc.createAttachment(id, file, context());
    await h.svc.send(id, { schoolId: SCHOOL, text: 'homework', clientMessageId: cid(40), attachmentIds: [up.attachmentId] }, context(), T0);
    h.as(`guardian:${G1}`, [STUDENT]);
    expect((await h.svc.attachmentDownload(id, up.attachmentId, { schoolId: SCHOOL }, context('g1'))).downloadUrl).toBe('https://download.example/x');
    await expect(h.svc.createAttachment(id, file, context('g1'))).rejects.toMatchObject({ response: { code: 'CONVERSATION_READ_ONLY' } });
  });
});


describe('#2372 a file on the first message, and image thumbnails', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  const flags = (on: Partial<Record<'acadMessageAttachments' | 'acadFirstMessageFiles' | 'acadImageThumbnails' | 'acadOfficeInbox', boolean>>) => {
    const all = { acadMessageAttachments: true, acadFirstMessageFiles: true, acadImageThumbnails: false, acadOfficeInbox: true, ...on };
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: Object.fromEntries(Object.entries(all).map(([k, v]) => [`${k}@tenant:${TENANT}`, v ? 'on' : 'off'])) });
  };
  beforeEach(() => flags({}));
  afterEach(() => {
    if (saved === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = saved;
  });
  const pdf = { schoolId: SCHOOL, fileName: 'form.pdf', fileType: 'application/pdf' as const, fileSize: 1000 };
  const photo = { schoolId: SCHOOL, fileName: 'rash.jpg', fileType: 'image/jpeg' as const, fileSize: 1000 };
  const family = () => build({ party: `guardian:${G1}`, studentIds: [STUDENT] });
  const toOffice = (svc: ConversationsService, attachmentIds: string[], n = 1) =>
    svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'office', id: SCHOOL }], studentId: STUDENT, text: 'The signed form', clientMessageId: cid(n), attachmentIds }, context(), T0);

  it('a guardian announces a file before the office conversation exists, and the first message carries it to the office', async () => {
    const h = family();
    const up = await h.svc.createDraftAttachment(pdf, context(), T0);
    expect(up).toMatchObject({ uploadUrl: 'https://upload.example/x', uploadExpiresIn: 300 });
    expect(h.storage.uploadUrl).toHaveBeenCalledWith('j', `tenants/${TENANT}/documents/messages/${SCHOOL}/drafts/${up.attachmentId}`, 'application/pdf', 1000, 'documents');
    h.storage.scanState.mockResolvedValueOnce('pending');
    expect(await h.svc.draftAttachmentDownload(up.attachmentId, { schoolId: SCHOOL }, context())).toMatchObject({ scan: 'pending', fileName: 'form.pdf' });
    h.as(`guardian:${G2}`, [STUDENT]);
    await expect(h.svc.draftAttachmentDownload(up.attachmentId, { schoolId: SCHOOL }, context('g2'))).rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_FOUND' } });
    await expect(toOffice(h.svc, [up.attachmentId], 2)).rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_AVAILABLE' } });
    h.as(`guardian:${G1}`, [STUDENT]);

    const r = await toOffice(h.svc, [up.attachmentId]);
    expect(r.message.attachments).toEqual([{ attachmentId: up.attachmentId, fileName: 'form.pdf', fileType: 'application/pdf', fileSize: 1000 }]);
    const id = r.conversation.conversationId;
    const draft = h.rows.get(`${TENANT}|${EntityKeyBuilder.conversationDraftAttachment(SCHOOL, `guardian:${G1}`, up.attachmentId)}`);
    expect(draft).toMatchObject({ attState: 'sent', conversationId: id });
    const sentKey = `tenants/${TENANT}/documents/messages/${SCHOOL}/${id}/${up.attachmentId}`;
    expect(h.storage.copy).toHaveBeenCalledWith('j', `tenants/${TENANT}/documents/messages/${SCHOOL}/drafts/${up.attachmentId}`, sentKey, 'documents');
    expect(h.rows.get(`${TENANT}|${EntityKeyBuilder.conversationAttachment(SCHOOL, id, up.attachmentId)}`)).toMatchObject({ storageKey: sentKey, attState: 'sent' });
    await expect(h.svc.draftAttachmentDownload(up.attachmentId, { schoolId: SCHOOL }, context())).rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_FOUND' } });

    h.as(`staff:${sid(2)}`);
    h.scope.role = 'Staff';
    expect((await h.svc.messages(id, { schoolId: SCHOOL }, context('s2'))).items[0].attachments).toHaveLength(1);
    expect(await h.svc.attachmentDownload(id, up.attachmentId, { schoolId: SCHOOL }, context('s2'))).toMatchObject({ scan: 'clean', downloadUrl: 'https://download.example/x' });
    h.as(`guardian:${G1}`, [STUDENT]);
    h.scope.role = undefined;
    await expect(toOffice(h.svc, [up.attachmentId], 3)).rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_AVAILABLE' } });
  });

  it('a retried start answers the first result; a start into an existing conversation puts the file on the new message', async () => {
    const h = build();
    await startDirect(h.svc);
    const up = await h.svc.createDraftAttachment(pdf, context(), T0);
    const args = { schoolId: SCHOOL, kind: 'direct' as const, parties: [{ kind: 'staff' as const, id: sid(2) }], text: 'Rota attached', clientMessageId: cid(5), attachmentIds: [up.attachmentId] };
    const r = await h.svc.start(args, context(), T0);
    expect(r.message).toMatchObject({ seq: 2, attachments: [{ attachmentId: up.attachmentId }] });
    expect(h.storage.copy).toHaveBeenCalledTimes(1);
    expect(h.storage.copy).toHaveBeenCalledWith('j', expect.stringContaining('/drafts/'), `tenants/${TENANT}/documents/messages/${SCHOOL}/${r.conversation.conversationId}/${up.attachmentId}`, 'documents');
    expect(await h.svc.start(args, context(), T0)).toMatchObject({ message: { seq: 2 } });
    h.as(`staff:${sid(2)}`);
    expect(await h.svc.attachmentDownload(r.conversation.conversationId, up.attachmentId, { schoolId: SCHOOL }, context('u2'))).toMatchObject({ scan: 'clean' });
  });

  it('only a file the scanner passed starts a conversation, and a refused start writes nothing', async () => {
    const h = family();
    const up = await h.svc.createDraftAttachment(pdf, context(), T0);
    h.storage.scanState.mockResolvedValueOnce(null);
    await expect(toOffice(h.svc, [up.attachmentId], 1)).rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_UPLOADED' } });
    h.storage.scanState.mockResolvedValueOnce('pending');
    await expect(toOffice(h.svc, [up.attachmentId], 2)).rejects.toMatchObject({ response: { code: 'ATTACHMENT_SCANNING' } });
    h.storage.scanState.mockResolvedValueOnce('rejected');
    await expect(toOffice(h.svc, [up.attachmentId], 3)).rejects.toMatchObject({ response: { code: 'ATTACHMENT_REJECTED' } });
    h.storage.head.mockResolvedValueOnce({ contentType: 'application/pdf', contentLength: 6 * 1024 * 1024 });
    await expect(toOffice(h.svc, [up.attachmentId], 4)).rejects.toMatchObject({ response: { code: 'ATTACHMENT_UPLOAD_MISMATCH' } });
    await expect(toOffice(h.svc, [cid(98)], 5)).rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_AVAILABLE' } });
    expect([...h.rows.keys()].some((x) => x.includes('|CONV#'))).toBe(false);
    expect(h.storage.copy).not.toHaveBeenCalled();
  });

  it('is off with either switch, and a start without files works as before', async () => {
    const h = family();
    flags({ acadFirstMessageFiles: false });
    await expect(h.svc.createDraftAttachment(pdf, context(), T0)).rejects.toMatchObject({ response: { code: 'FIRST_MESSAGE_FILES_DISABLED' } });
    await expect(toOffice(h.svc, [cid(97)])).rejects.toMatchObject({ response: { code: 'FIRST_MESSAGE_FILES_DISABLED' } });
    expect((await toOffice(h.svc, [], 2)).message.attachments).toBeUndefined();
    flags({ acadMessageAttachments: false });
    await expect(h.svc.createDraftAttachment(pdf, context(), T0)).rejects.toMatchObject({ response: { code: 'MESSAGE_ATTACHMENTS_DISABLED' } });
  });

  it('with thumbnails on, an image is stored for the scanner to make its 96px copy, and members get a link once it is there', async () => {
    flags({ acadImageThumbnails: true });
    const h = build();
    const id = (await startDirect(h.svc)).conversation.conversationId;
    const up = await h.svc.createAttachment(id, photo, context());
    const key = `tenants/${TENANT}/documents/messages/${SCHOOL}/${id}/${up.attachmentId}/original`;
    expect(h.storage.uploadUrl).toHaveBeenLastCalledWith('j', key, 'image/jpeg', 1000, 'documents');
    const doc = await h.svc.createAttachment(id, pdf, context());
    expect(h.storage.uploadUrl).toHaveBeenLastCalledWith('j', `tenants/${TENANT}/documents/messages/${SCHOOL}/${id}/${doc.attachmentId}`, 'application/pdf', 1000, 'documents');
    h.storage.head.mockResolvedValueOnce({ contentType: 'image/jpeg', contentLength: 900 });
    const sent = await h.svc.send(id, { schoolId: SCHOOL, text: 'Photo and form', clientMessageId: cid(50), attachmentIds: [up.attachmentId, doc.attachmentId] }, context(), T0);
    expect(sent.attachments).toEqual([
      { attachmentId: up.attachmentId, fileName: 'rash.jpg', fileType: 'image/jpeg', fileSize: 900, thumbnail: true },
      { attachmentId: doc.attachmentId, fileName: 'form.pdf', fileType: 'application/pdf', fileSize: 1000 },
    ]);

    h.as(`staff:${sid(2)}`);
    const thumbKey = `tenants/${TENANT}/documents/messages/${SCHOOL}/${id}/${up.attachmentId}/derived/w96.jpg`;
    (h.storage.scanState as jest.Mock).mockImplementation(async (_j: string, k: string) => (k === thumbKey ? null : 'clean'));
    expect(await h.svc.attachmentThumbnail(id, up.attachmentId, { schoolId: SCHOOL }, context('u2'))).toEqual({ attachmentId: up.attachmentId, scan: 'pending' });
    h.storage.scanState.mockImplementation(async () => 'clean');
    expect(await h.svc.attachmentThumbnail(id, up.attachmentId, { schoolId: SCHOOL }, context('u2'))).toEqual({ attachmentId: up.attachmentId, scan: 'clean', thumbnailUrl: 'https://download.example/x' });
    expect(h.storage.downloadUrl).toHaveBeenLastCalledWith('j', thumbKey, `${up.attachmentId}.jpg`, 'documents', 'inline');
    await expect(h.svc.attachmentThumbnail(id, doc.attachmentId, { schoolId: SCHOOL }, context('u2'))).rejects.toMatchObject({ response: { code: 'THUMBNAIL_NOT_AVAILABLE' } });
    h.as(`staff:${sid(4)}`);
    await expect(h.svc.attachmentThumbnail(id, up.attachmentId, { schoolId: SCHOOL }, context('u4'))).rejects.toMatchObject({ response: { code: 'CONVERSATION_NOT_FOUND' } });
    h.as(`staff:${sid(2)}`);
    flags({ acadImageThumbnails: false });
    await expect(h.svc.attachmentThumbnail(id, up.attachmentId, { schoolId: SCHOOL }, context('u2'))).rejects.toMatchObject({ response: { code: 'IMAGE_THUMBNAILS_DISABLED' } });
  });

  it('an unsent image is the uploader\'s alone; a draft image gets a thumbnail too; an image announced before the switch has none', async () => {
    const h = build();
    const id = (await startDirect(h.svc)).conversation.conversationId;
    const before = await h.svc.createAttachment(id, photo, context());
    flags({ acadImageThumbnails: true });
    const pending = await h.svc.createAttachment(id, photo, context());
    h.as(`staff:${sid(2)}`);
    await expect(h.svc.attachmentThumbnail(id, pending.attachmentId, { schoolId: SCHOOL }, context('u2'))).rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_FOUND' } });
    h.as(ME);
    h.storage.head.mockResolvedValue({ contentType: 'image/jpeg', contentLength: 1000 });
    const old = await h.svc.send(id, { schoolId: SCHOOL, text: 'old', clientMessageId: cid(60), attachmentIds: [before.attachmentId] }, context(), T0);
    expect(old.attachments?.[0].thumbnail).toBeUndefined();
    await expect(h.svc.attachmentThumbnail(id, before.attachmentId, { schoolId: SCHOOL }, context())).rejects.toMatchObject({ response: { code: 'THUMBNAIL_NOT_AVAILABLE' } });

    const draft = await h.svc.createDraftAttachment(photo, context(), T0);
    expect(h.storage.uploadUrl).toHaveBeenLastCalledWith('j', `tenants/${TENANT}/documents/messages/${SCHOOL}/drafts/${draft.attachmentId}/original`, 'image/jpeg', 1000, 'documents');
    const r = await h.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'staff', id: sid(3) }], text: 'Photo', clientMessageId: cid(61), attachmentIds: [draft.attachmentId] }, context(), T0);
    expect(r.message.attachments?.[0]).toMatchObject({ attachmentId: draft.attachmentId, thumbnail: true });
    const sentKey = `tenants/${TENANT}/documents/messages/${SCHOOL}/${r.conversation.conversationId}/${draft.attachmentId}/original`;
    expect(h.storage.copy).toHaveBeenLastCalledWith('j', `tenants/${TENANT}/documents/messages/${SCHOOL}/drafts/${draft.attachmentId}/original`, sentKey, 'documents');
    h.as(`staff:${sid(3)}`);
    (h.storage.scanState as jest.Mock).mockClear();
    expect(await h.svc.attachmentThumbnail(r.conversation.conversationId, draft.attachmentId, { schoolId: SCHOOL }, context('u3'))).toMatchObject({ scan: 'clean', thumbnailUrl: 'https://download.example/x' });
    expect(h.storage.scanState).toHaveBeenCalledWith('j', sentKey.replace(/original$/, 'derived/w96.jpg'));
  });

  it('the controller serves the draft and thumbnail routes behind the conversations switch', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, ConversationsController) as unknown[];
    expect(guards).toEqual([JwtAuthGuard, ConversationsFlagGuard]);
    for (const m of ['createDraftAttachment', 'draftAttachment', 'thumbnail'] as const) expect(typeof ConversationsController.prototype[m]).toBe('function');
  });
});

describe('#2371 assigning and closing office conversations', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  const flags = (assign: boolean) => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { [`acadOfficeInbox@tenant:${TENANT}`]: 'on', [`acadOfficeAssign@tenant:${TENANT}`]: assign ? 'on' : 'off' } });
  };
  beforeEach(() => flags(true));
  afterEach(() => {
    if (saved === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = saved;
  });
  const roles: Record<string, string> = { [sid(2)]: 'admin_staff', [sid(3)]: 'principal', [sid(4)]: 'teacher' };
  async function setup() {
    const h = build({ party: `guardian:${G1}`, studentIds: [STUDENT] });
    h.identity.getStaffIfExists.mockImplementation(async (id: string) => (roles[id]
      ? { staffId: id, firstName: `Name${id.slice(-2)}`, lastSurname: 'Office', primarySchoolId: SCHOOL, employmentStatus: 'Active', role: roles[id] }
      : null) as never);
    h.audit.commit.mockImplementation(async (c: unknown, _ctx: unknown, items: never[]) => { await h.ddb.transactWrite(c, items); return 'committed'; });
    const id = (await h.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'office', id: SCHOOL }], studentId: STUDENT, text: 'Is Sam excused on Friday?', clientMessageId: cid(1) }, context(), T0)).conversation.conversationId;
    const asOffice = (n: number) => { h.as(`staff:${sid(n)}`); h.scope.role = 'Staff'; };
    const asFamily = () => { h.as(`guardian:${G1}`, [STUDENT]); h.scope.role = undefined; };
    return { ...h, id, asOffice, asFamily };
  }

  it('off: the routes answer 409 and nobody sees an office block', async () => {
    flags(false);
    const h = await setup();
    h.asOffice(2);
    await expect(h.svc.assign(h.id, { schoolId: SCHOOL, version: 0 }, context('s2'), T0)).rejects.toMatchObject({ response: { code: 'OFFICE_ASSIGN_DISABLED', meta: { flag: 'acadOfficeAssign' } } });
    await expect(h.svc.close(h.id, { schoolId: SCHOOL, version: 0 }, context('s2'), T0)).rejects.toBeInstanceOf(ConflictException);
    expect((await h.svc.list({ schoolId: SCHOOL }, context('s2'), T0)).items[0].office).toBeUndefined();
    expect((await h.svc.messages(h.id, { schoolId: SCHOOL }, context('s2'))).office).toBeUndefined();
    expect(h.audit.commit).not.toHaveBeenCalled();
  });

  it('a staff member takes it; the whole office sees who has it on the list and the detail; the family never does', async () => {
    const h = await setup();
    h.asOffice(2);
    expect((await h.svc.list({ schoolId: SCHOOL }, context('s2'), T0)).items[0].office).toEqual({ state: 'open', version: 0 });
    const taken = await h.svc.assign(h.id, { schoolId: SCHOOL, version: 0 }, context('s2'), T0);
    expect(taken.office).toEqual({
      state: 'open', version: 1, assignee: { party: { kind: 'staff', id: sid(2) }, label: 'Name02 Office' },
      assignedBy: { kind: 'staff', id: sid(2) }, assignedAt: T0.toISOString(),
    });
    expect(h.audit.commit.mock.calls[0][3][0]).toMatchObject({
      schoolId: SCHOOL, action: 'CONVERSATION_ASSIGNED', target: { type: 'conversation', id: h.id },
      before: { assigneeStaffId: null, version: 0 }, after: { assigneeStaffId: sid(2), version: 1 },
    });
    h.asOffice(3);
    expect((await h.svc.list({ schoolId: SCHOOL }, context('s3'), T0)).items[0].office?.assignee?.party).toEqual({ kind: 'staff', id: sid(2) });
    expect((await h.svc.messages(h.id, { schoolId: SCHOOL }, context('s3'))).office).toMatchObject({ version: 1, assignee: { label: 'Name02 Office' } });
    h.asFamily();
    const mine = await h.svc.list({ schoolId: SCHOOL }, context(), T0);
    expect(mine.items[0].office).toBeUndefined();
    expect(JSON.stringify(mine)).not.toContain('Name02');
    const page = await h.svc.messages(h.id, { schoolId: SCHOOL }, context());
    expect(page.office).toBeUndefined();
    expect(JSON.stringify(page)).not.toContain(sid(2));
  });

  it('assigns to a colleague in the office, never to a teacher or someone not at the school', async () => {
    const h = await setup();
    h.asOffice(2);
    const r = await h.svc.assign(h.id, { schoolId: SCHOOL, staffId: sid(3), version: 0 }, context('s2'), T0);
    expect(r.office).toMatchObject({ assignee: { party: { kind: 'staff', id: sid(3) } }, assignedBy: { kind: 'staff', id: sid(2) }, version: 1 });
    await expect(h.svc.assign(h.id, { schoolId: SCHOOL, staffId: sid(4), version: 1 }, context('s2'), T0)).rejects.toMatchObject({ response: { code: 'OFFICE_ASSIGNEE_INVALID' } });
    await expect(h.svc.assign(h.id, { schoolId: SCHOOL, staffId: sid(9), version: 1 }, context('s2'), T0)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('two people taking it at once: one wins, the other gets 409 with who has it', async () => {
    const h = await setup();
    h.asOffice(2);
    await h.svc.assign(h.id, { schoolId: SCHOOL, version: 0 }, context('s2'), T0);
    h.asOffice(3);
    await expect(h.svc.assign(h.id, { schoolId: SCHOOL, version: 0 }, context('s3'), T0))
      .rejects.toMatchObject({ response: { code: 'CONVERSATION_VERSION_CONFLICT', meta: { office: { version: 1, assignee: { party: { kind: 'staff', id: sid(2) } } } } } });
  });

  it('a write that loses the race after reading the same version is refused by the conditional write', async () => {
    const h = await setup();
    h.asOffice(2);
    const realCommit = h.audit.commit.getMockImplementation()!;
    // Someone else takes it between this request's read and its write.
    h.audit.commit.mockImplementationOnce(async (c: unknown, ctx: unknown, items: never[], events: never[]) => {
      const key = `${TENANT}|${EntityKeyBuilder.conversation(SCHOOL, h.id)}`;
      h.rows.set(key, { ...h.rows.get(key)!, officeVersion: 1, assignee: { party: `staff:${sid(3)}` } });
      return realCommit(c, ctx, items, events);
    });
    await expect(h.svc.assign(h.id, { schoolId: SCHOOL, version: 0 }, context('s2'), T0))
      .rejects.toMatchObject({ response: { code: 'CONVERSATION_VERSION_CONFLICT', meta: { office: { assignee: { party: { id: sid(3) } } } } } });
  });

  it('closes; the family writing again reopens it and keeps the assignee; a stale or repeated close is refused', async () => {
    const h = await setup();
    h.asOffice(2);
    await h.svc.assign(h.id, { schoolId: SCHOOL, version: 0 }, context('s2'), T0);
    const closed = await h.svc.close(h.id, { schoolId: SCHOOL, version: 1 }, context('s2'), T0);
    expect(closed.office).toMatchObject({ state: 'closed', closedBy: { kind: 'staff', id: sid(2) }, closedAt: T0.toISOString(), version: 2 });
    expect(h.audit.commit.mock.calls[1][3][0]).toMatchObject({ action: 'CONVERSATION_CLOSED', before: { state: 'open', version: 1 }, after: { state: 'closed', version: 2 } });
    await expect(h.svc.close(h.id, { schoolId: SCHOOL, version: 2 }, context('s2'), T0)).rejects.toMatchObject({ response: { code: 'CONVERSATION_ALREADY_CLOSED' } });
    h.asFamily();
    await h.svc.send(h.id, { schoolId: SCHOOL, text: 'One more thing', clientMessageId: cid(30) }, context(), T0);
    h.asOffice(3);
    const office = (await h.svc.list({ schoolId: SCHOOL }, context('s3'), T0)).items[0].office;
    expect(office).toMatchObject({ state: 'open', version: 3, assignee: { party: { kind: 'staff', id: sid(2) } } });
    expect(office?.closedAt).toBeUndefined();
    await expect(h.svc.close(h.id, { schoolId: SCHOOL, version: 2 }, context('s3'), T0)).rejects.toMatchObject({ response: { code: 'CONVERSATION_VERSION_CONFLICT' } });
    expect((await h.svc.close(h.id, { schoolId: SCHOOL, version: 3 }, context('s3'), T0)).office?.state).toBe('closed');
  });

  it('a close that lands while a family message is being written cannot hide it: the send retries and reopens', async () => {
    const h = await setup();
    const real = h.ddb.transactWrite.getMockImplementation()!;
    h.asFamily();
    h.ddb.transactWrite.mockImplementationOnce(async (c: unknown, items: never[]) => {
      const key = `${TENANT}|${EntityKeyBuilder.conversation(SCHOOL, h.id)}`;
      h.rows.set(key, { ...h.rows.get(key)!, officeState: 'closed', officeVersion: 1, closedAt: T0.toISOString(), closedBy: `staff:${sid(2)}` });
      return real(c, items);
    });
    await h.svc.send(h.id, { schoolId: SCHOOL, text: 'Still waiting', clientMessageId: cid(32) }, context(), T0);
    h.asOffice(3);
    expect((await h.svc.list({ schoolId: SCHOOL }, context('s3'), T0)).items[0]).toMatchObject({ lastSeq: 2, office: { state: 'open', version: 2 } });
  });

  it('an office reply after assigning still goes out in the school name, never the staff member', async () => {
    const h = await setup();
    h.asOffice(2);
    await h.svc.assign(h.id, { schoolId: SCHOOL, version: 0 }, context('s2'), T0);
    const reply = await h.svc.send(h.id, { schoolId: SCHOOL, text: 'Yes, noted.', clientMessageId: cid(31) }, context('s2'), T0);
    expect(reply.sender).toEqual({ kind: 'office', id: SCHOOL });
    expect(h.systemMessages.send.mock.calls.at(-1)![1]).toMatchObject({ recipients: [`guardian:${G1}`], title: 'School office' });
    h.asFamily();
    const seen = (await h.svc.messages(h.id, { schoolId: SCHOOL }, context())).items.find((m) => m.seq === 2)!;
    expect(seen).toEqual({ seq: 2, sender: { kind: 'office', id: SCHOOL }, text: 'Yes, noted.', sentAt: T0.toISOString() });
  });

  it('only office staff on an office conversation: teachers, families and staff-only conversations are 404', async () => {
    const h = await setup();
    h.as(`staff:${sid(4)}`);
    h.scope.role = 'Teacher';
    await expect(h.svc.assign(h.id, { schoolId: SCHOOL, version: 0 }, context('t'), T0)).rejects.toBeInstanceOf(NotFoundException);
    h.asFamily();
    await expect(h.svc.close(h.id, { schoolId: SCHOOL, version: 0 }, context(), T0)).rejects.toBeInstanceOf(NotFoundException);
    h.asOffice(2);
    const staffOnly = (await h.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'staff', id: sid(3) }], text: 'Hi', clientMessageId: cid(40) }, context('s2'), T0)).conversation.conversationId;
    await expect(h.svc.assign(staffOnly, { schoolId: SCHOOL, version: 0 }, context('s2'), T0)).rejects.toBeInstanceOf(NotFoundException);
    expect(h.audit.commit).not.toHaveBeenCalled();
  });

  it('the controller exposes assign and close under the same guards', () => {
    const proto = ConversationsController.prototype as unknown as Record<string, unknown>;
    expect(typeof proto.assign).toBe('function');
    expect(typeof proto.close).toBe('function');
  });
});

describe('a student writing to the school office', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  const flags = (on: string[]) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: Object.fromEntries(on.map((f) => [`${f}@tenant:${TENANT}`, 'on'])) }); };
  const BOTH = ['acadOfficeInbox', 'acadStudentOfficeMessages'];
  beforeEach(() => flags(BOTH));
  afterEach(() => {
    if (saved === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = saved;
  });
  const toOffice = (svc: ConversationsService, studentId: string | undefined = STUDENT, n = 1, id = SCHOOL) =>
    svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'office', id }], studentId, text: 'I lost my ID card', clientMessageId: cid(n) }, context(), T0);
  const pupil = () => build({ party: `student:${STUDENT}`, studentIds: [STUDENT] });
  const entry = (h: ReturnType<typeof build>) => h.rows.get(`${TENANT}|${EntityKeyBuilder.student(STUDENT)}`) as Record<string, any>;
  const schoolChoice = (h: ReturnType<typeof build>, allowed: boolean) => {
    const entityKey = EntityKeyBuilder.messagingSettings(SCHOOL);
    h.rows.set(`${TENANT}|${entityKey}`, { tenantId: TENANT, entityKey, studentOfficeMessagesEnabled: allowed } as never);
  };
  const code = (c: string) => ({ response: { code: c } });

  it('goes to the shared office inbox under the student\'s name, and office staff and leaders can read it', async () => {
    const h = pupil();
    const a = await toOffice(h.svc);
    expect(a.conversation.studentId).toBe(STUDENT);
    expect(a.conversation.members).toEqual([
      { party: { kind: 'student', id: STUDENT }, label: 'Sam Rai' },
      { party: { kind: 'office', id: SCHOOL }, label: 'School office' },
    ]);
    const id = a.conversation.conversationId;
    h.as(`staff:${sid(2)}`);
    h.scope.role = 'Staff';
    expect((await h.svc.list({ schoolId: SCHOOL }, context('s'), T0)).items.map((c) => c.conversationId)).toEqual([id]);
    const reply = await h.svc.send(id, { schoolId: SCHOOL, text: 'Collect one on Monday', clientMessageId: cid(2) }, context('s'), T0);
    expect(reply).toMatchObject({ sender: { kind: 'office', id: SCHOOL } });
    h.scope.role = 'TenantAdmin';
    expect((await h.svc.supervisedList({ schoolId: SCHOOL }, context('a'), T0)).items.map((c) => c.conversationId)).toEqual([id]);
  });

  it('no guardian of the student can see it, open it, write in it or hear about it', async () => {
    const h = pupil();
    const id = (await toOffice(h.svc)).conversation.conversationId;
    expect([...h.rows.keys()].some((k) => k.includes('guardian:'))).toBe(false);
    for (const guardian of [G1, G2]) {
      h.as(`guardian:${guardian}`, [STUDENT]);
      expect((await h.svc.list({ schoolId: SCHOOL }, context('g'), T0)).items).toEqual([]);
      await expect(h.svc.messages(id, { schoolId: SCHOOL }, context('g'))).rejects.toBeInstanceOf(NotFoundException);
      await expect(h.svc.send(id, { schoolId: SCHOOL, text: 'x', clientMessageId: cid(3) }, context('g'), T0)).rejects.toBeInstanceOf(NotFoundException);
    }
    h.as(`staff:${sid(2)}`);
    h.scope.role = 'Staff';
    await h.svc.send(id, { schoolId: SCHOOL, text: 'Come and see us', clientMessageId: cid(4) }, context('s'), T0);
    expect(JSON.stringify(h.systemMessages.send.mock.calls)).not.toContain('guardian:');
  });

  it('refuses with either switch off, and when the school has turned it off', async () => {
    const h = pupil();
    flags(['acadOfficeInbox']);
    await expect(toOffice(h.svc)).rejects.toMatchObject(code('CONVERSATION_PARTY_NOT_ALLOWED'));
    flags(['acadStudentOfficeMessages']);
    await expect(toOffice(h.svc)).rejects.toMatchObject(code('CONVERSATION_PARTY_NOT_ALLOWED'));
    flags(BOTH);
    schoolChoice(h, false);
    await expect(toOffice(h.svc)).rejects.toMatchObject(code('STUDENT_OFFICE_MESSAGES_OFF'));
    expect([...h.rows.keys()].some((k) => k.includes('CONV#'))).toBe(false);
    schoolChoice(h, true);
    await expect(toOffice(h.svc)).resolves.toBeDefined();
  });

  it('refuses another student, another school, no child named, two parties, and a student who has left', async () => {
    const h = pupil();
    await expect(toOffice(h.svc, OTHER_CHILD)).rejects.toMatchObject(code('CONVERSATION_NOT_YOUR_CHILD'));
    await expect(toOffice(h.svc, null as never, 2)).rejects.toMatchObject(code('CONVERSATION_STUDENT_REQUIRED'));
    await expect(toOffice(h.svc, STUDENT, 3, sid(99))).rejects.toMatchObject(code('CONVERSATION_PARTY_NOT_ALLOWED'));
    await expect(h.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'office', id: SCHOOL }, { kind: 'staff', id: sid(2) }], studentId: STUDENT, text: 'x', clientMessageId: cid(4) }, context(), T0))
      .rejects.toMatchObject(code('CONVERSATION_PARTY_NOT_ALLOWED'));
    entry(h).status = 'transferred';
    await expect(toOffice(h.svc, STUDENT, 5)).rejects.toMatchObject(code('CONVERSATION_PARTY_UNKNOWN'));
  });

  it('turned off later, the student writes no more but keeps the history, and the office can still answer', async () => {
    const h = pupil();
    const id = (await toOffice(h.svc)).conversation.conversationId;
    schoolChoice(h, false);
    await expect(h.svc.send(id, { schoolId: SCHOOL, text: 'x', clientMessageId: cid(2) }, context(), T0)).rejects.toMatchObject(code('STUDENT_OFFICE_MESSAGES_OFF'));
    await expect(toOffice(h.svc, STUDENT, 3)).rejects.toMatchObject(code('STUDENT_OFFICE_MESSAGES_OFF'));
    expect((await h.svc.messages(id, { schoolId: SCHOOL }, context())).items).toHaveLength(1);
    h.as(`staff:${sid(2)}`);
    h.scope.role = 'Staff';
    await expect(h.svc.send(id, { schoolId: SCHOOL, text: 'Come to the office', clientMessageId: cid(4) }, context('s'), T0)).resolves.toBeDefined();
  });
});

describe('contact settings on every message', () => {
  const T = sid(2);
  const saved = process.env.CORE_FLAGS_JSON;
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: Object.fromEntries(['acadOfficeInbox', 'acadMessageAttachments', 'acadConversationRecipients', 'acadConversationMute'].map((f) => [`${f}@tenant:${TENANT}`, 'on'])) });
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = saved;
  });
  const setContact = (rows: Map<string, unknown>, userId: string, contactRestricted: boolean, studentId = STUDENT) => {
    const row = rows.get(`${TENANT}|${EntityKeyBuilder.student(studentId)}`) as { guardians: Array<Record<string, unknown>> };
    row.guardians = row.guardians.map((g) => (g.userId === userId ? { ...g, contactRestricted } : g));
  };
  const file = { schoolId: SCHOOL, fileName: 'a.pdf', fileType: 'application/pdf' as const, fileSize: 1000 };
  const say = (svc: ConversationsService, id: string, n: number) => svc.send(id, { schoolId: SCHOOL, text: `Message ${n}`, clientMessageId: cid(n) }, context(), T0);

  async function guardianThread(kind: 'staff' | 'office' = 'staff', studentId = STUDENT) {
    const h = build({ party: `guardian:${G1}`, studentIds: [STUDENT, OTHER_CHILD], teachers: new Set([T]) });
    const other = kind === 'office' ? { kind, id: SCHOOL } : { kind, id: T };
    const r = await h.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [other], studentId, text: 'Hello', clientMessageId: cid(1) }, context(), T0);
    return { ...h, id: r.conversation.conversationId };
  }

  it('closes an existing conversation to the guardian: no list row, read, file, send or retry', async () => {
    const h = await guardianThread();
    const q = { schoolId: SCHOOL };
    const { attachmentId } = await h.svc.createAttachment(h.id, file, context(), T0);
    setContact(h.rows, G1, true);
    const gone = { response: { code: 'CONVERSATION_NOT_FOUND' } };
    expect((await h.svc.list(q, context(), T0)).items).toEqual([]);
    await expect(h.svc.messages(h.id, q, context())).rejects.toMatchObject(gone);
    await expect(say(h.svc, h.id, 2)).rejects.toMatchObject(gone);
    await expect(h.svc.markRead(h.id, { ...q, seq: 1 }, context())).rejects.toMatchObject(gone);
    await expect(h.svc.createAttachment(h.id, file, context(), T0)).rejects.toMatchObject(gone);
    await expect(h.svc.mute(h.id, { ...q, muted: true }, context())).rejects.toMatchObject(gone);
    await expect(h.svc.attachmentDownload(h.id, attachmentId, q, context())).rejects.toMatchObject(gone);
    // A retry of the first send must not answer with the conversation either.
    await expect(h.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'staff', id: T }], studentId: STUDENT, text: 'Hello', clientMessageId: cid(1) }, context(), T0)).rejects.toMatchObject(gone);
  });

  it('refuses a teacher\'s reply to the guardian and notifies nobody', async () => {
    const h = await guardianThread();
    setContact(h.rows, G1, true);
    h.as(`staff:${T}`);
    h.systemMessages.send.mockClear();
    const refused = { response: { code: 'CONVERSATION_GUARDIAN_RESTRICTED' } };
    await expect(say(h.svc, h.id, 2)).rejects.toMatchObject(refused);
    await expect(h.svc.createAttachment(h.id, file, context(), T0)).rejects.toMatchObject(refused);
    expect(h.systemMessages.send).not.toHaveBeenCalled();
  });

  it('gives access and notices back once the setting is lifted', async () => {
    const h = await guardianThread();
    setContact(h.rows, G1, true);
    setContact(h.rows, G1, false);
    h.as(`staff:${T}`);
    h.systemMessages.send.mockClear();
    await say(h.svc, h.id, 2);
    expect(h.systemMessages.send.mock.calls[0][1]).toMatchObject({ recipients: [`guardian:${G1}`], studentId: STUDENT });
    h.as(`guardian:${G1}`, [STUDENT]);
    expect((await h.svc.messages(h.id, { schoolId: SCHOOL }, context())).items).toHaveLength(2);
  });

  it('leaves the guardian\'s conversations about another child alone', async () => {
    const h = await guardianThread('staff', OTHER_CHILD);
    setContact(h.rows, G1, true, STUDENT);
    expect((await h.svc.list({ schoolId: SCHOOL }, context(), T0)).items).toHaveLength(1);
    await expect(say(h.svc, h.id, 2)).resolves.toMatchObject({ seq: 2 });
  });

  it('lets the others carry on in a conversation the guardian only reads', async () => {
    const h = build({ party: `student:${STUDENT}`, studentIds: [STUDENT], teachers: new Set([T]) });
    const r = await h.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'staff', id: T }], studentId: STUDENT, text: 'Hello', clientMessageId: cid(1) }, context(), T0);
    const id = r.conversation.conversationId;
    setContact(h.rows, G1, true);
    h.as(`staff:${T}`);
    await expect(say(h.svc, id, 2)).resolves.toMatchObject({ seq: 2 });
    h.as(`guardian:${G1}`, [STUDENT]);
    await expect(h.svc.messages(id, { schoolId: SCHOOL }, context('g1'))).rejects.toMatchObject({ response: { code: 'CONVERSATION_NOT_FOUND' } });
    h.as(`guardian:${G2}`, [STUDENT]);
    expect((await h.svc.messages(id, { schoolId: SCHOOL }, context('g2'))).items).toHaveLength(2);
  });

  it('keeps the school office reachable: listed, started, read and written to by the guardian', async () => {
    const h = build({ party: `guardian:${G1}`, studentIds: [STUDENT] });
    setContact(h.rows, G1, true);
    const q = { schoolId: SCHOOL };
    expect((await h.svc.recipients(q, context())).items.map((r) => r.kind)).toEqual(['office']);
    const r = await h.svc.start({ schoolId: SCHOOL, kind: 'direct', parties: [{ kind: 'office', id: SCHOOL }], studentId: STUDENT, text: 'x', clientMessageId: cid(1) }, context(), T0);
    const id = r.conversation.conversationId;
    await expect(say(h.svc, id, 2)).resolves.toMatchObject({ seq: 2 });
    const list = await h.svc.list(q, context(), T0);
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).not.toHaveProperty('guardianContactRestricted');
    expect(await h.svc.messages(id, q, context())).not.toHaveProperty('guardianContactRestricted');
  });

  it('shows office staff the restriction before they reply, and delivers the answer', async () => {
    const h = await guardianThread('office');
    setContact(h.rows, G1, true);
    h.as(ME);
    h.scope.role = 'Principal';
    const q = { schoolId: SCHOOL };
    expect((await h.svc.list(q, context(), T0)).items[0]).toMatchObject({ guardianContactRestricted: true });
    expect(await h.svc.messages(h.id, q, context())).toMatchObject({ guardianContactRestricted: true });
    h.systemMessages.send.mockClear();
    await expect(say(h.svc, h.id, 2)).resolves.toMatchObject({ seq: 2 });
    const notice = h.systemMessages.send.mock.calls[0][1];
    expect(notice.recipients).toEqual([`guardian:${G1}`]);
    // No child named on the notice, so the delivery-time contact check does not drop the office's answer.
    expect(notice).not.toHaveProperty('studentId');
  });
});
