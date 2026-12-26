/**
 * ACAD-9.B01 (#1251.1) — messages to classroom staff: the body, the flag
 * gate, who receives it, the outcome per channel, idempotent retries, the
 * inbox and the role table. The transaction is proven over DynamoDB Local
 * (staff-messages.integration.spec.ts).
 */
import { sendStaffMessageSchema } from '@aibrains/shared-types';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { unknownFields } from '../common/dto/strict-body';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { MessagesController } from './messages.controller';
import { StaffMessagesService, MAX_STAFF_RECIPIENTS } from './staff-messages.service';
import { sendIdFor } from './messaging-common';

const S1 = '11111111-0000-4000-8000-000000000001';
const S2 = '11111111-0000-4000-8000-000000000002';
const REQ = '22222222-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'head-1', jwtToken: 'j', role: 'User' } as any;
const flags = (mode: string) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStaffMessages: mode } }); };
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
const NOW = new Date('2026-11-20T04:00:00.000Z');

const section = (sectionId: string, extra: Record<string, unknown> = {}) => ({ sectionId, schoolId: SCHOOL, isActive: true, ...extra });

function build(opts: { sections?: any[]; settings?: any; existing?: any; scope?: any; staffId?: string } = {}) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'table',
    batchGetItems: jest.fn().mockResolvedValue(opts.sections ?? []),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      if (key.startsWith('MESSAGING_SETTINGS#')) return opts.settings ?? null;
      if (key.startsWith('MESSAGE_SEND#')) return opts.existing ?? null;
      return null;
    }),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const scope = opts.scope ?? { type: 'school', schoolId: SCHOOL };
  const dataScope: any = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    isSectionInScope: (s: any, id: string) => s.type === 'school' || (s.sectionIds ?? []).includes(id),
  };
  const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
  const identity: any = { getTenantTimezone: jest.fn().mockResolvedValue(null),
    getUserRole: jest.fn().mockResolvedValue(opts.staffId ? { role: 'Teacher', staffId: opts.staffId } : { role: 'Teacher' }),
    getOwnStaffId: jest.fn().mockResolvedValue({ staffId: undefined, failed: false }),
  };
  return { svc: new StaffMessagesService(ddb, dataScope, audit, identity), ddb, audit, identity };
}

const send = (extra: Record<string, unknown> = {}) => ({ schoolId: SCHOOL, sectionIds: [S1, S2], subject: 'Staff meeting', body: 'Please stay after school today.', ...extra });

describe('POST /messages/staff body', () => {
  it('needs a school, classrooms, a subject and a body; channels are in_app or email; unknown fields are named', () => {
    expect(sendStaffMessageSchema.safeParse(send()).success).toBe(true);
    expect(sendStaffMessageSchema.safeParse(send({ sectionIds: [] })).success).toBe(false);
    expect(sendStaffMessageSchema.safeParse(send({ subject: ' ' })).success).toBe(false);
    expect(sendStaffMessageSchema.safeParse(send({ channels: ['sms'] })).success).toBe(false);
    expect(unknownFields(sendStaffMessageSchema, { ...send(), to: 'everyone' })).toEqual(['to']);
  });
});

