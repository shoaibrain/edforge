import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { NoticesService, type NoticeEntity } from './notices.service';
import type { DataScope } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const CHILD = '33333333-3333-4333-8333-333333333333';
const NOTICE = '55555555-5555-4555-8555-555555555555';
const SECTION_A = '66666666-6666-4666-8666-666666666666';
const SECTION_B = '77777777-7777-4777-8777-777777777777';
const NOW = '2026-12-17T06:00:00.000Z';

const ctx = (role: string, userId = 'user-1'): RequestContext => ({ tenantId: TENANT, userId, role, jwtToken: 't', email: 'x@example.com' } as RequestContext);
const guardianScope: DataScope = { type: 'student', schoolId: SCHOOL, studentIds: [CHILD], role: 'Parent' };
const principalScope: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Principal' };
const teacherScope: DataScope = { type: 'section', schoolId: SCHOOL, sectionIds: [SECTION_A], studentIds: [CHILD], role: 'Teacher' };

function notice(over: Partial<NoticeEntity> = {}): NoticeEntity {
  return {
    tenantId: TENANT, entityKey: `NOTICE#${SCHOOL}#${NOTICE}`, entityType: 'NOTICE',
    gsi1pk: `TENANT#${TENANT}#SCHOOL#${SCHOOL}`, gsi1sk: `NOTICE#2026-12-16T00:00:00.000Z#${NOTICE}`,
    noticeId: NOTICE, schoolId: SCHOOL, title: 'Winter break', body: 'School closes on Friday.', audience: 'school',
    status: 'published', publishAt: '2026-12-16T00:00:00.000Z', requiresAck: false, isActive: true,
    createdAt: '2026-12-16T00:00:00.000Z', createdBy: 'principal-1', updatedAt: '2026-12-16T00:00:00.000Z', updatedBy: 'principal-1', version: 1,
    ...over,
  };
}

function setup(scope: DataScope, opts: { stored?: NoticeEntity; listed?: NoticeEntity[]; grade?: string; sections?: string[]; receipts?: unknown[]; tagStudents?: string[]; groupStudents?: string[]; schoolCheck?: { allowed: boolean; reason?: string }; audience?: Array<{ noticeId: string; gen: string; studentId: string }> } = {}) {
  const send = jest.fn().mockImplementation(async (cmd: { params?: Record<string, unknown> }) => {
    if (cmd.params?.UpdateExpression) return { Attributes: { readAt: NOW, ...(String(cmd.params.UpdateExpression).includes('acknowledgedAt') && { acknowledgedAt: NOW }) } };
    return { Items: opts.listed ?? [] };
  });
  const dynamoDb = {
    getClient: jest.fn().mockResolvedValue({ send }),
    getTableName: jest.fn().mockReturnValue('academics'),
    getItem: jest.fn().mockImplementation(async (_c: unknown, _t: string, key: string) => {
      if (key.startsWith('STUDENT#')) return { studentId: CHILD, status: 'active', currentGradeLevel: opts.grade ?? '5' };
      return opts.stored;
    }),
    queryGSI: jest.fn().mockResolvedValue({ items: (opts.sections ?? []).map((sectionId) => ({ sectionId, schoolId: SCHOOL, isActive: true, enrolledAt: '2026-04-01T00:00:00.000Z' })) }),
    query: jest.fn().mockResolvedValue({ items: opts.receipts ?? [] }),
    batchGetItems: jest.fn().mockImplementation(async (_c: unknown, keys: Array<{ entityKey: string }>) => (opts.audience ?? [])
      .map((a) => ({ entityType: 'NOTICE_AUDIENCE', ...a, entityKey: `NOTICE_AUDIENCE#${SCHOOL}#${a.noticeId}#${a.gen}#${a.studentId}` }))
      .filter((row) => keys.some((k) => k.entityKey === row.entityKey))),
    batchWriteItems: jest.fn().mockResolvedValue(undefined),
  };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue(scope) };
  const audit = { commit: jest.fn().mockResolvedValue('committed') };
  const peopleTags = { tagStudentIds: jest.fn().mockResolvedValue(new Set(opts.tagStudents ?? [])) };
  const peopleGroups = { resolveGroupStudentIds: jest.fn().mockResolvedValue(opts.groupStudents ?? []) };
  const announcer = { announce: jest.fn().mockResolvedValue(undefined) };
  const identity = { checkPermission: jest.fn().mockResolvedValue(opts.schoolCheck ?? { allowed: true }) };
  const service = new NoticesService(dynamoDb as never, dataScope as never, audit as never, peopleTags as never, peopleGroups as never, announcer as never, identity as never);
  return { service, identity, dynamoDb, audit, send, peopleTags, peopleGroups, announcer };
}

