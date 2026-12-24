import { NoticeReadersService } from './notice-readers.service';
import { NoticeAnnouncerService } from './notice-announcer.service';
import type { NoticeEntity } from './notices.service';
import type { DataScope } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const NOTICE = '55555555-5555-4555-8555-555555555555';
const SECTION_A = '66666666-6666-4666-8666-666666666666';
const SECTION_B = '77777777-7777-4777-8777-777777777777';
const NOW = new Date('2026-12-18T05:00:00.000Z');
const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const uid = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;

const ctx = (role: string, userId = 'leader-1'): RequestContext => ({ tenantId: TENANT, userId, role, jwtToken: 't' } as RequestContext);
const principal: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Principal' };
const office: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Staff' };
const accountant: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Accountant' };
const teacher: DataScope = { type: 'section', schoolId: SCHOOL, sectionIds: [SECTION_A], studentIds: [], role: 'Teacher' };
const guardian: DataScope = { type: 'student', schoolId: SCHOOL, studentIds: [sid(1)], role: 'Parent' };

function notice(over: Partial<NoticeEntity> = {}): NoticeEntity {
  return {
    tenantId: TENANT, entityKey: `NOTICE#${SCHOOL}#${NOTICE}`, entityType: 'NOTICE', gsi1pk: 'x', gsi1sk: 'y',
    noticeId: NOTICE, schoolId: SCHOOL, title: 'Winter break', body: 'School closes on Friday.', audience: 'families',
    status: 'published', publishAt: '2026-12-17T00:00:00.000Z', requiresAck: true, isActive: true,
    createdAt: '2026-12-17T00:00:00.000Z', createdBy: 'principal-1', updatedAt: '2026-12-17T00:00:00.000Z', updatedBy: 'principal-1', version: 1,
    ...over,
  };
}

const students = [
  { studentId: sid(1), firstName: 'Leo', lastName: 'Ortiz', status: 'active', currentGradeLevel: '5', guardians: [{ userId: uid(1), firstName: 'Maya', lastName: 'Ortiz' }] },
  { studentId: sid(2), firstName: 'Ana', lastName: 'Ruiz', status: 'active', currentGradeLevel: '5', portalUserId: uid(3), guardians: [{ userId: uid(1), firstName: 'Maya', lastName: 'Ortiz' }, { userId: uid(2), firstName: 'Tom', lastName: 'Ruiz' }] },
  { studentId: sid(3), firstName: 'Old', lastName: 'Leaver', status: 'inactive', guardians: [{ userId: uid(9), firstName: 'Gone', lastName: 'Away' }] },
];

function setup(scope: DataScope, opts: {
  stored?: NoticeEntity | null; reads?: unknown[]; remindRow?: unknown; staff?: unknown[]; staffFails?: boolean;
  enrolments?: Record<string, unknown[]>; sendStatus?: string; commitError?: Error; reminded?: Array<{ party: string; remindedOn: string }>;
} = {}) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getSystemClient: jest.fn().mockReturnValue({}),
    getTableName: jest.fn().mockReturnValue('academics'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      if (key.startsWith('NOTICE_REMIND#')) return opts.remindRow ?? null;
      return opts.stored === undefined ? notice() : opts.stored;
    }),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => {
      if (prefix.startsWith('NOTICE_READ#')) return { items: opts.reads ?? [] };
      if (prefix.startsWith('SEC_ENROLL#')) return { items: opts.enrolments?.[prefix.split('#')[2]] ?? [] };
      return { items: [] };
    }),
    queryGSI: jest.fn().mockResolvedValue({ items: students }),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => (opts.reminded ?? [])
      .map((r) => ({ entityType: 'REMINDED_PARTY', entityKey: `REMINDED#notice#${SCHOOL}#${NOTICE}#${r.party}`, ...r }))
      .filter((r) => keys.some((k) => k.entityKey === r.entityKey))),
    batchWriteItems: jest.fn().mockResolvedValue(undefined),
  };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue(scope) };
  const identity = {
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    checkPermission: jest.fn().mockResolvedValue({ allowed: true }),
    getSchoolStaff: jest.fn(async () => {
      if (opts.staffFails) throw new Error('identity down');
      return { items: opts.staff ?? [], hasMore: false };
    }),
  };
  const audit = { commit: jest.fn(async () => { if (opts.commitError) throw opts.commitError; return 'committed'; }) };
  const systemMessages = { send: jest.fn().mockResolvedValue({ status: opts.sendStatus ?? 'queued', sendId: 'x', recipients: 1 }) };
  const announcer = new NoticeAnnouncerService(ddb as never, identity as never, systemMessages as never);
  const svc = new NoticeReadersService(ddb as never, dataScope as never, identity as never, audit as never, announcer, systemMessages as never);
  return { svc, ddb, identity, audit, systemMessages, announcer };
}