describe('StaffMessagesService.send', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('is refused while acadStaffMessages is off, but a dry run answers and writes nothing', async () => {
    flags('off');
    const { svc, audit } = build({ sections: [section(S1, { primaryTeacherId: 'st-a' }), section(S2, { primaryTeacherId: 'st-b' })] });
    expect(await code(svc.send(send(), ctx, NOW))).toBe('STAFF_MESSAGES_DISABLED');
    const dry = await svc.send(send({ dryRun: true }), ctx, NOW);
    expect(dry).toMatchObject({ dryRun: true, counts: { delivered: 2, suppressed: 0, notSent: 0 } });
    expect(dry.sentAt).toBeUndefined();
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('reaches the teacher of record and everyone else on each classroom today, once each, and lists classrooms without staff', async () => {
    flags('on');
    const S3 = '11111111-0000-4000-8000-000000000003';
    const { svc, audit } = build({
      sections: [
        section(S1, { staff: [{ staffId: 'st-a', classroomPosition: 'TeacherOfRecord' }, { staffId: 'st-b', classroomPosition: 'AssistantTeacher' }] }),
        section(S2, {
          staff: [{ staffId: 'st-a', classroomPosition: 'AssistantTeacher' }, { staffId: 'st-c', classroomPosition: 'TeacherOfRecord', beginDate: '2026-12-01' }],
          staffHistory: [{ staffId: 'st-d', classroomPosition: 'TeacherOfRecord', endDate: '2026-11-30' }, { staffId: 'st-e', classroomPosition: 'TeacherOfRecord', endDate: '2026-11-01' }],
        }),
        section(S3),
      ],
    });
    const res = await svc.send(send({ sectionIds: [S1, S2, S3, S1] }), ctx, NOW);
    expect(res.sectionIds).toEqual([S1, S2, S3]);
    expect(res.sectionsWithoutStaff).toEqual([S3]);
    expect(res.recipients.map((r) => r.staffId)).toEqual(['st-a', 'st-b', 'st-d']);
    expect(res.recipients[0].sections).toEqual([{ sectionId: S1, classroomPosition: 'TeacherOfRecord' }, { sectionId: S2, classroomPosition: 'AssistantTeacher' }]);
    expect(res).toMatchObject({ channels: ['in_app'], counts: { delivered: 3, suppressed: 0, notSent: 0 }, dryRun: false, sentBy: 'head-1' });

    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items).toHaveLength(4);
    expect(items.every((i: any) => i.Put.ConditionExpression === 'attribute_not_exists(entityKey)')).toBe(true);
    expect(items[0].Put.Item).toMatchObject({ entityType: 'MESSAGE_SEND', kind: 'staff', entityKey: `MESSAGE_SEND#${SCHOOL}#${res.sendId}` });
    expect(items[1].Put.Item).toMatchObject({ entityType: 'MESSAGE_INBOX', staffId: 'st-a', sectionIds: [S1, S2], subject: 'Staff meeting' });
    expect(items[1].Put.Item.entityKey.startsWith(`MESSAGE_INBOX#${SCHOOL}#st-a#`)).toBe(true);
    expect(events[0]).toMatchObject({ schoolId: SCHOOL, action: 'STAFF_MESSAGE_SENT', target: { type: 'MessageSend', id: res.sendId }, after: { recipientCount: 3 } });
    expect(JSON.stringify(events[0])).not.toContain('Please stay');
  });

  it('records email as not sent when the school chose email (no delivery service yet), and suppressed when it did not', async () => {
    flags('enforce');
    const sections = [section(S1, { primaryTeacherId: 'st-a' }), section(S2, { primaryTeacherId: 'st-b' })];
    const chosen = await build({ sections, settings: { staffEmailEnabled: true } }).svc.send(send({ channels: ['in_app', 'email'] }), ctx, NOW);
    expect(chosen.recipients.filter((r) => r.channel === 'email').map((r) => [r.status, r.reason])).toEqual([['not_sent', 'channel_unavailable'], ['not_sent', 'channel_unavailable']]);
    expect(chosen.counts).toEqual({ delivered: 2, suppressed: 0, notSent: 2 });

    const { svc, audit } = build({ sections });
    const notChosen = await svc.send(send({ channels: ['email'] }), ctx, NOW);
    expect(notChosen.recipients.map((r) => [r.status, r.reason])).toEqual([['suppressed', 'email_not_enabled'], ['suppressed', 'email_not_enabled']]);
    expect(audit.commit.mock.calls[0][2]).toHaveLength(1);
  });

  it('refuses classrooms outside the caller\'s scope, unknown classrooms and too many recipients', async () => {
    flags('on');
    expect(await code(build({ scope: { type: 'section', sectionIds: [S1] } }).svc.send(send(), ctx, NOW))).toBe('SECTION_NOT_IN_SCOPE');
    expect(await code(build({ sections: [section(S1), section(S2, { schoolId: 'other' })] }).svc.send(send(), ctx, NOW))).toBe('SECTION_NOT_FOUND');
    expect(await code(build({ sections: [section(S1), section(S2, { isActive: false })] }).svc.send(send(), ctx, NOW))).toBe('SECTION_NOT_FOUND');
    const crowd = Array.from({ length: MAX_STAFF_RECIPIENTS + 1 }, (_, i) => `st-${i}`);
    const big = build({ sections: [section(S1, { primaryTeacherId: 'x', coTeacherIds: crowd }), section(S2)] });
    expect(await code(big.svc.send(send(), ctx, NOW))).toBe('MESSAGE_TOO_MANY_RECIPIENTS');
  });

  it('a retry with the same requestId returns the first send and sends nothing again', async () => {
    flags('on');
    const sendId = sendIdFor('t', SCHOOL, 'staff', REQ);
    const earlier = { kind: 'staff', sendId, schoolId: SCHOOL, subject: 's', body: 'b', sectionIds: [S1], sectionsWithoutStaff: [], channels: ['in_app'], recipients: [], counts: { delivered: 0, suppressed: 0, notSent: 0 }, sentAt: NOW.toISOString(), sentBy: 'head-1' };
    const { svc, audit } = build({ existing: earlier });
    expect(await svc.send(send({ requestId: REQ }), ctx, NOW)).toMatchObject({ sendId, dryRun: false });
    expect(audit.commit).not.toHaveBeenCalled();

    const raced = build({ sections: [section(S1, { primaryTeacherId: 'st-a' }), section(S2)] });
    raced.ddb.getItem.mockResolvedValueOnce(null).mockResolvedValueOnce(earlier);
    raced.audit.commit.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] }));
    expect(await raced.svc.send(send({ requestId: REQ }), ctx, NOW)).toMatchObject({ sendId, subject: 's' });
    expect(sendIdFor('t', SCHOOL, 'staff', REQ)).not.toBe(sendIdFor('t', SCHOOL, 'absence', REQ));
  });
});

