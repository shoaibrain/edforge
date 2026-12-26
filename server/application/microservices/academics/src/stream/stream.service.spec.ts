import { ClassroomStreamService } from './stream.service';
import type { DataScope } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';
import { sectionEnrollmentKey } from '../common/entities/section-enrollment.entity';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const CHILD = '33333333-3333-4333-8333-333333333333';
const SECTION = '66666666-6666-4666-8666-666666666666';
const OTHER = '77777777-7777-4777-8777-777777777777';
const NOW = '2026-12-17T06:00:00.000Z';

const ctx = (role: string, userId = 'user-1'): RequestContext => ({ tenantId: TENANT, userId, role, jwtToken: 't', email: 'x@example.com' } as RequestContext);
const teacher: DataScope = { type: 'section', schoolId: SCHOOL, sectionIds: [SECTION], role: 'Teacher' };
const principal: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Principal' };
const counselor: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Counselor' };
const guardian: DataScope = { type: 'student', schoolId: SCHOOL, studentIds: [CHILD], role: 'Parent' };

type Row = Record<string, any>;
const base = { tenantId: TENANT, schoolId: SCHOOL, version: 1, createdBy: 'teacher-1' };

function classwork(itemId: string, at: string, over: Row = {}): Row {
  return {
    ...base, entityKey: `CLASSWORK#${SCHOOL}#${SECTION}#${itemId}`, entityType: 'CLASSWORK', sectionId: SECTION,
    itemId, type: 'assignment', title: itemId, status: 'published', publishedAt: at, createdAt: '2026-12-01T00:00:00.000Z', ...over,
  };
}
function notice(noticeId: string, at: string, over: Row = {}): Row {
  return {
    ...base, entityKey: `NOTICE#${SCHOOL}#${noticeId}`, entityType: 'NOTICE', noticeId, title: noticeId, body: 'Body', audience: 'families',
    sectionIds: [SECTION], status: 'published', publishAt: at, requiresAck: false, isActive: true, createdAt: at, ...over,
  };
}
function diary(date: string, at: string, over: Row = {}): Row {
  return {
    ...base, entityKey: `DIARY#${SCHOOL}#${SECTION}#${date}`, entityType: 'DIARY_ENTRY', sectionId: SECTION, date, note: 'Read chapter 4', isActive: true, createdAt: at, ...over,
  };
}

/** An in-memory academics table; prefix reads return two rows a page. */
function setup(scope: DataScope, rows: Row[] = [], opts: { enrolled?: boolean; grade?: string; archived?: boolean; section?: Record<string, unknown> } = {}) {
  const table = new Map<string, Row>(rows.map((r) => [r.entityKey, r]));
  table.set(`SECTION#${SCHOOL}#${SECTION}`, { entityKey: `SECTION#${SCHOOL}#${SECTION}`, sectionId: SECTION, entityType: 'SECTION', gradeLevel: '5', isActive: true, ...opts.section } as Row);
  const enrolment = sectionEnrollmentKey(SCHOOL, SECTION, CHILD);
  if (opts.enrolled !== false) table.set(enrolment, { entityKey: enrolment, isActive: true });
  table.set(`STUDENT#${CHILD}`, { entityKey: `STUDENT#${CHILD}`, studentId: CHILD, status: 'active', currentGradeLevel: opts.grade ?? '5' });
  const dynamoDb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'academics',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => table.get(key) ?? null),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string, _f?: unknown, _v?: unknown, _n?: unknown, _l?: number, start?: { at: number }) => {
      const matches = [...table.values()].filter((r) => r.entityKey.startsWith(prefix)).sort((a, b) => (a.entityKey < b.entityKey ? -1 : 1));
      const from = start?.at ?? 0;
      return { items: matches.slice(from, from + 2), lastEvaluatedKey: from + 2 < matches.length ? Buffer.from(JSON.stringify({ at: from + 2 })).toString('base64') : undefined };
    }),
    putItem: jest.fn(async (_c: unknown, item: Row) => { table.set(item.entityKey, item); }),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string, _e: string, values: Row) => {
      table.set(key, { ...table.get(key)!, isActive: values[':off'] });
    }),
  };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    isSectionInScope: (s: DataScope, id: string) => s.type === 'school' || (s.sectionIds ?? []).includes(id),
  };
  const identity = {
    displayNameOf: jest.fn().mockResolvedValue('A Person'),
    checkPermission: jest.fn().mockResolvedValue({ allowed: false, ...(opts.archived && { reason: 'SCHOOL_ARCHIVED' }) }),
  };
  const audit = {
    commit: jest.fn(async (_c: unknown, _ctx: unknown, items: Row[]) => {
      const u = items[0].Update;
      table.set(u.Key.entityKey, { ...table.get(u.Key.entityKey)!, hidden: u.ExpressionAttributeValues[':hidden'] });
    }),
  };
  const service = new ClassroomStreamService(dynamoDb as never, dataScope as never, identity as never, audit as never);
  return { service, table, audit, identity, dynamoDb, dataScope };
}