const read = (userId: string, readAt: string, acknowledgedAt?: string) => ({ entityType: 'NOTICE_READ', userId, readAt, ...(acknowledgedAt && { acknowledgedAt }) });

describe('NoticeReadersService (#2369)', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadNotices: 'on', acadNoticeReaders: 'on' } });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
  });

  it('is 404 while the switch is off, even with the notice board on', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadNotices: 'on' } });
    const { svc, systemMessages } = setup(principal);
    await expect(svc.readers(SCHOOL, NOTICE, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'NOTICE_READERS_DISABLED' } });
    await expect(svc.remind(SCHOOL, NOTICE, ctx('Principal'), NOW)).rejects.toMatchObject({ response: { code: 'NOTICE_READERS_DISABLED' } });
    expect(systemMessages.send).not.toHaveBeenCalled();
  });

  it('gives leaders the counts and the names of who has and hasn\'t read, with when', async () => {
    const { svc } = setup(principal, { reads: [read(uid(2), '2026-12-17T09:00:00.000Z', '2026-12-17T09:01:00.000Z'), read(uid(1), '2026-12-17T08:00:00.000Z'), read('leader-1', '2026-12-17T07:00:00.000Z')] });
    const out = await svc.readers(SCHOOL, NOTICE, ctx('Principal'));
    expect(out).toMatchObject({ noticeId: NOTICE, audience: 'families', requiresAck: true, audienceCount: 3, readCount: 2, notReadCount: 1, acknowledgedCount: 1, otherReadCount: 1 });
    expect(out.read).toEqual([
      { party: `guardian:${uid(1)}`, kind: 'guardian', name: 'Maya Ortiz', students: [{ studentId: sid(1), name: 'Leo Ortiz' }, { studentId: sid(2), name: 'Ana Ruiz' }], readAt: '2026-12-17T08:00:00.000Z' },
      { party: `guardian:${uid(2)}`, kind: 'guardian', name: 'Tom Ruiz', students: [{ studentId: sid(2), name: 'Ana Ruiz' }], readAt: '2026-12-17T09:00:00.000Z', acknowledgedAt: '2026-12-17T09:01:00.000Z' },
    ]);
    expect(out.notRead).toEqual([{ party: `student:${sid(2)}`, kind: 'student', name: 'Ana Ruiz', students: [{ studentId: sid(2), name: 'Ana Ruiz' }] }]);
    expect(out).not.toHaveProperty('partial');
    expect(out).not.toHaveProperty('remindedToday');
  });

  it('leaves restricted guardians and families of students who left out of the audience and the reminder', async () => {
    const { svc, ddb, systemMessages } = setup(principal);
    ddb.queryGSI.mockResolvedValue({ items: [
      { ...students[1], guardians: [{ userId: uid(1), firstName: 'Maya', lastName: 'Ortiz' }, { userId: uid(2), firstName: 'Tom', lastName: 'Ruiz', contactRestricted: true }] },
      { studentId: sid(4), firstName: 'Ben', lastName: 'Lee', status: 'withdrawn', portalUserId: uid(5), guardians: [{ userId: uid(4), firstName: 'Kim', lastName: 'Lee' }] },
    ] });
    const out = await svc.readers(SCHOOL, NOTICE, ctx('Principal'));
    expect(out.notRead.map((p) => p.party).sort()).toEqual([`guardian:${uid(1)}`, `student:${sid(2)}`]);
    expect(out.audienceCount).toBe(2);
    await svc.remind(SCHOOL, NOTICE, ctx('Principal'), NOW);
    expect(systemMessages.send.mock.calls.flatMap((c) => c[1].recipients).sort()).toEqual([`guardian:${uid(1)}`, `student:${sid(2)}`]);
  });

  it('counts the same families the publish announcement tells', async () => {
    const { svc, announcer, systemMessages } = setup(principal);
    const out = await svc.readers(SCHOOL, NOTICE, ctx('Principal'));
    await announcer.announce(notice(), ctx('Principal'), NOW);
    expect(out.notRead.map((p) => p.party).sort()).toEqual([...systemMessages.send.mock.calls[0][1].recipients].sort());
  });

  it('adds the school\'s active staff with a login to a whole-school notice, and only staff to a staff notice', async () => {
    const staff = [
      { staffId: sid(10), userId: uid(10), firstName: 'Sam', lastSurname: 'Lee', role: 'Teacher', schoolAssignments: [{ schoolId: SCHOOL, isPrimary: true, role: 'Teacher' }] },
      { staffId: sid(11), firstName: 'No', lastSurname: 'Login', role: 'Staff' },
    ];
    const school = setup(principal, { stored: notice({ audience: 'school' }), staff, reads: [read(uid(10), '2026-12-17T08:00:00.000Z')] });
    const out = await school.svc.readers(SCHOOL, NOTICE, ctx('Principal'));
    expect(out.audienceCount).toBe(4);
    expect(out.read).toEqual([{ party: `staff:${sid(10)}`, kind: 'staff', name: 'Sam Lee', role: 'Teacher', readAt: '2026-12-17T08:00:00.000Z' }]);
    expect(school.identity.getSchoolStaff).toHaveBeenCalledWith(SCHOOL, expect.anything(), expect.objectContaining({ employmentStatus: 'active' }));

    const staffOnly = setup(principal, { stored: notice({ audience: 'staff' }), staff });
    const so = await staffOnly.svc.readers(SCHOOL, NOTICE, ctx('Principal'));
    expect(so.notRead.map((p) => p.kind)).toEqual(['staff']);
    expect(staffOnly.ddb.queryGSI).not.toHaveBeenCalled();
  });

  it('marks the report partial, not failed, when the staff list cannot be read', async () => {
    const { svc } = setup(principal, { stored: notice({ audience: 'school' }), staffFails: true });
    const out = await svc.readers(SCHOOL, NOTICE, ctx('Principal'));
    expect(out).toMatchObject({ partial: true, audienceCount: 3 });
  });

  it('lets office staff read it, and never families, students or other staff', async () => {
    await expect(setup(office).svc.readers(SCHOOL, NOTICE, ctx('Staff'))).resolves.toMatchObject({ noticeId: NOTICE });
    for (const [scope, role] of [[guardian, 'Parent'], [{ type: 'student', schoolId: SCHOOL, studentIds: [sid(2)], role: 'Student' }, 'Student'], [accountant, 'Accountant']] as const) {
      const { svc } = setup(scope as DataScope);
      await expect(svc.readers(SCHOOL, NOTICE, ctx(role))).rejects.toMatchObject({ response: { code: 'NOTICE_READERS_STAFF_ONLY' } });
      await expect(svc.remind(SCHOOL, NOTICE, ctx(role), NOW)).rejects.toMatchObject({ response: { code: 'NOTICE_READERS_STAFF_ONLY' } });
    }
  });

  it('lets a teacher read the names only for their own class notice', async () => {
    const own = setup(teacher, { stored: notice({ sectionIds: [SECTION_A] }), enrolments: { [SECTION_A]: [{ studentId: sid(1), isActive: true, enrolledAt: '2026-04-01T00:00:00.000Z' }] } });
    const out = await own.svc.readers(SCHOOL, NOTICE, ctx('Teacher', 'teacher-1'));
    expect(out.notRead.map((p) => p.name)).toEqual(['Maya Ortiz']);

    for (const n of [notice(), notice({ sectionIds: [SECTION_A, SECTION_B] }), notice({ sectionIds: [SECTION_A], gradeLevels: ['5'] })]) {
      await expect(setup(teacher, { stored: n }).svc.readers(SCHOOL, NOTICE, ctx('Teacher', 'teacher-1'))).rejects.toMatchObject({ response: { code: 'NOTICE_READERS_STAFF_ONLY' } });
    }
    await expect(setup(teacher, { stored: notice({ createdBy: 'teacher-1' }) }).svc.readers(SCHOOL, NOTICE, ctx('Teacher', 'teacher-1'))).resolves.toMatchObject({ noticeId: NOTICE });
  });

  it('is 404 for a notice that does not exist or was deleted', async () => {
    await expect(setup(principal, { stored: null }).svc.readers(SCHOOL, NOTICE, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'NOTICE_NOT_FOUND' } });
    await expect(setup(principal, { stored: notice({ isActive: false }) }).svc.readers(SCHOOL, NOTICE, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'NOTICE_NOT_FOUND' } });
  });

  it('reminds only the non-readers, families on in-app and push, staff on in-app only, once a school day', async () => {
    const staff = [{ staffId: sid(10), userId: uid(10), firstName: 'Sam', lastSurname: 'Lee', role: 'Teacher' }];
    const { svc, systemMessages, audit } = setup(principal, { stored: notice({ audience: 'school' }), staff, reads: [read(uid(1), '2026-12-17T08:00:00.000Z')] });
    const out = await svc.remind(SCHOOL, NOTICE, ctx('Principal'), NOW);
    expect(out).toEqual({ status: 'sent', date: '2026-12-18', count: 3 });
    expect(systemMessages.send).toHaveBeenCalledTimes(2);
    const [fam, stf] = systemMessages.send.mock.calls.map((c) => c[1]);
    expect(fam).toMatchObject({
      schoolId: SCHOOL, source: 'notices.reminder', dedupeKey: `${NOTICE}:2026-12-18:f0`, category: 'notice', title: 'Winter break',
      link: `/notices/${NOTICE}`, channels: ['in_app', 'push'], recipients: [`guardian:${uid(2)}`, `student:${sid(2)}`],
    });
    expect(stf).toMatchObject({ dedupeKey: `${NOTICE}:2026-12-18:s0`, channels: ['in_app'], recipients: [`staff:${sid(10)}`] });
    const [, , items, events] = audit.commit.mock.calls[0] as unknown as [unknown, unknown, Array<{ Put: { Item: Record<string, unknown>; ConditionExpression: string } }>, Array<Record<string, unknown>>];
    expect(items[0].Put.Item).toMatchObject({ entityKey: `NOTICE_REMIND#${SCHOOL}#${NOTICE}#2026-12-18`, entityType: 'NOTICE_REMIND', count: 3 });
    expect(items[0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(events[0]).toMatchObject({ action: 'NOTICE_REMINDED', target: { type: 'notice', id: NOTICE } });
  });

  it('sends nothing again the same day, and says when the day\'s reminder went', async () => {
    const remindRow = { entityType: 'NOTICE_REMIND', date: '2026-12-18', sentAt: '2026-12-18T04:00:00.000Z', count: 2 };
    const { svc, systemMessages } = setup(principal, { remindRow });
    expect(await svc.remind(SCHOOL, NOTICE, ctx('Principal'), NOW)).toEqual({ status: 'already_sent', date: '2026-12-18', count: 2 });
    expect(systemMessages.send).not.toHaveBeenCalled();
    expect((await svc.readers(SCHOOL, NOTICE, ctx('Principal'))).remindedToday).toEqual({ date: '2026-12-18', at: '2026-12-18T04:00:00.000Z', count: 2 });
  });

  it('treats a racing second call as already sent: the sends are duplicates and the day row exists', async () => {
    const err = Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
    const { svc } = setup(principal, { sendStatus: 'duplicate', commitError: err });
    expect(await svc.remind(SCHOOL, NOTICE, ctx('Principal'), NOW)).toMatchObject({ status: 'already_sent' });
  });

  it('answers nobody when everyone has read, and disabled when system messages are off', async () => {
    const all = setup(principal, { reads: [read(uid(1), '2026-12-17T08:00:00.000Z'), read(uid(2), '2026-12-17T08:00:00.000Z'), read(uid(3), '2026-12-17T08:00:00.000Z')] });
    expect(await all.svc.remind(SCHOOL, NOTICE, ctx('Principal'), NOW)).toEqual({ status: 'nobody', date: '2026-12-18', count: 0 });
    expect(all.systemMessages.send).not.toHaveBeenCalled();

    const off = setup(principal, { sendStatus: 'disabled' });
    expect(await off.svc.remind(SCHOOL, NOTICE, ctx('Principal'), NOW)).toEqual({ status: 'disabled', date: '2026-12-18', count: 0 });
    expect(off.audit.commit).not.toHaveBeenCalled();
  });

  it('refuses to remind a notice that is not live now', async () => {
    for (const n of [notice({ status: 'draft' }), notice({ status: 'withdrawn' }), notice({ publishAt: '2026-12-19T00:00:00.000Z' }), notice({ expiresAt: '2026-12-18T00:00:00.000Z' })]) {
      const { svc, systemMessages } = setup(principal, { stored: n });
      await expect(svc.remind(SCHOOL, NOTICE, ctx('Principal'), NOW)).rejects.toMatchObject({ response: { code: 'NOTICE_NOT_LIVE' } });
      expect(systemMessages.send).not.toHaveBeenCalled();
    }
  });
});

