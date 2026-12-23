import 'reflect-metadata';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { lessonCoverageQuerySchema, LESSONS_PER_SECTION_MAX, reorderLessonPlanSchema } from '@aibrains/shared-types';
import { LessonCoverageController, LessonLogController } from './lesson-log.controller';
import { LessonLogService, type LessonEntity, type LessonOrderEntity } from './lesson-log.service';
import { SECTION_STAFF_WRITE_KEY } from '../common/decorators/section-staff-write.decorator';
import type { DataScope } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const YEAR = '33333333-3333-4333-8333-333333333333';
const SECTION = '66666666-6666-4666-8666-666666666666';
const OTHER_SECTION = '77777777-7777-4777-8777-777777777777';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const ctx = (role: string): RequestContext => ({ tenantId: TENANT, userId: 'user-1', role, jwtToken: 't', email: 'x@example.com' } as RequestContext);
const teacher: DataScope = { type: 'section', schoolId: SCHOOL, sectionIds: [SECTION], studentIds: [], role: 'Teacher' };
const school = (role: string): DataScope => ({ type: 'school', schoolId: SCHOOL, role });
const family = (role: string): DataScope => ({ type: 'student', schoolId: SCHOOL, studentIds: ['s-1'], role });

function lesson(lessonId: string, over: Partial<LessonEntity> = {}): LessonEntity {
  const sectionId = over.sectionId ?? SECTION;
  return {
    tenantId: TENANT, entityKey: `LESSON#${SCHOOL}#${sectionId}#${lessonId}`, entityType: 'LESSON',
    schoolId: SCHOOL, sectionId, lessonId, title: `Topic ${lessonId.slice(0, 1)}`, isActive: true,
    createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'teacher-1', updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'teacher-1', version: 1,
    ...over,
  };
}

const section = (sectionId: string, over: Record<string, unknown> = {}) => ({
  entityKey: `SECTION#${SCHOOL}#${sectionId}`, entityType: 'SECTION', sectionId, schoolId: SCHOOL, academicYearId: YEAR,
  courseId: 'course-1', courseName: 'Mathematics', sectionNumber: '001', gradeLevel: '5', isActive: true, ...over,
});

const order = (lessonIds: string[], version = 1): LessonOrderEntity => ({
  tenantId: TENANT, entityKey: `LESSON_ORDER#${SCHOOL}#${SECTION}`, entityType: 'LESSON_ORDER', schoolId: SCHOOL, sectionId: SECTION,
  lessonIds, createdAt: '2026-12-02T00:00:00.000Z', createdBy: 'teacher-1', updatedAt: '2026-12-02T00:00:00.000Z', updatedBy: 'teacher-1', version,
});

function setup(scope: DataScope, opts: { lessons?: LessonEntity[]; sections?: Array<ReturnType<typeof section>>; saved?: LessonOrderEntity; schoolZone?: string | null } = {}) {
  const rows = [...(opts.lessons ?? []), ...(opts.sections ?? [section(SECTION), section(OTHER_SECTION, { sectionNumber: '002' })])];
  const send = jest.fn().mockImplementation(async (cmd: { params: { ExpressionAttributeValues: Record<string, string> } }) => ({
    Items: rows.filter((r) => r.entityKey.startsWith(cmd.params.ExpressionAttributeValues[':p'])),
  }));
  const dynamoDb = {
    getClient: jest.fn().mockResolvedValue({ send }),
    getTableName: jest.fn().mockReturnValue('academics'),
    getItem: jest.fn().mockImplementation(async (_c: unknown, _t: string, key: string) =>
      key === opts.saved?.entityKey ? opts.saved : rows.find((r) => r.entityKey === key)),
  };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    isSectionInScope: jest.fn().mockImplementation((s: DataScope, id: string) => s.type === 'school' || (s.sectionIds ?? []).includes(id)),
  };
  const identityClient = {
    getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
    getSchool: opts.schoolZone === null
      ? jest.fn().mockRejectedValue(new Error('identity down'))
      : jest.fn().mockResolvedValue({ timezone: opts.schoolZone ?? 'Asia/Kathmandu' }),
  };
  const audit = { commit: jest.fn().mockResolvedValue('committed') };
  const service = new LessonLogService(dynamoDb as never, dataScope as never, identityClient as never, audit as never);
  return { service, audit, send };
}