describe('StaffMessagesService.inbox and settings', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('reads the caller\'s own inbox at the school, a page at a time; no staff record reads empty', async () => {
    const { svc, ddb } = build({ staffId: 'st-a' });
    ddb.query.mockResolvedValue({ items: [{ sendId: 'm1', schoolId: SCHOOL, subject: 's', body: 'b', sectionIds: [S1], sentAt: NOW.toISOString(), sentBy: 'head-1', entityKey: 'k' }], lastEvaluatedKey: 'next', hasMore: true });
    const res = await svc.inbox({ schoolId: SCHOOL }, ctx);
    expect(res).toEqual({ items: [{ sendId: 'm1', schoolId: SCHOOL, subject: 's', body: 'b', sectionIds: [S1], sentAt: NOW.toISOString(), sentBy: 'head-1' }], lastEvaluatedKey: 'next' });
    expect(ddb.query.mock.calls[0][2]).toBe(`MESSAGE_INBOX#${SCHOOL}#st-a#`);
    const foreign = Buffer.from(JSON.stringify({ tenantId: 't', entityKey: `MESSAGE_INBOX#${SCHOOL}#st-b#1#x` })).toString('base64');
    await expect(svc.inbox({ schoolId: SCHOOL, cursor: foreign }, ctx)).rejects.toThrow('Invalid cursor');
    expect(await build().svc.inbox({ schoolId: SCHOOL }, ctx)).toEqual({ items: [] });
  });

  it('settings default to no email; writing them needs the flag and records the change', async () => {
    expect(await build().svc.settings(SCHOOL, ctx)).toEqual({ schoolId: SCHOOL, staffEmailEnabled: false });
    flags('off');
    expect(await code(build().svc.updateSettings(SCHOOL, { staffEmailEnabled: true }, ctx))).toBe('STAFF_MESSAGES_DISABLED');
    flags('on');
    const { svc, audit } = build({ settings: { staffEmailEnabled: false, version: 3, createdAt: 'a', createdBy: 'x' } });
    expect(await svc.updateSettings(SCHOOL, { staffEmailEnabled: true }, ctx)).toMatchObject({ staffEmailEnabled: true, updatedBy: 'head-1' });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put).toMatchObject({ ConditionExpression: '#v = :v', ExpressionAttributeValues: { ':v': 3 } });
    expect(items[0].Put.Item.version).toBe(4);
    expect(events[0]).toMatchObject({ action: 'MESSAGING_SETTINGS_UPDATED', before: { staffEmailEnabled: false }, after: { staffEmailEnabled: true } });
    audit.commit.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] }));
    expect(await code(svc.updateSettings(SCHOOL, { staffEmailEnabled: false }, ctx))).toBe('MESSAGING_SETTINGS_CHANGED');
  });
});

