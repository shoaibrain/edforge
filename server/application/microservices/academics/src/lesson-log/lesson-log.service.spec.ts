import { ConflictException, ForbiddenException } from '@nestjs/common';
import { LessonLogService, type LessonEntity } from './lesson-log.service';
import type { DataScope } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const SECTION = '66666666-6666-4666-8666-666666666666';
const OTHER_SECTION = '77777777-7777-4777-8777-777777777777';
const LESSON = '88888888-8888-4888-8888-888888888888';

const ctx = (role: string, userId = 'user-1'): RequestContext => ({ tenantId: TENANT, userId, role, jwtToken: 't', email: 'x@example.com' } as RequestContext);
const teacherScope: DataScope = { type: 'section', schoolId: SCHOOL, sectionIds: [SECTION], studentIds: [], role: 'Teacher' };
const principalScope: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Principal' };
const counselorScope: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Counselor' };
const guardianScope: DataScope = { type: 'student', schoolId: SCHOOL, studentIds: ['s-1'], role: 'Parent' };

function lesson(over: Partial<LessonEntity> = {}): LessonEntity {
  return {
    tenantId: TENANT, entityKey: `LESSON#${SCHOOL}#${SECTION}#${LESSON}`, entityType: 'LESSON',
    schoolId: SCHOOL, sectionId: SECTION, lessonId: LESSON, title: 'Fractions', isActive: true,
    createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'teacher-1', updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'teacher-1', version: 1,
    ...over,
  };
}

function setup(scope: DataScope, opts: { existing?: LessonEntity; listed?: LessonEntity[] } = {}) {
  const send = jest.fn().mockResolvedValue({ Items: opts.listed ?? [] });
  const dynamoDb = {
    getClient: jest.fn().mockResolvedValue({ send }),
    getTableName: jest.fn().mockReturnValue('academics'),
    getItem: jest.fn().mockImplementation(async (_c: unknown, _t: string, key: string) => {
      if (key === `SECTION#${SCHOOL}#${SECTION}` || key === `SECTION#${SCHOOL}#${OTHER_SECTION}`) return { entityType: 'SECTION', isActive: true };
      if (key.startsWith('LESSON#')) return opts.existing && opts.existing.entityKey === key ? opts.existing : undefined;
      return undefined;
    }),
  };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    isSectionInScope: jest.fn().mockImplementation((s: DataScope, id: string) => s.type === 'school' || (s.sectionIds ?? []).includes(id)),
  };
  const identityClient = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
  const audit = { commit: jest.fn().mockResolvedValue('committed') };
  const service = new LessonLogService(dynamoDb as never, dataScope as never, identityClient as never, audit as never);
  return { service, audit, send };
}