describe('NoticeReadersService remind, one per person a day (#2421)', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadNotices: 'on', acadNoticeReaders: 'on', acadFormRemind: 'on' } });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
  });

  const reads = [read(uid(1), '2026-12-17T08:00:00.000Z'), read(uid(2), '2026-12-17T09:00:00.000Z', '2026-12-17T09:01:00.000Z')];

  it('reminds who has not read and, when the notice asks for it, who has not acknowledged', async () => {
    const { svc, systemMessages, ddb, audit } = setup(principal, { reads });
    expect(await svc.remind(SCHOOL, NOTICE, ctx('Principal'), NOW)).toEqual({ status: 'sent', date: '2026-12-18', count: 2, sent: 2, skipped: 0 });
    expect(systemMessages.send).toHaveBeenCalledTimes(1);
    expect(systemMessages.send.mock.calls[0][1]).toMatchObject({
      source: 'notices.reminder', category: 'notice', recipients: [`guardian:${uid(1)}`, `student:${sid(2)}`],
      body: 'Reminder: please read and acknowledge this notice.', link: `/notices/${NOTICE}`, channels: ['in_app', 'push'],
    });
    expect(ddb.batchWriteItems.mock.calls[0][1]).toHaveLength(2);
    const [, , items, events] = audit.commit.mock.calls[0] as unknown as [unknown, unknown, Array<{ Update: { Key: { entityKey: string }; UpdateExpression: string } }>, Array<{ after: unknown }>];
    expect(items[0].Update.Key.entityKey).toBe(`NOTICE_REMIND#${SCHOOL}#${NOTICE}#2026-12-18`);
    expect(items[0].Update.UpdateExpression).toContain('ADD #count :c');
    expect(events[0].after).toEqual({ date: '2026-12-18', sent: 2, skipped: 0 });
  });

  it('reminds only who has not read when the notice asks for no acknowledgement', async () => {
    const { svc, systemMessages } = setup(principal, { reads, stored: notice({ requiresAck: false }) });
    expect(await svc.remind(SCHOOL, NOTICE, ctx('Principal'), NOW)).toMatchObject({ status: 'sent', sent: 1, skipped: 0 });
    expect(systemMessages.send.mock.calls[0][1]).toMatchObject({ recipients: [`student:${sid(2)}`], body: 'Reminder: please read this notice.' });
  });

  it('skips a family reminded today, so a second call sends nothing', async () => {
    const first = setup(principal, { reads, reminded: [{ party: `guardian:${uid(1)}`, remindedOn: '2026-12-18' }, { party: `student:${sid(2)}`, remindedOn: '2026-12-17' }] });
    expect(await first.svc.remind(SCHOOL, NOTICE, ctx('Principal'), NOW)).toMatchObject({ status: 'sent', sent: 1, skipped: 1 });
    expect(first.systemMessages.send.mock.calls[0][1].recipients).toEqual([`student:${sid(2)}`]);

    const again = setup(principal, { reads, reminded: [{ party: `guardian:${uid(1)}`, remindedOn: '2026-12-18' }, { party: `student:${sid(2)}`, remindedOn: '2026-12-18' }] });
    expect(await again.svc.remind(SCHOOL, NOTICE, ctx('Principal'), NOW)).toEqual({ status: 'already_sent', date: '2026-12-18', count: 0, sent: 0, skipped: 2 });
    expect(again.systemMessages.send).not.toHaveBeenCalled();
    expect(again.audit.commit).not.toHaveBeenCalled();
  });

  it('keeps staff on in-app only', async () => {
    const staff = [{ staffId: sid(10), userId: uid(10), firstName: 'Sam', lastSurname: 'Lee', role: 'Teacher' }];
    const { svc, systemMessages } = setup(principal, { stored: notice({ audience: 'staff' }), staff });
    expect(await svc.remind(SCHOOL, NOTICE, ctx('Principal'), NOW)).toMatchObject({ status: 'sent', sent: 1 });
    expect(systemMessages.send).toHaveBeenCalledTimes(1);
    expect(systemMessages.send.mock.calls[0][1]).toMatchObject({ recipients: [`staff:${sid(10)}`], channels: ['in_app'] });
  });

  it('says nobody when everyone has read and acknowledged', async () => {
    const all = [read(uid(1), '2026-12-17T08:00:00.000Z', '2026-12-17T08:00:00.000Z'), read(uid(2), '2026-12-17T08:00:00.000Z', '2026-12-17T08:00:00.000Z'), read(uid(3), '2026-12-17T08:00:00.000Z', '2026-12-17T08:00:00.000Z')];
    const { svc, systemMessages } = setup(principal, { reads: all });
    expect(await svc.remind(SCHOOL, NOTICE, ctx('Principal'), NOW)).toMatchObject({ status: 'nobody', sent: 0, skipped: 0 });
    expect(systemMessages.send).not.toHaveBeenCalled();
  });

  it('keeps the same callers: a family is refused', async () => {
    const { svc, systemMessages } = setup(guardian);
    await expect(svc.remind(SCHOOL, NOTICE, ctx('Parent', uid(1)), NOW)).rejects.toMatchObject({ response: { code: 'NOTICE_READERS_STAFF_ONLY' } });
    expect(systemMessages.send).not.toHaveBeenCalled();
  });
});