describe('the school choice on students writing to the office', () => {
  const on = (mode: string, staffMessages = 'on') => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStaffMessages: staffMessages, acadStudentOfficeMessages: mode } }); };
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  const stored = { staffEmailEnabled: false, version: 1, createdAt: 'a', createdBy: 'x' };

  it('refuses the choice while its switch is off', async () => {
    on('off');
    expect(await code(build().svc.updateSettings(SCHOOL, { staffEmailEnabled: false, studentOfficeMessagesEnabled: false }, ctx))).toBe('STUDENT_OFFICE_MESSAGES_DISABLED');
  });

  it('reads as allowed until a school turns it off, records the change, and a later save that leaves it out keeps it', async () => {
    on('on');
    expect(await build().svc.settings(SCHOOL, ctx)).toEqual({ schoolId: SCHOOL, staffEmailEnabled: false, studentOfficeMessagesEnabled: true });
    const first = build({ settings: stored });
    expect(await first.svc.updateSettings(SCHOOL, { staffEmailEnabled: false, studentOfficeMessagesEnabled: false }, ctx)).toMatchObject({ studentOfficeMessagesEnabled: false });
    expect(first.audit.commit.mock.calls[0][3][0]).toMatchObject({ before: { studentOfficeMessagesEnabled: true }, after: { studentOfficeMessagesEnabled: false } });
    const later = build({ settings: { ...stored, studentOfficeMessagesEnabled: false } });
    expect(await later.svc.updateSettings(SCHOOL, { staffEmailEnabled: true }, ctx)).toMatchObject({ staffEmailEnabled: true, studentOfficeMessagesEnabled: false });
    expect(later.audit.commit.mock.calls[0][2][0].Put.Item.studentOfficeMessagesEnabled).toBe(false);
  });

  it('needs staff messaging only when the staff email choice changes', async () => {
    on('on', 'off');
    expect(await code(build({ settings: stored }).svc.updateSettings(SCHOOL, { staffEmailEnabled: false, studentOfficeMessagesEnabled: false }, ctx))).toBe('ok');
    expect(await code(build({ settings: stored }).svc.updateSettings(SCHOOL, { staffEmailEnabled: true, studentOfficeMessagesEnabled: false }, ctx))).toBe('STAFF_MESSAGES_DISABLED');
  });
});

describe('messages role table', () => {
  const allowed = (out: Record<string, unknown>) => Object.keys(out).filter((p) => out[p] === 'allow').sort();
  const guards = new Map([[AcademicAggregatesStaffOnlyGuard, (_r: unknown, identity: any) => new AcademicAggregatesStaffOnlyGuard(identity)]]);
  const run = (handler: (...args: never[]) => unknown, extra: Record<string, unknown> = {}) =>
    roleTable(createAccessHarness({ service: 'academics', guards } as any), { controller: MessagesController, handler, query: { schoolId: SCHOOL }, ...extra }, async () => undefined);

  it('sending, the send log and the settings need scheduling:edit; the inbox is for staff with scheduling:view', async () => {
    const leaders = ['Principal', 'TenantAdmin', 'VicePrincipal'];
    expect(allowed(await run(MessagesController.prototype.sendToStaff, { query: {}, body: send() }))).toEqual(leaders);
    expect(allowed(await run(MessagesController.prototype.getStaffSend, { params: { sendId: 'm1' } }))).toEqual(leaders);
    expect(allowed(await run(MessagesController.prototype.getSettings))).toEqual(leaders);
    expect(allowed(await run(MessagesController.prototype.updateSettings, { body: { staffEmailEnabled: true } }))).toEqual(leaders);
    expect(allowed(await run(MessagesController.prototype.inbox))).toEqual(['Counselor', 'Principal', 'Staff', 'Teacher', 'TenantAdmin', 'VicePrincipal']);
  });
});