const q = (over: Row = {}) => ({ schoolId: SCHOOL, limit: 20, ...over }) as never;

describe('ClassroomStreamService (#2379)', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadClassroomStream: 'on', acadNotices: 'on', acadDiary: 'on' } });
    jest.useFakeTimers({ now: new Date(NOW), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.useRealTimers();
  });

  const posts = () => [
    classwork('hw-1', '2026-12-10T00:00:00.000Z'),
    classwork('hw-2', '2026-12-14T00:00:00.000Z'),
    notice('n-1', '2026-12-12T00:00:00.000Z'),
    notice('n-grade', '2026-12-11T00:00:00.000Z', { sectionIds: undefined, gradeLevels: ['5'] }),
    diary('2026-12-13', '2026-12-13T00:00:00.000Z'),
    // Same instant across kinds, for the page boundary.
    classwork('hw-tie', '2026-12-09T00:00:00.000Z'),
    notice('n-tie', '2026-12-09T00:00:00.000Z'),
    diary('2026-12-09', '2026-12-09T00:00:00.000Z'),
  ];
  const ORDER = ['hw-2', '2026-12-13', 'n-1', 'n-grade', 'hw-1', 'n-tie', '2026-12-09', 'hw-tie'];

  it('is 404 while the flag is off', async () => {
    delete process.env.CORE_FLAGS_JSON;
    await expect(setup(teacher).service.feed(SECTION, q(), ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'STREAM_DISABLED' } });
  });

  it('merges classwork, notices and diary notes newest first', async () => {
    const out = await setup(teacher, posts()).service.feed(SECTION, q(), ctx('Teacher'));
    expect(out.items.map((i) => i.postId)).toEqual(ORDER);
    expect(out.nextCursor).toBeUndefined();
  });

  it('pages through every post once at any page size, ties included', async () => {
    const { service } = setup(teacher, posts());
    for (const limit of [1, 2, 3, 7, 8]) {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await service.feed(SECTION, q({ limit, cursor }), ctx('Teacher'));
        seen.push(...page.items.map((i) => i.postId));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual(ORDER);
    }
  });

  it('does not shift the next page when a newer post appears', async () => {
    const { service, table } = setup(teacher, posts());
    const first = await service.feed(SECTION, q({ limit: 3 }), ctx('Teacher'));
    const late = classwork('hw-new', NOW);
    table.set(late.entityKey, late);
    const second = await service.feed(SECTION, q({ limit: 3, cursor: first.nextCursor }), ctx('Teacher'));
    expect(second.items.map((i) => i.postId)).toEqual(ORDER.slice(3, 6));
  });

  it('refuses a cursor it did not make', async () => {
    await expect(setup(teacher).service.feed(SECTION, q({ cursor: 'nonsense' }), ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'INVALID_CURSOR' } });
  });

  it('shows nothing that is not live: drafts, scheduled, future, expired, withdrawn, removed, staff-only or aimed elsewhere', async () => {
    const hidden = [
      classwork('draft', NOW, { status: 'draft' }),
      classwork('scheduled', NOW, { status: 'scheduled', scheduledAt: '2026-12-17T05:00:00.000Z' }),
      notice('future', '2026-12-18T00:00:00.000Z'),
      notice('expired', '2026-12-10T00:00:00.000Z', { expiresAt: '2026-12-11T00:00:00.000Z' }),
      notice('withdrawn', NOW, { status: 'withdrawn' }),
      notice('staff', NOW, { audience: 'staff', sectionIds: undefined }),
      notice('whole-school', NOW, { sectionIds: undefined }),
      notice('other-section', NOW, { sectionIds: [OTHER] }),
      notice('other-grade', NOW, { sectionIds: undefined, gradeLevels: ['9'] }),
      diary('2026-12-01', NOW, { isActive: false }),
    ];
    for (const [scope, role] of [[teacher, 'Teacher'], [principal, 'Principal'], [guardian, 'Parent']] as const) {
      const out = await setup(scope, hidden).service.feed(SECTION, q(), ctx(role));
      expect(out.items).toEqual([]);
    }
    for (const row of hidden.filter((r) => r.entityType === 'CLASSWORK')) {
      await expect(setup(guardian, hidden).service.comments(SECTION, 'classwork', row.itemId, q(), ctx('Parent')))
        .rejects.toMatchObject({ response: { code: 'STREAM_POST_NOT_FOUND' } });
    }
  });

  it('leaves out the notices and diary of a school that has those switches off', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadClassroomStream: 'on' } });
    const { service } = setup(teacher, posts());
    const out = await service.feed(SECTION, q(), ctx('Teacher'));
    expect(out.items.map((i) => i.postId)).toEqual(['hw-2', 'hw-1', 'hw-tie']);
    await expect(service.comments(SECTION, 'notice', 'n-1', q(), ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'STREAM_POST_NOT_FOUND' } });
  });

  it('names the classroom\'s course on each post, and a notice\'s audience', async () => {
    const { service } = setup(teacher, posts(), { section: { courseName: 'Mathematics' } });
    const { items } = await service.feed(SECTION, q(), ctx('Teacher'));
    expect(items.map((p) => p.courseName)).toEqual(items.map(() => 'Mathematics'));
    expect(items.find((p) => p.kind === 'notice')!.notice).toEqual({ requiresAck: false, audience: 'families' });
  });

  describe('who posted', () => {
    it('names the author of older posts, one read per person, for a family too', async () => {
      const rows = [...posts().slice(0, 3), classwork('hw-admin', '2026-12-15T00:00:00.000Z', { createdBy: 'admin-1' })];
      const { service, identity } = setup(guardian, rows);
      identity.displayNameOf.mockImplementation(async (id: string) => (id === 'admin-1' ? 'The Admin' : 'The Teacher'));
      const out = await service.feed(SECTION, q(), ctx('Parent'));
      expect(out.items.map((p) => [p.postId, p.authorName])).toEqual([['hw-admin', 'The Admin'], ['hw-2', 'The Teacher'], ['n-1', 'The Teacher'], ['hw-1', 'The Teacher']]);
      expect(out.items[0]).not.toHaveProperty('authorRole');
      expect(identity.displayNameOf.mock.calls.map((c) => c[0]).sort()).toEqual(['admin-1', 'teacher-1']);
    });

    it('gives the name and role kept on each kind of post without reading anyone', async () => {
      const kept = { authorName: 'Kept Name', authorRole: 'TenantAdmin' };
      const { service, identity } = setup(teacher, [
        classwork('hw', '2026-12-10T00:00:00.000Z', kept), notice('n', '2026-12-11T00:00:00.000Z', kept), diary('2026-12-13', '2026-12-13T00:00:00.000Z', kept),
      ]);
      const out = await service.feed(SECTION, q(), ctx('Teacher'));
      expect(out.items).toHaveLength(3);
      for (const post of out.items) expect(post).toMatchObject(kept);
      expect(identity.displayNameOf).not.toHaveBeenCalled();
    });

    it('leaves the name out when it cannot be read', async () => {
      const { service, identity } = setup(teacher, posts().slice(0, 1));
      identity.displayNameOf.mockResolvedValue(undefined);
      expect((await service.feed(SECTION, q(), ctx('Teacher'))).items[0]).not.toHaveProperty('authorName');
    });
  });

  describe('family scoping', () => {
    it('reads only a classroom a linked child is enrolled in', async () => {
      const { service } = setup(guardian, posts(), { enrolled: false });
      await expect(service.feed(SECTION, q(), ctx('Parent'))).rejects.toMatchObject({ response: { code: 'SECTION_OUT_OF_SCOPE' } });
      await expect(service.addComment(SECTION, 'classwork', 'hw-1', SCHOOL, { text: 'x' }, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'SECTION_OUT_OF_SCOPE' } });
      await expect(setup(teacher).service.feed(OTHER, q(), ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'SECTION_OUT_OF_SCOPE' } });
    });

    it('does not show a grade notice to the family of a child of another grade', async () => {
      const { service } = setup(guardian, posts(), { grade: '6' });
      const out = await service.feed(SECTION, q(), ctx('Parent'));
      expect(out.items.map((i) => i.postId)).not.toContain('n-grade');
      expect(out.items.map((i) => i.postId)).toContain('n-1');
      await expect(service.comments(SECTION, 'notice', 'n-grade', q(), ctx('Parent'))).rejects.toMatchObject({ response: { code: 'STREAM_POST_NOT_FOUND' } });
    });

    it('cannot reach a post through an id that names another row', async () => {
      const { service } = setup(guardian, posts());
      await expect(service.comments(SECTION, 'classwork', `x#hw-1`, q(), ctx('Parent'))).rejects.toMatchObject({ response: { code: 'STREAM_POST_NOT_FOUND' } });
      await expect(service.comments(SECTION, 'exam', 'hw-1', q(), ctx('Parent'))).rejects.toMatchObject({ response: { code: 'STREAM_POST_NOT_FOUND' } });
    });
  });

  describe('comments', () => {
    const say = (s: ReturnType<typeof setup>, role: string, userId: string, text: string, kind = 'classwork', postId = 'hw-1') =>
      s.service.addComment(SECTION, kind, postId, SCHOOL, { text }, ctx(role, userId));

    it('takes homework comments from families, students, the teacher and leaders; not other school staff', async () => {
      for (const [scope, role] of [[guardian, 'Parent'], [{ ...guardian, role: 'Student' }, 'Student'], [teacher, 'Teacher'], [principal, 'Principal']] as const) {
        await expect(say(setup(scope, posts()), role, 'u', 'hi')).resolves.toMatchObject({ text: 'hi', authorRole: role, authorName: 'A Person', mine: true });
        await expect(say(setup(scope, posts()), role, 'u', 'hi', 'diary', '2026-12-13')).resolves.toBeDefined();
      }
      const s = setup(counselor, posts());
      await expect(say(s, 'Counselor', 'u', 'hi')).rejects.toMatchObject({ response: { code: 'STREAM_COMMENT_NOT_ALLOWED' } });
      expect((await s.service.feed(SECTION, q(), ctx('Counselor'))).items[0]).toMatchObject({ commentsOpen: true, canComment: false });
    });

    it('takes notice comments only when the notice allows them', async () => {
      const closed = setup(teacher, posts());
      await expect(say(closed, 'Teacher', 'u', 'hi', 'notice', 'n-1')).rejects.toMatchObject({ response: { code: 'STREAM_COMMENTS_CLOSED' } });
      const open = setup(guardian, [notice('n-open', NOW, { allowComments: true })]);
      await expect(say(open, 'Parent', 'u', 'hi', 'notice', 'n-open')).resolves.toBeDefined();
    });

    it('lists oldest first in pages and counts them on the post', async () => {
      const s = setup(teacher, posts());
      for (const text of ['one', 'two', 'three']) {
        await say(s, 'Teacher', 'teacher-1', text);
        jest.advanceTimersByTime(1000);
      }
      const first = await s.service.comments(SECTION, 'classwork', 'hw-1', q({ limit: 2 }), ctx('Teacher'));
      const second = await s.service.comments(SECTION, 'classwork', 'hw-1', q({ limit: 2, cursor: first.nextCursor }), ctx('Teacher'));
      expect([...first.items, ...second.items].map((c) => c.text)).toEqual(['one', 'two', 'three']);
      expect(second.nextCursor).toBeUndefined();
      const feed = await s.service.feed(SECTION, q(), ctx('Teacher'));
      expect(feed.items.find((i) => i.postId === 'hw-1')!.commentCount).toBe(3);
    });

    it('lets the author alone delete a comment, as a soft delete', async () => {
      const s = setup(guardian, posts());
      const c = await say(s, 'Parent', 'parent-1', 'hi');
      await expect(s.service.deleteComment(SECTION, 'classwork', 'hw-1', c.commentId, SCHOOL, ctx('Parent', 'parent-2')))
        .rejects.toMatchObject({ response: { code: 'STREAM_COMMENT_NOT_YOURS' } });
      await s.service.deleteComment(SECTION, 'classwork', 'hw-1', c.commentId, SCHOOL, ctx('Parent', 'parent-1'));
      expect((await s.service.comments(SECTION, 'classwork', 'hw-1', q(), ctx('Parent'))).items).toEqual([]);
      expect([...s.table.values()].find((r) => r.commentId === c.commentId)).toMatchObject({ isActive: false, text: 'hi' });
    });

    it('lets only a leader hide a comment: gone for others, flagged for leaders, audited, reversible', async () => {
      const s = setup(principal, posts());
      const c = await say(s, 'Principal', 'principal-1', 'rude');
      for (const [scope, role] of [[teacher, 'Teacher'], [guardian, 'Parent'], [counselor, 'Counselor']] as const) {
        await expect(setup(scope, posts()).service.setHidden(SECTION, 'classwork', 'hw-1', c.commentId, SCHOOL, true, ctx(role)))
          .rejects.toMatchObject({ response: { code: 'STREAM_HIDE_NOT_ALLOWED' } });
      }
      await s.service.setHidden(SECTION, 'classwork', 'hw-1', c.commentId, SCHOOL, true, ctx('Principal'));
      expect(s.audit.commit.mock.calls[0]).toEqual([expect.anything(), expect.anything(), expect.anything(), [expect.objectContaining({ action: 'STREAM_COMMENT_HIDDEN' })]]);
      expect((await s.service.comments(SECTION, 'classwork', 'hw-1', q(), ctx('Principal'))).items[0]).toMatchObject({ hidden: true });
      const family = setup(guardian, [...posts(), ...[...s.table.values()].filter((r) => r.entityType === 'STREAM_COMMENT')]);
      expect((await family.service.comments(SECTION, 'classwork', 'hw-1', q(), ctx('Parent'))).items).toEqual([]);
      expect((await family.service.feed(SECTION, q(), ctx('Parent'))).items.find((i) => i.postId === 'hw-1')!.commentCount).toBe(0);
      await s.service.setHidden(SECTION, 'classwork', 'hw-1', c.commentId, SCHOOL, false, ctx('Principal'));
      expect((await s.service.comments(SECTION, 'classwork', 'hw-1', q(), ctx('Principal'))).items[0].hidden).toBeUndefined();
    });

    describe('between families', () => {
      const KID2 = '44444444-4444-4444-8444-444444444444';
      const self: DataScope = { type: 'student', schoolId: SCHOOL, studentIds: [CHILD], role: 'Student' };
      const otherGuardian: DataScope = { type: 'student', schoolId: SCHOOL, studentIds: [KID2], role: 'Parent' };
      const otherStudent: DataScope = { type: 'student', schoolId: SCHOOL, studentIds: [KID2], role: 'Student' };
      const enrolKid2 = { entityKey: sectionEnrollmentKey(SCHOOL, SECTION, KID2), isActive: true };
      const OUTSIDERS = ['parent-9', 'kid2-user', KID2, 'Name of parent-9', 'Name of kid2-user'];

      /** One thread on hw-1: staff, this family (two guardians and the child) and another family. */
      async function thread() {
        const s = setup(teacher, [...posts(), enrolKid2]);
        s.identity.displayNameOf.mockImplementation(async (userId: string) => `Name of ${userId}`);
        const by = async (scope: DataScope, role: string, userId: string, text: string) => {
          s.dataScope.resolveScope.mockResolvedValue(scope);
          const c = await say(s, role, userId, text);
          jest.advanceTimersByTime(1000);
          return c;
        };
        await by(teacher, 'Teacher', 'teacher-1', 'staff');
        await by(guardian, 'Parent', 'parent-1', 'guardian');
        const foreign = await by(otherGuardian, 'Parent', 'parent-9', 'other guardian');
        await by({ ...guardian }, 'Parent', 'parent-2', 'co-guardian');
        await by(otherStudent, 'Student', 'kid2-user', 'other student');
        await by(self, 'Student', 'child-user', 'child');
        const as = async (scope: DataScope, role: string, userId: string, over: Row = {}) => {
          s.dataScope.resolveScope.mockResolvedValue(scope);
          const list = await s.service.comments(SECTION, 'classwork', 'hw-1', q(over), ctx(role, userId));
          const count = (await s.service.feed(SECTION, q(), ctx(role, userId))).items.find((i) => i.postId === 'hw-1')!.commentCount;
          return { list, count, texts: list.items.map((c) => c.text) };
        };
        return { s, as, foreign };
      }
      const leaks = (value: unknown) => OUTSIDERS.filter((o) => JSON.stringify(value).includes(o));

      it('shows a guardian staff comments and their own family\'s, never another family\'s', async () => {
        const { as } = await thread();
        const out = await as(guardian, 'Parent', 'parent-1');
        expect(out.texts).toEqual(['staff', 'guardian', 'co-guardian', 'child']);
        expect(out.count).toBe(4);
        expect(leaks(out.list)).toEqual([]);
        expect(out.list.items.find((c) => c.text === 'child')).toMatchObject({ authorName: 'Name of child-user', mine: false });
      });

      it('shows a student staff comments, their own and their guardians\', never another family\'s', async () => {
        const { as } = await thread();
        const out = await as(self, 'Student', 'child-user');
        expect(out.texts).toEqual(['staff', 'guardian', 'co-guardian', 'child']);
        expect(out.count).toBe(4);
        expect(leaks(out.list)).toEqual([]);
      });

      it('keeps the other family to their own side of the thread, both ways', async () => {
        const { as } = await thread();
        for (const [scope, role, userId] of [[otherGuardian, 'Parent', 'parent-9'], [otherStudent, 'Student', 'kid2-user']] as const) {
          const out = await as(scope, role, userId);
          expect(out.texts).toEqual(['staff', 'other guardian', 'other student']);
          expect(out.count).toBe(3);
          expect(JSON.stringify(out.list)).not.toContain('Name of parent-1');
          expect(JSON.stringify(out.list)).not.toContain('Name of child-user');
        }
      });

      it('still shows staff the whole thread', async () => {
        const { as } = await thread();
        const out = await as(teacher, 'Teacher', 'teacher-1');
        expect(out.texts).toEqual(['staff', 'guardian', 'other guardian', 'co-guardian', 'other student', 'child']);
        expect(out.count).toBe(6);
      });

      it('pages a family\'s view with cursors that name only comments they see', async () => {
        const { as } = await thread();
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const out = await as(guardian, 'Parent', 'parent-1', { limit: 1, cursor });
          seen.push(...out.texts);
          cursor = out.list.nextCursor;
          if (cursor) {
            const k = JSON.parse(Buffer.from(cursor, 'base64').toString()).k;
            expect(out.list.items[0].commentId).toBe(k);
          }
        } while (cursor);
        expect(seen).toEqual(['staff', 'guardian', 'co-guardian', 'child']);
      });

      it('answers 404, not 403, for another family\'s comment id', async () => {
        const { s, foreign } = await thread();
        s.dataScope.resolveScope.mockResolvedValue(guardian);
        await expect(s.service.deleteComment(SECTION, 'classwork', 'hw-1', foreign.commentId, SCHOOL, ctx('Parent', 'parent-1')))
          .rejects.toMatchObject({ response: { code: 'STREAM_COMMENT_NOT_FOUND' } });
        expect([...s.table.values()].find((r) => r.commentId === foreign.commentId)).toMatchObject({ isActive: true });
      });

      it('keeps a family comment with no children recorded from every other family', async () => {
        const { s, as } = await thread();
        const commentId = '000000000-legacy';
        const key = `STREAM_COMMENT#${SCHOOL}#${SECTION}#classwork#hw-1#${commentId}`;
        s.table.set(key, { ...base, entityKey: key, entityType: 'STREAM_COMMENT', commentId, text: 'legacy', authorRole: 'Parent', createdBy: 'parent-x', isActive: true, createdAt: NOW });
        expect((await as(guardian, 'Parent', 'parent-1')).texts).not.toContain('legacy');
        expect((await as(teacher, 'Teacher', 'teacher-1')).texts).toContain('legacy');
      });
    });

    it('writes nothing at an archived school', async () => {
      const s = setup(teacher, posts(), { archived: true });
      await expect(say(s, 'Teacher', 'u', 'hi')).rejects.toMatchObject({ response: { code: 'SCHOOL_ARCHIVED' } });
      expect(s.dynamoDb.putItem).not.toHaveBeenCalled();
    });
  });
});