describe('LessonLogService (#1779)', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadLessonLog: 'on' } });
    jest.useFakeTimers({ now: new Date('2026-12-17T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.useRealTimers();
  });

  it('is 404 while the flag is off', async () => {
    delete process.env.CORE_FLAGS_JSON;
    await expect(setup(teacherScope).service.create(SCHOOL, SECTION, { title: 'Fractions' }, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'LESSON_LOG_DISABLED' } });
  });

  it('lets a teacher of the classroom plan a lesson, keyed under the classroom, audited', async () => {
    const { service, audit } = setup(teacherScope);
    const out = await service.create(SCHOOL, SECTION, { title: 'Fractions', unit: 'Numbers', plannedOn: '2026-12-20' }, ctx('Teacher', 'teacher-1'));
    expect(out).toMatchObject({ title: 'Fractions', unit: 'Numbers', plannedOn: '2026-12-20', version: 1 });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put).toMatchObject({ ConditionExpression: 'attribute_not_exists(entityKey)', Item: { entityKey: `LESSON#${SCHOOL}#${SECTION}#${out.lessonId}` } });
    expect(events[0].action).toBe('LESSON_PLANNED');
  });

  it('refuses a teacher of another classroom, a non-leader school role and a guardian', async () => {
    await expect(setup(teacherScope).service.create(SCHOOL, OTHER_SECTION, { title: 'x' }, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'LESSON_WRITE_NOT_ALLOWED' } });
    await expect(setup(counselorScope).service.create(SCHOOL, SECTION, { title: 'x' }, ctx('Counselor'))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(setup(guardianScope).service.create(SCHOOL, SECTION, { title: 'x' }, ctx('Parent'))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(setup(principalScope).service.create(SCHOOL, OTHER_SECTION, { title: 'x' }, ctx('Principal'))).resolves.toMatchObject({ version: 1 });
  });

  it('marks a lesson covered with the version read, audits it as covered, and refuses a future date or a stale version', async () => {
    const { service, audit } = setup(teacherScope, { existing: lesson() });
    await expect(service.update(SCHOOL, SECTION, LESSON, { version: 1, coveredOn: '2026-12-18' }, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'LESSON_COVERED_IN_FUTURE' } });
    await expect(service.update(SCHOOL, SECTION, LESSON, { version: 2, coveredOn: '2026-12-17' }, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'LESSON_CHANGED' } });
    const out = await service.update(SCHOOL, SECTION, LESSON, { version: 1, coveredOn: '2026-12-17' }, ctx('Teacher', 'teacher-1'));
    expect(out).toMatchObject({ coveredOn: '2026-12-17', coveredBy: 'teacher-1', version: 2 });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put.ConditionExpression).toBe('#version = :was AND isActive = :on');
    expect(events[0].action).toBe('LESSON_COVERED');
  });

  it('clears coverage and optional fields with null', async () => {
    const { service, audit } = setup(teacherScope, { existing: lesson({ coveredOn: '2026-12-10', coveredBy: 'teacher-1', unit: 'Numbers' }) });
    const out = await service.update(SCHOOL, SECTION, LESSON, { version: 1, coveredOn: null, unit: null }, ctx('Teacher'));
    expect(out).not.toHaveProperty('coveredOn');
    expect(out).not.toHaveProperty('unit');
    expect(audit.commit.mock.calls[0][3][0].action).toBe('LESSON_UNCOVERED');
  });

  it('lists a classroom\'s lessons in plan order with coverage counts, for staff only', async () => {
    const listed = [
      lesson({ lessonId: 'c', title: 'Unplanned', createdAt: '2026-12-03T00:00:00.000Z' }),
      lesson({ lessonId: 'b', title: 'Late', plannedOn: '2026-12-10' }),
      lesson({ lessonId: 'a', title: 'Done', plannedOn: '2026-12-05', coveredOn: '2026-12-05' }),
      lesson({ lessonId: 'd', title: 'Next', plannedOn: '2026-12-20' }),
    ];
    const out = await setup(teacherScope, { listed }).service.list(SCHOOL, SECTION, ctx('Teacher'));
    expect(out.items.map((i) => i.title)).toEqual(['Done', 'Late', 'Next', 'Unplanned']);
    expect(out.coverage).toEqual({ total: 4, covered: 1, overdue: 1 });
    await expect(setup(guardianScope, { listed }).service.list(SCHOOL, SECTION, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'SECTION_OUT_OF_SCOPE' } });
    await expect(setup(teacherScope, { listed }).service.list(SCHOOL, OTHER_SECTION, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'SECTION_OUT_OF_SCOPE' } });
  });

  it('caps a classroom at 500 lessons', async () => {
    const listed = Array.from({ length: 500 }, (_, i) => lesson({ lessonId: `l-${i}` }));
    await expect(setup(teacherScope, { listed }).service.create(SCHOOL, SECTION, { title: 'x' }, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'LESSONS_TOO_MANY' } });
  });

  it('removes a lesson as a soft delete, and answers 409 when the write loses a race', async () => {
    const { service, audit } = setup(teacherScope, { existing: lesson() });
    await service.remove(SCHOOL, SECTION, LESSON, ctx('Teacher'));
    expect(audit.commit.mock.calls[0][3][0].action).toBe('LESSON_REMOVED');
    audit.commit.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] }));
    await expect(service.remove(SCHOOL, SECTION, LESSON, ctx('Teacher'))).rejects.toBeInstanceOf(ConflictException);
    await expect(setup(teacherScope).service.remove(SCHOOL, SECTION, LESSON, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'LESSON_NOT_FOUND' } });
  });
});