describe('NoticesService (#1779)', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadNotices: 'on' } });
    jest.useFakeTimers({ now: new Date(NOW), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.useRealTimers();
  });

  const post = { title: 'Winter break', body: 'School closes on Friday.', audience: 'families' as const, publish: true };

  it('is 404 while the flag is off', async () => {
    delete process.env.CORE_FLAGS_JSON;
    const { service } = setup(principalScope);
    await expect(service.create(SCHOOL, post, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'NOTICES_DISABLED' } });
  });

  it('lets a principal publish now, keyed under the school, with its audit row', async () => {
    const { service, audit, announcer } = setup(principalScope);
    const out = await service.create(SCHOOL, post, ctx('Principal', 'principal-1'));
    expect(out).toMatchObject({ status: 'published', publishAt: NOW, requiresAck: false });
    expect(announcer.announce).toHaveBeenCalledTimes(1);
    expect(announcer.announce.mock.calls[0][0]).toMatchObject({ noticeId: out.noticeId, status: 'published' });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(items[0].Put.Item.entityKey).toBe(`NOTICE#${SCHOOL}#${out.noticeId}`);
    expect(items[0].Put.Item.gsi1sk).toBe(`NOTICE#${NOW}#${out.noticeId}`);
    expect(events[0]).toMatchObject({ action: 'NOTICE_PUBLISHED', target: { type: 'notice', id: out.noticeId } });
  });

  it('announces nothing for a draft or a plain edit', async () => {
    const { service, announcer } = setup(principalScope, { stored: notice({ status: 'draft', publishAt: undefined }) });
    await service.create(SCHOOL, { ...post, publish: false }, ctx('Principal', 'principal-1'));
    await service.update(SCHOOL, NOTICE, { title: 'New title', version: 1 }, ctx('Principal'));
    expect(announcer.announce).not.toHaveBeenCalled();
  });

  describe('go-live announcement for a scheduled notice', () => {
    const later = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const evenLater = new Date(Date.now() + 31 * 86_400_000).toISOString();
    const outboxOf = (items: any[]) => items.filter((i) => i.Put?.Item?.entityType === 'OUTBOX').map((i) => i.Put.Item);

    it('writes the go-live job with the notice, due at its publish time, and announces nothing now', async () => {
      const { service, audit, announcer } = setup(principalScope);
      const out = await service.create(SCHOOL, { ...post, publishAt: later }, ctx('Principal', 'principal-1'));
      const jobs = outboxOf(audit.commit.mock.calls[0][2]);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ kind: 'NOTICE_GO_LIVE', nextAttemptAt: later, payload: { schoolId: SCHOOL, noticeId: out.noticeId, publishAt: later } });
      expect(announcer.announce).toHaveBeenCalledTimes(1);
    });

    it('writes no job for a notice live now, a draft, or a staff notice', async () => {
      const a = setup(principalScope);
      await a.service.create(SCHOOL, post, ctx('Principal', 'principal-1'));
      const b = setup(principalScope);
      await b.service.create(SCHOOL, { ...post, publish: false, publishAt: later }, ctx('Principal', 'principal-1'));
      const c = setup(principalScope);
      await c.service.create(SCHOOL, { ...post, audience: 'staff', publishAt: later }, ctx('Principal', 'principal-1'));
      for (const t of [a, b, c]) expect(outboxOf(t.audit.commit.mock.calls[0][2])).toHaveLength(0);
    });

    it('writes a job when a draft is published for later or a scheduled time changes, not on a plain edit', async () => {
      const draft = setup(principalScope, { stored: notice({ status: 'draft', publishAt: undefined }) });
      await draft.service.update(SCHOOL, NOTICE, { action: 'publish', publishAt: later, version: 1 }, ctx('Principal'));
      expect(outboxOf(draft.audit.commit.mock.calls[0][2])).toHaveLength(1);

      const scheduled = notice({ status: 'published', publishAt: later });
      const resched = setup(principalScope, { stored: scheduled });
      await resched.service.update(SCHOOL, NOTICE, { publishAt: evenLater, version: 1 }, ctx('Principal'));
      expect(outboxOf(resched.audit.commit.mock.calls[0][2])[0].payload.publishAt).toBe(evenLater);

      const toNow = setup(principalScope, { stored: scheduled });
      await toNow.service.update(SCHOOL, NOTICE, { publishAt: NOW, version: 1 }, ctx('Principal'));
      expect(toNow.announcer.announce).toHaveBeenCalledTimes(1);
      expect(toNow.announcer.announce.mock.calls[0][0]).toMatchObject({ noticeId: NOTICE, publishAt: NOW });

      const laterAgain = setup(principalScope, { stored: scheduled });
      await laterAgain.service.update(SCHOOL, NOTICE, { publishAt: evenLater, version: 1 }, ctx('Principal'));
      expect(laterAgain.announcer.announce).not.toHaveBeenCalled();

      const edit = setup(principalScope, { stored: scheduled });
      await edit.service.update(SCHOOL, NOTICE, { title: 'Fixed typo', version: 1 }, ctx('Principal'));
      expect(outboxOf(edit.audit.commit.mock.calls[0][2])).toHaveLength(0);
    });
  });

  it('refuses a leader the school has taken the notice board from, and asks identity nothing about others', async () => {
    const refused = { allowed: false, reason: 'SCHOOL_ANSWER' };
    const narrowed = setup(principalScope, { schoolCheck: refused });
    await expect(narrowed.service.create(SCHOOL, post, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'NOTICE_MANAGERS_ONLY' } });
    expect(narrowed.identity.checkPermission).toHaveBeenCalledWith('user-1', 'school-notices', 'view', SCHOOL, expect.anything());

    const down = setup(principalScope, { schoolCheck: { allowed: false, reason: 'Permission check unavailable' } });
    await expect(down.service.create(SCHOOL, post, ctx('Principal', 'principal-1'))).resolves.toBeDefined();

    const older = setup(principalScope, { schoolCheck: { allowed: false, reason: 'Permission not granted' } });
    await expect(older.service.create(SCHOOL, post, ctx('Principal', 'principal-1'))).resolves.toBeDefined();

    const teacher = setup(teacherScope);
    await expect(teacher.service.create(SCHOOL, post, ctx('Teacher'))).rejects.toBeInstanceOf(ForbiddenException);
    expect(teacher.identity.checkPermission).not.toHaveBeenCalled();
  });

  it('refuses a guardian or a teacher who tries to post', async () => {
    await expect(setup(guardianScope).service.create(SCHOOL, post, ctx('Parent'))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(setup(teacherScope).service.create(SCHOOL, post, ctx('Teacher'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses an expiry before the publish time', async () => {
    const { service } = setup(principalScope);
    await expect(service.create(SCHOOL, { ...post, publishAt: '2026-12-20T00:00:00.000Z', expiresAt: '2026-12-19T00:00:00.000Z' }, ctx('Principal')))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('reads the guardian list only up to now and drops staff, expired and unmatched notices', async () => {
    const listed = [
      notice({ noticeId: 'n-school' }),
      notice({ noticeId: 'n-staff', audience: 'staff' }),
      notice({ noticeId: 'n-expired', expiresAt: '2026-12-17T00:00:00.000Z' }),
      notice({ noticeId: 'n-grade5', audience: 'families', gradeLevels: ['5'] }),
      notice({ noticeId: 'n-grade9', audience: 'families', gradeLevels: ['9'] }),
      notice({ noticeId: 'n-section-a', audience: 'families', sectionIds: [SECTION_A] }),
      notice({ noticeId: 'n-section-b', audience: 'families', sectionIds: [SECTION_B] }),
      notice({ noticeId: 'n-draft', status: 'draft' }),
      notice({ noticeId: 'n-other-school', schoolId: 'other' }),
    ];
    const { service, send } = setup(guardianScope, { listed, grade: '5', sections: [SECTION_A] });
    const out = await service.list({ schoolId: SCHOOL, view: 'mine' }, ctx('Parent'));
    expect(out.items.map((n) => n.noticeId)).toEqual(['n-school', 'n-grade5', 'n-section-a']);
    const q = send.mock.calls[0][0].params;
    expect(q.KeyConditionExpression).toBe('gsi1pk = :pk AND gsi1sk BETWEEN :lo AND :hi');
    expect(q.ExpressionAttributeValues[':hi']).toBe(`NOTICE#${NOW}~`);
    expect(q.ExpressionAttributeValues[':lo']).toBe('NOTICE#2026-09-18T06:00:00.000Z');
    expect(q.ExpressionAttributeValues[':pk']).toBe(`TENANT#${TENANT}#SCHOOL#${SCHOOL}`);
  });

  it('shows staff every published notice, and only managers the manage view', async () => {
    const listed = [notice({ noticeId: 'n-staff', audience: 'staff' }), notice({ noticeId: 'n-grade9', audience: 'families', gradeLevels: ['9'] })];
    const teacher = setup(teacherScope, { listed });
    expect((await teacher.service.list({ schoolId: SCHOOL, view: 'mine' }, ctx('Teacher'))).items).toHaveLength(2);
    await expect(teacher.service.list({ schoolId: SCHOOL, view: 'manage' }, ctx('Teacher'))).rejects.toBeInstanceOf(ForbiddenException);
    const principal = setup(principalScope, { listed: [notice({ status: 'draft' })] });
    expect((await principal.service.list({ schoolId: SCHOOL, view: 'manage' }, ctx('Principal'))).items).toHaveLength(1);
  });

  it('answers 404 for a notice outside the guardian\'s audience, and for a scheduled one', async () => {
    await expect(setup(guardianScope, { stored: notice({ audience: 'staff' }) }).service.get(SCHOOL, NOTICE, ctx('Parent'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(setup(guardianScope, { stored: notice({ audience: 'families', gradeLevels: ['9'] }), grade: '5' }).service.get(SCHOOL, NOTICE, ctx('Parent')))
      .rejects.toBeInstanceOf(NotFoundException);
    await expect(setup(guardianScope, { stored: notice({ publishAt: '2026-12-20T00:00:00.000Z' }) }).service.get(SCHOOL, NOTICE, ctx('Parent')))
      .rejects.toBeInstanceOf(NotFoundException);
    await expect(setup(guardianScope, { stored: notice({ status: 'withdrawn' }) }).service.acknowledge(SCHOOL, NOTICE, ctx('Parent')))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  it('records a read receipt on GET, first read kept', async () => {
    const { service, send } = setup(guardianScope, { stored: notice() });
    const out = await service.get(SCHOOL, NOTICE, ctx('Parent', 'parent-1'));
    expect(out.readAt).toBe(NOW);
    const u = send.mock.calls[0][0].params;
    expect(u.Key).toEqual({ tenantId: TENANT, entityKey: `NOTICE_READ#${SCHOOL}#${NOTICE}#parent-1` });
    expect(u.UpdateExpression).toContain('readAt = if_not_exists(readAt, :now)');
    expect(u.UpdateExpression).not.toContain('acknowledgedAt');
  });

  it('writes no receipt when a manager opens a draft', async () => {
    const { service, send } = setup(principalScope, { stored: notice({ status: 'draft', publishAt: undefined }) });
    await service.get(SCHOOL, NOTICE, ctx('Principal'));
    expect(send).not.toHaveBeenCalled();
  });

  it('acknowledges idempotently, and only a notice that asks for it', async () => {
    const { service, send } = setup(guardianScope, { stored: notice({ requiresAck: true }) });
    const out = await service.acknowledge(SCHOOL, NOTICE, ctx('Parent', 'parent-1'));
    expect(out.acknowledgedAt).toBe(NOW);
    expect(send.mock.calls[0][0].params.UpdateExpression).toContain('acknowledgedAt = if_not_exists(acknowledgedAt, :now)');
    expect(send.mock.calls[0][0].params.ConditionExpression).toBeUndefined();
    await expect(setup(guardianScope, { stored: notice() }).service.acknowledge(SCHOOL, NOTICE, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'NOTICE_NO_ACK' } });
  });

  it('shows receipts to managers only', async () => {
    const receipts = [
      { entityType: 'NOTICE_READ', userId: 'p2', readAt: '2026-12-16T09:00:00.000Z', acknowledgedAt: '2026-12-16T09:01:00.000Z' },
      { entityType: 'NOTICE_READ', userId: 'p1', readAt: '2026-12-16T08:00:00.000Z' },
    ];
    const { service, dynamoDb } = setup(principalScope, { stored: notice(), receipts });
    const out = await service.receipts(SCHOOL, NOTICE, ctx('Principal'));
    expect(out).toMatchObject({ readCount: 2, acknowledgedCount: 1, items: [{ userId: 'p1' }, { userId: 'p2' }] });
    expect(dynamoDb.query.mock.calls[0][2]).toBe(`NOTICE_READ#${SCHOOL}#${NOTICE}#`);
    await expect(setup(teacherScope, { stored: notice() }).service.receipts(SCHOOL, NOTICE, ctx('Teacher'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('#2395: a review account never sees who a tag- or group-aimed notice reached: no receipts, ids or audience count', async () => {
    const TAG = '88888888-8888-4888-8888-888888888888';
    const receipts = [{ entityType: 'NOTICE_READ', userId: 'p1', readAt: '2026-12-16T08:00:00.000Z' }];
    const aimed = notice({ audience: 'families', tagIds: [TAG], audienceGen: 'g', audienceStudentCount: 3 });
    const review = setup(principalScope, { stored: aimed, receipts, listed: [aimed] });
    review.service.isReviewLocked = jest.fn().mockResolvedValue(true);
    await expect(review.service.receipts(SCHOOL, NOTICE, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'READ_ONLY_HIDDEN' } });
    const one = await review.service.get(SCHOOL, NOTICE, ctx('Principal'));
    for (const k of ['tagIds', 'groupIds', 'audienceStudentCount']) expect(one).not.toHaveProperty(k);
    const listed = await review.service.list({ schoolId: SCHOOL, view: 'manage' } as never, ctx('Principal'));
    for (const k of ['tagIds', 'audienceStudentCount']) expect(listed.items[0]).not.toHaveProperty(k);

    const plain = setup(principalScope, { stored: notice(), receipts });
    plain.service.isReviewLocked = jest.fn().mockResolvedValue(true);
    expect(await plain.service.receipts(SCHOOL, NOTICE, ctx('Principal'))).toMatchObject({ readCount: 1 });
    const leader = setup(principalScope, { stored: aimed, receipts, listed: [aimed] });
    leader.service.isReviewLocked = jest.fn().mockResolvedValue(false);
    expect(await leader.service.get(SCHOOL, NOTICE, ctx('Principal'))).toMatchObject({ tagIds: [TAG], audienceStudentCount: 3 });
  });

  it('publishes a draft now, moving its sort key, under a version check', async () => {
    const { service, audit, announcer } = setup(principalScope, { stored: notice({ status: 'draft', publishAt: undefined, gsi1sk: `NOTICE#2026-12-16T00:00:00.000Z#${NOTICE}` }) });
    const out = await service.update(SCHOOL, NOTICE, { action: 'publish', version: 1 }, ctx('Principal'));
    expect(out).toMatchObject({ status: 'published', publishAt: NOW, version: 2 });
    expect(announcer.announce).toHaveBeenCalledTimes(1);
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put.Item.gsi1sk).toBe(`NOTICE#${NOW}#${NOTICE}`);
    expect(items[0].Put.ConditionExpression).toBe('attribute_exists(entityKey) AND #version = :v');
    expect(items[0].Put.ExpressionAttributeValues).toEqual({ ':v': 1 });
    expect(events[0].action).toBe('NOTICE_PUBLISHED');
  });

  it('refuses a stale version, withdrawing a draft, and grade filters on a staff notice', async () => {
    const stale = setup(principalScope, { stored: notice() });
    stale.audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    await expect(stale.service.update(SCHOOL, NOTICE, { title: 'New', version: 1 }, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'NOTICE_CHANGED' } });
    await expect(setup(principalScope, { stored: notice({ status: 'draft' }) }).service.update(SCHOOL, NOTICE, { action: 'withdraw', version: 1 }, ctx('Principal')))
      .rejects.toBeInstanceOf(ConflictException);
    await expect(setup(principalScope, { stored: notice({ audience: 'families', gradeLevels: ['5'] }) }).service.update(SCHOOL, NOTICE, { audience: 'staff', version: 1 }, ctx('Principal')))
      .rejects.toMatchObject({ response: { code: 'NOTICE_STAFF_NOT_NARROWED' } });
  });

  describe('tag and group audiences', () => {
    const TAG = '88888888-8888-4888-8888-888888888888';
    const GROUP = '99999999-9999-4999-8999-999999999999';

    it('stores the students the manager\'s tags and groups reach in audience rows, not on the notice, and shows managers only the count', async () => {
      const { service, audit, peopleTags, peopleGroups, dynamoDb } = setup(principalScope, { tagStudents: [CHILD, 's-2'], groupStudents: ['s-2', 's-3'] });
      const out = await service.create(SCHOOL, { ...post, tagIds: [TAG], groupIds: [GROUP] }, ctx('Principal'));
      expect(peopleTags.tagStudentIds).toHaveBeenCalledWith(SCHOOL, [TAG], expect.objectContaining({ role: 'Principal' }));
      expect(peopleGroups.resolveGroupStudentIds).toHaveBeenCalledWith(SCHOOL, GROUP, expect.objectContaining({ role: 'Principal' }));
      const [, , items] = audit.commit.mock.calls[0];
      const gen = items[0].Put.Item.audienceGen;
      expect(items[0].Put.Item).toMatchObject({ audienceStudentCount: 3 });
      expect(items[0].Put.Item).not.toHaveProperty('audienceStudentIds');
      const written = dynamoDb.batchWriteItems.mock.calls[0][1].map((w: { PutRequest: { Item: { entityKey: string } } }) => w.PutRequest.Item.entityKey);
      expect(written).toEqual([CHILD, 's-2', 's-3'].map((id) => `NOTICE_AUDIENCE#${SCHOOL}#${out.noticeId}#${gen}#${id}`));
      expect(dynamoDb.batchWriteItems.mock.invocationCallOrder[0]).toBeLessThan(audit.commit.mock.invocationCallOrder[0]);
      expect(out).toMatchObject({ tagIds: [TAG], groupIds: [GROUP], audienceStudentCount: 3 });
      expect(out).not.toHaveProperty('audienceStudentIds');
    });

    it('lets a tag or group the manager cannot see fail the post', async () => {
      const { service, peopleGroups, audit } = setup(principalScope);
      peopleGroups.resolveGroupStudentIds.mockRejectedValue(new NotFoundException({ code: 'PEOPLE_GROUP_NOT_FOUND' }));
      await expect(service.create(SCHOOL, { ...post, groupIds: [GROUP] }, ctx('Staff'))).rejects.toBeInstanceOf(NotFoundException);
      expect(audit.commit).not.toHaveBeenCalled();
    });

    it('refuses an audience over 3000 students', async () => {
      const many = Array.from({ length: 3001 }, (_, i) => `s-${i}`);
      const { service } = setup(principalScope, { tagStudents: many });
      await expect(service.create(SCHOOL, { ...post, tagIds: [TAG] }, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'NOTICE_AUDIENCE_TOO_LARGE' } });
    });

    it('shows a guardian the notice only when a child has an audience row of the current generation, without the tag ids', async () => {
      const inIt = notice({ audience: 'families', tagIds: [TAG], audienceGen: 'g2', audienceStudentCount: 1 });
      const out = await setup(guardianScope, { stored: inIt, audience: [{ noticeId: NOTICE, gen: 'g2', studentId: CHILD }] }).service.get(SCHOOL, NOTICE, ctx('Parent'));
      expect(out).not.toHaveProperty('tagIds');
      expect(out).not.toHaveProperty('audienceStudentCount');
      // A row left from an earlier generation does not count.
      await expect(setup(guardianScope, { stored: inIt, audience: [{ noticeId: NOTICE, gen: 'g1', studentId: CHILD }] }).service.get(SCHOOL, NOTICE, ctx('Parent'))).rejects.toBeInstanceOf(NotFoundException);
      const listed = [notice({ noticeId: 'n-in', audience: 'families', tagIds: [TAG], audienceGen: 'g' }), notice({ noticeId: 'n-out', audience: 'families', tagIds: [TAG], audienceGen: 'g' })];
      const audience = [{ noticeId: 'n-in', gen: 'g', studentId: CHILD }, { noticeId: 'n-out', gen: 'g', studentId: 's-9' }];
      expect((await setup(guardianScope, { listed, audience }).service.list({ schoolId: SCHOOL, view: 'mine' }, ctx('Parent'))).items.map((n) => n.noticeId)).toEqual(['n-in']);
    });

    it('does not read audience rows for staff lists', async () => {
      const listed = [notice({ noticeId: 'n-in', audience: 'families', tagIds: [TAG], audienceGen: 'g' })];
      const { service, dynamoDb } = setup(principalScope, { listed });
      await service.list({ schoolId: SCHOOL, view: 'manage' }, ctx('Principal'));
      expect(dynamoDb.batchGetItems).not.toHaveBeenCalled();
    });

    it('takes the members again on publish, and drops them when the filters are cleared', async () => {
      const draft = notice({ status: 'draft', publishAt: undefined, audience: 'families', groupIds: [GROUP], audienceGen: 'old', audienceStudentCount: 1 });
      const a = setup(principalScope, { stored: draft, groupStudents: [CHILD] });
      a.dynamoDb.query.mockResolvedValue({ items: [
        { entityType: 'NOTICE_AUDIENCE', entityKey: `NOTICE_AUDIENCE#${SCHOOL}#${NOTICE}#old#s-9`, gen: 'old' },
      ] });
      expect(await a.service.update(SCHOOL, NOTICE, { action: 'publish', version: 1 }, ctx('Principal'))).toMatchObject({ audienceStudentCount: 1 });
      const gen = a.audit.commit.mock.calls[0][2][0].Put.Item.audienceGen;
      expect(gen).not.toBe('old');
      expect(a.dynamoDb.batchWriteItems.mock.calls[0][1][0].PutRequest.Item.entityKey).toBe(`NOTICE_AUDIENCE#${SCHOOL}#${NOTICE}#${gen}#${CHILD}`);
      // The earlier generation's rows are deleted after the save.
      expect(a.dynamoDb.batchWriteItems.mock.calls[1][1]).toEqual([{ DeleteRequest: { Key: { tenantId: TENANT, entityKey: `NOTICE_AUDIENCE#${SCHOOL}#${NOTICE}#old#s-9` } } }]);
      const b = setup(principalScope, { stored: notice({ audience: 'families', groupIds: [GROUP], audienceGen: 'g', audienceStudentCount: 1 }) });
      await b.service.update(SCHOOL, NOTICE, { groupIds: null, version: 1 }, ctx('Principal'));
      const item = b.audit.commit.mock.calls[0][2][0].Put.Item;
      expect(item).not.toHaveProperty('groupIds');
      expect(item).not.toHaveProperty('audienceGen');
      expect(item).not.toHaveProperty('audienceStudentCount');
    });
  });

  describe('a teacher sends to the families of their own classrooms (#2423)', () => {
    const own = { ...post, sectionIds: [SECTION_A] };
    const teacherOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadNotices: 'on', acadTeacherNotices: 'on' } }); };
    const mine = (over: Partial<NoticeEntity> = {}) => notice({ audience: 'families', sectionIds: [SECTION_A], createdBy: 'teacher-1', ...over });

    it('stays refused while acadTeacherNotices is off', async () => {
      await expect(setup(teacherScope).service.create(SCHOOL, own, ctx('Teacher', 'teacher-1'))).rejects.toMatchObject({ response: { code: 'NOTICE_MANAGERS_ONLY' } });
      await expect(setup(teacherScope, { stored: mine() }).service.update(SCHOOL, NOTICE, { action: 'withdraw', version: 1 }, ctx('Teacher', 'teacher-1')))
        .rejects.toMatchObject({ response: { code: 'NOTICE_MANAGERS_ONLY' } });
    });

    it('publishes a families notice to their own classroom and announces it', async () => {
      teacherOn();
      const { service, audit, announcer } = setup(teacherScope);
      const out = await service.create(SCHOOL, own, ctx('Teacher', 'teacher-1'));
      expect(out).toMatchObject({ status: 'published', audience: 'families', sectionIds: [SECTION_A], createdBy: 'teacher-1' });
      expect(audit.commit).toHaveBeenCalledTimes(1);
      expect(announcer.announce.mock.calls[0][0]).toMatchObject({ audience: 'families', sectionIds: [SECTION_A] });
      expect(announcer.announce.mock.calls[0][0].gradeLevels).toBeUndefined();
    });

    it.each([
      ['the whole school', { ...post, audience: 'school' as const, sectionIds: [SECTION_A] }],
      ['staff', { ...post, audience: 'staff' as const }],
      ['all families', post],
      ['a classroom they do not teach', { ...post, sectionIds: [SECTION_A, SECTION_B] }],
      ['a grade', { ...post, sectionIds: [SECTION_A], gradeLevels: ['5'] }],
      ['a tag', { ...post, sectionIds: [SECTION_A], tagIds: ['t-1'] }],
      ['a group', { ...post, sectionIds: [SECTION_A], groupIds: ['g-1'] }],
    ])('refuses %s', async (_label, body) => {
      teacherOn();
      const { service, audit, peopleTags } = setup(teacherScope);
      await expect(service.create(SCHOOL, body as never, ctx('Teacher', 'teacher-1'))).rejects.toMatchObject({ response: { code: 'NOTICE_TEACHER_OWN_CLASSES_ONLY' } });
      expect(audit.commit).not.toHaveBeenCalled();
      expect(peopleTags.tagStudentIds).not.toHaveBeenCalled();
    });

    it('refuses a teacher with no classroom, and other staff', async () => {
      teacherOn();
      const empty: DataScope = { ...teacherScope, sectionIds: [], studentIds: [] };
      await expect(setup(empty).service.create(SCHOOL, own, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'NOTICE_TEACHER_OWN_CLASSES_ONLY' } });
      const accountant: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Accountant' };
      await expect(setup(accountant).service.create(SCHOOL, own, ctx('Accountant'))).rejects.toMatchObject({ response: { code: 'NOTICE_MANAGERS_ONLY' } });
    });

    it('edits and withdraws only their own notice', async () => {
      teacherOn();
      const out = await setup(teacherScope, { stored: mine() }).service.update(SCHOOL, NOTICE, { action: 'withdraw', version: 1 }, ctx('Teacher', 'teacher-1'));
      expect(out.status).toBe('withdrawn');
      await expect(setup(teacherScope, { stored: mine({ createdBy: 'teacher-2' }) }).service.update(SCHOOL, NOTICE, { title: 'Mine now', version: 1 }, ctx('Teacher', 'teacher-1')))
        .rejects.toMatchObject({ response: { code: 'NOTICE_TEACHER_OWN_ONLY' } });
      await expect(setup(teacherScope, { stored: mine({ createdBy: 'teacher-2', status: 'draft', publishAt: undefined }) }).service.update(SCHOOL, NOTICE, { title: 'x', version: 1 }, ctx('Teacher', 'teacher-1')))
        .rejects.toBeInstanceOf(NotFoundException);
    });

    it('cannot widen their own notice, but may withdraw it after leaving the classroom', async () => {
      teacherOn();
      await expect(setup(teacherScope, { stored: mine() }).service.update(SCHOOL, NOTICE, { gradeLevels: ['5'], version: 1 }, ctx('Teacher', 'teacher-1')))
        .rejects.toMatchObject({ response: { code: 'NOTICE_TEACHER_OWN_CLASSES_ONLY' } });
      await expect(setup(teacherScope, { stored: mine() }).service.update(SCHOOL, NOTICE, { audience: 'school', version: 1 }, ctx('Teacher', 'teacher-1')))
        .rejects.toMatchObject({ response: { code: 'NOTICE_TEACHER_OWN_CLASSES_ONLY' } });
      const moved = mine({ sectionIds: [SECTION_B] });
      expect((await setup(teacherScope, { stored: moved }).service.update(SCHOOL, NOTICE, { action: 'withdraw', version: 1 }, ctx('Teacher', 'teacher-1'))).status).toBe('withdrawn');
      await expect(setup(teacherScope, { stored: { ...moved, status: 'draft', publishAt: undefined } }).service.update(SCHOOL, NOTICE, { action: 'publish', version: 1 }, ctx('Teacher', 'teacher-1')))
        .rejects.toMatchObject({ response: { code: 'NOTICE_TEACHER_OWN_CLASSES_ONLY' } });
    });

    it('shows a teacher only their own notices in the manage view, and their own draft by id', async () => {
      teacherOn();
      const listed = [mine({ noticeId: 'n-mine', status: 'draft' }), notice({ noticeId: 'n-other', status: 'draft' })];
      const out = await setup(teacherScope, { listed }).service.list({ schoolId: SCHOOL, view: 'manage' }, ctx('Teacher', 'teacher-1'));
      expect(out.items.map((n) => n.noticeId)).toEqual(['n-mine']);
      const draft = mine({ status: 'draft', publishAt: undefined });
      expect((await setup(teacherScope, { stored: draft }).service.get(SCHOOL, NOTICE, ctx('Teacher', 'teacher-1'))).status).toBe('draft');
      await expect(setup(teacherScope, { stored: draft }).service.get(SCHOOL, NOTICE, ctx('Teacher', 'teacher-2'))).rejects.toBeInstanceOf(NotFoundException);
    });

    it('shows receipts for their own class notice only', async () => {
      teacherOn();
      const receipts = [{ entityType: 'NOTICE_READ', userId: 'p1', readAt: '2026-12-16T08:00:00.000Z' }];
      expect((await setup(teacherScope, { stored: mine(), receipts }).service.receipts(SCHOOL, NOTICE, ctx('Teacher', 'teacher-1'))).readCount).toBe(1);
      expect((await setup(teacherScope, { stored: mine({ createdBy: 'principal-1' }), receipts }).service.receipts(SCHOOL, NOTICE, ctx('Teacher', 'teacher-1'))).readCount).toBe(1);
      await expect(setup(teacherScope, { stored: notice({ audience: 'families', sectionIds: [SECTION_A], gradeLevels: ['5'] }) }).service.receipts(SCHOOL, NOTICE, ctx('Teacher', 'teacher-1')))
        .rejects.toMatchObject({ response: { code: 'NOTICE_MANAGERS_ONLY' } });
      await expect(setup(teacherScope, { stored: notice() }).service.receipts(SCHOOL, NOTICE, ctx('Teacher', 'teacher-1'))).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