const flags = (over: Record<string, string> = {}) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadLessonLog: 'on', acadLessonPlan: 'on', ...over } });
};

beforeEach(() => {
  flags();
  // 20:00 UTC on the 17th is already the 18th in Kathmandu.
  jest.useFakeTimers({ now: new Date('2026-12-17T20:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  delete process.env.CORE_FLAGS_JSON;
  jest.useRealTimers();
});

describe('LessonLogService — the lesson plan (#2389)', () => {
  it.each([['acadLessonPlan', 'LESSON_PLAN_DISABLED'], ['acadLessonLog', 'LESSON_LOG_DISABLED']])('is 404 on all three while %s is off', async (flag, code) => {
    flags({ [flag]: 'off' });
    const { service } = setup(school('Principal'));
    for (const call of [
      service.plan(SCHOOL, SECTION, ctx('Principal')),
      service.reorder(SCHOOL, SECTION, { version: 0, lessonIds: [A] }, ctx('Principal')),
      service.coverage(SCHOOL, YEAR, ctx('Principal')),
    ]) await expect(call).rejects.toMatchObject({ response: { code } });
  });

  it('leaves the lesson log list working with the plan off', async () => {
    flags({ acadLessonPlan: 'off' });
    const out = await setup(teacher, { lessons: [lesson(A)] }).service.list(SCHOOL, SECTION, ctx('Teacher'));
    expect(out.coverage).toEqual({ total: 1, covered: 0, overdue: 0 });
  });

  const lessons = [
    lesson(A, { plannedOn: '2026-12-10', coveredOn: '2026-12-11', coveredBy: 'teacher-1' }),
    lesson(B, { plannedOn: '2026-12-16' }),
    lesson(C, { plannedOn: '2026-12-17' }),
  ];

  it('derives taught, next and slipped around today in the school time zone', async () => {
    const out = await setup(teacher, { lessons }).service.plan(SCHOOL, SECTION, ctx('Teacher'));
    expect(out).toMatchObject({ today: '2026-12-18', version: 0, nextLessonId: B, courseId: 'course-1', courseName: 'Mathematics' });
    expect(out.topics.map((t) => [t.lessonId, t.state, t.slipped])).toEqual([[A, 'taught', false], [B, 'next', true], [C, 'slipped', true]]);
    expect(out.summary).toEqual({ planned: 3, taught: 1, slipped: 2, lastTaughtOn: '2026-12-11' });
  });

  it.each([
    ['a school zone still on the 17th: planned today is not slipped', 'America/New_York', '2026-12-17', [B]],
    ['the workspace zone when the school cannot be read', null, '2026-12-17', [B]],
  ])('%s', async (_name, schoolZone, today, slipped) => {
    const out = await setup(teacher, { lessons, schoolZone }).service.plan(SCHOOL, SECTION, ctx('Teacher'));
    expect(out.today).toBe(today);
    expect(out.topics.filter((t) => t.slipped).map((t) => t.lessonId)).toEqual(slipped);
    expect(out.topics.find((t) => t.lessonId === C)?.state).toBe('planned');
  });

  it('follows the saved order, drops removed ids and puts newer lessons after it', async () => {
    const out = await setup(teacher, { lessons, saved: order([C, 'gone', A], 4) }).service.plan(SCHOOL, SECTION, ctx('Teacher'));
    expect(out.topics.map((t) => t.lessonId)).toEqual([C, A, B]);
    expect(out).toMatchObject({ version: 4, nextLessonId: C });
  });

  it('saves a new order in one audited row without writing the lessons', async () => {
    const { service, audit } = setup(teacher, { lessons });
    const out = await service.reorder(SCHOOL, SECTION, { version: 0, lessonIds: [C, B, A] }, ctx('Teacher'));
    expect(out.topics.map((t) => t.lessonId)).toEqual([C, B, A]);
    expect(out).toMatchObject({ version: 1, nextLessonId: C });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items).toHaveLength(1);
    expect(items[0].Put).toMatchObject({ ConditionExpression: 'attribute_not_exists(entityKey)', Item: { entityKey: `LESSON_ORDER#${SCHOOL}#${SECTION}`, lessonIds: [C, B, A] } });
    expect(events[0].action).toBe('LESSON_PLAN_REORDERED');
  });

  it('refuses a stale version, a partial, repeated or foreign list, and a lost race', async () => {
    const { service, audit } = setup(teacher, { lessons, saved: order([A, B, C], 2) });
    const reorder = (version: number, lessonIds: string[]) => service.reorder(SCHOOL, SECTION, { version, lessonIds }, ctx('Teacher'));
    await expect(reorder(1, [C, B, A])).rejects.toMatchObject({ response: { code: 'LESSON_PLAN_CHANGED', meta: { version: 2 } } });
    for (const ids of [[C, B], [C, B, B], [C, B, A, A], [C, B, SECTION]]) {
      await expect(reorder(2, ids)).rejects.toMatchObject({ response: { code: 'LESSON_PLAN_INCOMPLETE' } });
    }
    expect(audit.commit).not.toHaveBeenCalled();
    audit.commit.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }));
    await expect(reorder(2, [C, B, A])).rejects.toMatchObject({ response: { code: 'LESSON_PLAN_CHANGED' } });
  });

  it.each([
    ['TenantAdmin', school('TenantAdmin'), true, true, true],
    ['Principal', school('Principal'), true, true, true],
    ['VicePrincipal', school('VicePrincipal'), true, true, true],
    ['Teacher of the classroom', teacher, true, true, false],
    ['Teacher of another classroom', { ...teacher, sectionIds: [OTHER_SECTION] } as DataScope, false, false, false],
    ['Counselor', school('Counselor'), true, false, false],
    ['Accountant', school('Accountant'), true, false, false],
    ['Nurse', school('Nurse'), true, false, false],
    ['Staff', school('Staff'), true, false, false],
    ['Parent', family('Parent'), false, false, false],
    ['Student', family('Student'), false, false, false],
  ])('%s: plan %s reads=%s reorders=%s coverage=%s', async (name, scope, reads, reorders, covers) => {
    const { service } = setup(scope as DataScope, { lessons });
    const role = name.split(' ')[0];
    const outcome = (p: Promise<unknown>) => p.then(() => true, (e: { status?: number }) => { expect(e.status).toBe(403); return false; });
    expect(await outcome(service.plan(SCHOOL, SECTION, ctx(role)))).toBe(reads);
    expect(await outcome(service.reorder(SCHOOL, SECTION, { version: 0, lessonIds: [C, B, A] }, ctx(role)))).toBe(reorders);
    expect(await outcome(service.coverage(SCHOOL, YEAR, ctx(role)))).toBe(covers);
  });

  it('summarises each classroom of the year for leaders, with nothing about who taught or what', async () => {
    const out = await setup(school('VicePrincipal'), {
      lessons: [...lessons, lesson(A, { sectionId: OTHER_SECTION, isActive: false })],
      sections: [
        section(OTHER_SECTION, { sectionNumber: '002' }),
        section(SECTION),
        section('old', { academicYearId: 'last-year' }),
        section('closed', { isActive: false }),
      ],
    }).service.coverage(SCHOOL, YEAR, ctx('VicePrincipal'));
    const base = { gradeLevel: '5', courseId: 'course-1', courseName: 'Mathematics' };
    expect(out).toEqual({
      schoolId: SCHOOL,
      academicYearId: YEAR,
      today: '2026-12-18',
      sections: [
        { ...base, sectionId: SECTION, sectionNumber: '001', planned: 3, taught: 1, slipped: 2, lastTaughtOn: '2026-12-11' },
        { ...base, sectionId: OTHER_SECTION, sectionNumber: '002', planned: 0, taught: 0, slipped: 0 },
      ],
    });
  });

  const many = (count: number, over: Partial<LessonEntity> = {}) =>
    Array.from({ length: count }, (_, i) => lesson(`l-${String(i).padStart(4, '0')}`, over));

  it('reads a plan at the cap and refuses one past it, leaving the lesson log list as it was', async () => {
    const full = setup(teacher, { lessons: many(LESSONS_PER_SECTION_MAX) }).service;
    expect((await full.plan(SCHOOL, SECTION, ctx('Teacher'))).topics).toHaveLength(LESSONS_PER_SECTION_MAX);

    const over = setup(teacher, { lessons: many(LESSONS_PER_SECTION_MAX + 1) }).service;
    const refused = { response: { code: 'LESSON_PLAN_TOO_LARGE', meta: { max: LESSONS_PER_SECTION_MAX } } };
    await expect(over.plan(SCHOOL, SECTION, ctx('Teacher'))).rejects.toMatchObject(refused);
    await expect(over.reorder(SCHOOL, SECTION, { version: 0, lessonIds: [A] }, ctx('Teacher'))).rejects.toMatchObject(refused);
    expect((await over.list(SCHOOL, SECTION, ctx('Teacher'))).items).toHaveLength(LESSONS_PER_SECTION_MAX + 1);
  });

  it('stops reading pages once the cap is passed', async () => {
    const { service, send } = setup(teacher);
    send.mockResolvedValue({ Items: many(300), LastEvaluatedKey: { entityKey: 'more' } });
    await expect(service.plan(SCHOOL, SECTION, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'LESSON_PLAN_TOO_LARGE' } });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('pages coverage by classroom, in class order, reading lessons only for the page', async () => {
    const sections = [
      section('s-10', { gradeLevel: '10' }),
      section('s-b', { sectionNumber: '002' }),
      section('s-a', { sectionNumber: '002' }),
      section(SECTION),
    ];
    const { service, send } = setup(school('Principal'), { lessons: many(LESSONS_PER_SECTION_MAX + 1), sections });
    const first = await service.coverage(SCHOOL, YEAR, ctx('Principal'), { limit: 2 });
    expect(first.sections.map((s) => s.sectionId)).toEqual([SECTION, 's-a']);
    expect(first.sections[0]).toMatchObject({ planned: LESSONS_PER_SECTION_MAX, truncated: true });
    expect(first.sections[1]).not.toHaveProperty('truncated');
    expect(send).toHaveBeenCalledTimes(3);

    const second = await service.coverage(SCHOOL, YEAR, ctx('Principal'), { limit: 2, cursor: first.nextCursor });
    expect(second.sections.map((s) => s.sectionId)).toEqual(['s-b', 's-10']);
    expect(second.nextCursor).toBeUndefined();
    await expect(service.coverage(SCHOOL, YEAR, ctx('Principal'), { cursor: 'nonsense' }))
      .rejects.toMatchObject({ response: { code: 'LESSON_COVERAGE_CURSOR_INVALID' } });
  });

  it('takes a page size of 50 by default and 200 at most', () => {
    const query = { schoolId: SCHOOL, academicYearId: YEAR };
    expect(lessonCoverageQuerySchema.parse(query).limit).toBe(50);
    expect(lessonCoverageQuerySchema.parse({ ...query, limit: '200' }).limit).toBe(200);
    for (const limit of ['0', '201', 'x']) expect(lessonCoverageQuerySchema.safeParse({ ...query, limit }).success).toBe(false);
  });
});

describe('lesson plan routes (#2389)', () => {
  const meta = (key: string, fn: unknown) => Reflect.getMetadata(key, fn as object);

  it('carry the same permissions as the lesson log', () => {
    expect(meta(PERMISSION_KEY, LessonLogController.prototype.plan)).toMatchObject({ resource: 'classwork', action: 'view' });
    expect(meta(PERMISSION_KEY, LessonLogController.prototype.reorder)).toMatchObject({ resource: 'scheduling', action: 'edit' });
    expect(meta(SECTION_STAFF_WRITE_KEY, LessonLogController.prototype.reorder)).toBe(true);
    expect(meta(PERMISSION_KEY, LessonCoverageController.prototype.coverage)).toMatchObject({ resource: 'classwork', action: 'view' });
  });

  it('accept only a version and lesson ids', () => {
    expect(reorderLessonPlanSchema.safeParse({ version: 0, lessonIds: [A] }).success).toBe(true);
    expect(reorderLessonPlanSchema.safeParse({ version: 0, lessonIds: [] }).success).toBe(false);
    expect(reorderLessonPlanSchema.safeParse({ lessonIds: [A] }).success).toBe(false);
  });
});