describe('StaffMessagesService reminders (#1601)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  const reminder = { reason: 'attendance_not_marked' as const, date: '2026-11-20' };
  const teacherSections = [section(S1, { staff: [{ staffId: 'st-a', classroomPosition: 'TeacherOfRecord' }] }), section(S2, { staff: [{ staffId: 'st-b', classroomPosition: 'TeacherOfRecord' }] })];

  it('the body takes a reason and a date, and at most 25 classrooms', () => {
    expect(sendStaffMessageSchema.safeParse(send({ reminder })).success).toBe(true);
    expect(sendStaffMessageSchema.safeParse(send({ reminder: { reason: 'x', date: '2026-11-20' } })).success).toBe(false);
    expect(sendStaffMessageSchema.safeParse(send({ reminder: { ...reminder, date: 'today' } })).success).toBe(false);
    const many = Array.from({ length: 26 }, (_, i) => `11111111-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect(sendStaffMessageSchema.safeParse(send({ reminder, sectionIds: many })).success).toBe(false);
  });

  it('is for school leads only', async () => {
    flags('on');
    const { svc, audit } = build({ sections: teacherSections, scope: { type: 'section', sectionIds: [S1, S2] } });
    expect(await code(svc.send(send({ reminder }), ctx, NOW))).toBe('REMINDER_LEADER_ONLY');
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('writes the reminder, a marker per classroom and an audited send in one transaction', async () => {
    flags('on');
    const { svc, audit, ddb } = build({ sections: teacherSections });
    ddb.batchGetItems.mockImplementation(async (_c: unknown, keys: any[]) => (keys[0].entityKey.startsWith('MESSAGE_REMINDER#') ? [] : teacherSections));
    await svc.send(send({ reminder }), ctx, NOW);
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items).toHaveLength(1 + 2 + 2);
    expect(items[1].Put.Item).toMatchObject({ entityType: 'MESSAGE_INBOX', reminder });
    expect(items[3].Put.Item.entityKey).toBe(`MESSAGE_REMINDER#${SCHOOL}#attendance_not_marked#${S1}#2026-11-20`);
    expect(events[0]).toMatchObject({ action: 'STAFF_REMINDER_SENT', after: { reminder } });
  });

  it('refuses a second reminder for the same classroom, reason and day, before and during the write', async () => {
    flags('on');
    const first = build({ sections: teacherSections });
    first.ddb.batchGetItems.mockImplementation(async (_c: unknown, keys: any[]) =>
      keys[0].entityKey.startsWith('MESSAGE_REMINDER#') ? [{ sectionId: S1, sendId: 'other' }] : teacherSections);
    const err: any = await svc(first).send(send({ reminder }), ctx, NOW).catch((e) => e);
    expect(err.response).toMatchObject({ code: 'REMINDER_RATE_LIMITED', meta: { sectionIds: [S1] } });
    expect(first.audit.commit).not.toHaveBeenCalled();

    const race = build({ sections: teacherSections });
    race.ddb.batchGetItems.mockImplementation(async (_c: unknown, keys: any[]) => (keys[0].entityKey.startsWith('MESSAGE_REMINDER#') ? [] : teacherSections));
    race.audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{}, {}, {}, { Code: 'ConditionalCheckFailed' }, {}, {}] }));
    expect(await code(race.svc.send(send({ reminder }), ctx, NOW))).toBe('REMINDER_RATE_LIMITED');
  });

  it('my reminders: the inbox filters to reminders and carries the reason and date', async () => {
    const { svc: s, ddb } = build({ staffId: 'st-a' });
    ddb.query.mockResolvedValue({ items: [{ sendId: 'm1', schoolId: SCHOOL, subject: 's', body: 'b', sectionIds: [S1], sentAt: NOW.toISOString(), sentBy: 'head-1', reminder }], hasMore: false });
    const res = await s.inbox({ schoolId: SCHOOL, kind: 'reminder' }, ctx);
    expect(ddb.query.mock.calls[0][3]).toBe('attribute_exists(reminder)');
    expect(res.items[0].reminder).toEqual(reminder);
  });
});

function svc(b: { svc: StaffMessagesService }) { return b.svc; }

describe('a staff message goes to who teaches on the school\'s day', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('includes a teacher starting today in Nepal while UTC still says yesterday', async () => {
    flags('on');
    const { svc, identity } = build({ sections: [section(S1, { staff: [{ staffId: 'st-new', classroomPosition: 'TeacherOfRecord', beginDate: '2026-11-21' }] })] });
    identity.getTenantTimezone.mockResolvedValue('Asia/Kathmandu');
    const res = await svc.send(send({ sectionIds: [S1], dryRun: true }), ctx, new Date('2026-11-20T19:00:00.000Z'));
    expect(res.recipients.map((r) => r.staffId)).toEqual(['st-new']);
  });
});
