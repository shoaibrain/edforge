/**
 * ACAD-8.B04 (#1255.4) — CourseLearningStandard: the alignment check (ids
 * of the school's catalogue; copied labels staged by acadStandardIds), the
 * migration's matching and the role table. The course write and the
 * migration over DynamoDB Local are in course-standards.integration.spec.ts.
 */
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { courseStandardsMigrationSchema } from '@aibrains/shared-types';
import { StandardAlignmentService } from './standard-alignment.service';
import { CourseStandardsMigrationController } from './course-standards-migration.controller';
import { CourseStandardsMigrationService } from './course-standards-migration.service';
import { learningStandardId } from './learning-standards.service';

const ctx = { tenantId: 't', userId: 'head-1', jwtToken: 'j', role: 'User' } as any;
const CS = 'aaaaaaaa-0000-4000-8000-00000000000c';
const LOCAL = 'aaaaaaaa-0000-4000-8000-00000000000d';
const HELD = learningStandardId(CS, 'SCI.4.1');
const UNKNOWN = 'bbbbbbbb-0000-4000-8000-000000000001';
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };

describe('StandardAlignmentService', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  const ddb: any = { batchGetItems: jest.fn(async (_c: unknown, keys: any[]) => keys.filter((k) => k.entityKey.endsWith(HELD)).map(() => ({ learningStandardId: HELD }))) };
  const svc = new StandardAlignmentService(ddb);
  const at = { field: 'learningStandardIds', route: 'courses.update' };

  it('a new alignment field needs acadStandards and the school\'s own ids', async () => {
    flags({});
    expect(await code(svc.check({} as any, SCHOOL, [HELD], ctx, at))).toBe('STANDARDS_DISABLED');
    expect(await code(svc.check({} as any, SCHOOL, [], ctx, at))).toBe('ok');
    flags({ acadStandards: 'on' });
    expect(await code(svc.check({} as any, SCHOOL, [HELD], ctx, at))).toBe('ok');
    await expect(svc.check({} as any, SCHOOL, [HELD, UNKNOWN], ctx, at)).rejects.toMatchObject({ response: { code: 'LEARNING_STANDARD_UNKNOWN', meta: { field: 'learningStandardIds', learningStandardIds: [UNKNOWN] } } });
  });

  it('copied course standards[] pass while off, are refused once acadStandardIds enforces', async () => {
    const copied = [{ standardId: 'x', standardCode: 'SCI.4.1', standardName: 'Plants', framework: 'NCF' }];
    flags({});
    expect(await code(svc.checkCopiedCourseStandards(copied, 'courses.create', ctx.tenantId))).toBe('ok');
    flags({ acadStandardIds: 'warn' });
    expect(await code(svc.checkCopiedCourseStandards(copied, 'courses.create', ctx.tenantId))).toBe('ok');
    flags({ acadStandardIds: 'enforce' });
    expect(await code(svc.checkCopiedCourseStandards(copied, 'courses.create', ctx.tenantId))).toBe('COURSE_STANDARDS_COPIED');
    expect(await code(svc.checkCopiedCourseStandards([], 'courses.create', ctx.tenantId))).toBe('ok');
  });
});

describe('CourseStandardsMigrationService matching', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  const std = (cs: string, c: string) => ({ learningStandardId: learningStandardId(cs, c), contentStandardId: cs, learningStandardItemCode: c });
  const catalogue = [std(CS, 'SCI.4.1'), std(CS, 'MATH.4.1'), std(LOCAL, 'MATH.4.1')];
  const course = (standards: any[]) => ({ entityType: 'COURSE', entityKey: 'COURSE#s#c1', courseId: 'c1', courseCode: 'SCI4', version: 7, standards });

  function build(courses: any[]) {
    const ddb: any = { getClient: jest.fn().mockResolvedValue({}), query: jest.fn().mockResolvedValue({ items: courses, hasMore: false }), getTableName: () => 'table' };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    const contentStandards: any = { list: jest.fn().mockResolvedValue({ items: [{ contentStandardId: CS, title: 'National Curriculum Framework' }, { contentStandardId: LOCAL, title: 'Local curriculum' }] }) };
    const learningStandards: any = { all: jest.fn().mockResolvedValue(catalogue) };
    return { svc: new CourseStandardsMigrationService(ddb, audit, contentStandards, learningStandards), audit };
  }

  it('matches by catalogue id, by unique code, by code narrowed by framework; keeps the rest', async () => {
    flags({ acadStandards: 'on' });
    const { svc, audit } = build([course([
      { standardId: HELD, standardCode: 'whatever', standardName: 'n', framework: 'f' },
      { standardId: 'legacy-1', standardCode: 'math.4.1', standardName: 'n', framework: 'Local curriculum 2080' },
      { standardId: 'legacy-2', standardCode: 'MATH.4.1', standardName: 'n', framework: 'Common Core' },
      { standardId: 'legacy-3', standardCode: 'ENG.1', standardName: 'n', framework: 'NCF' },
    ])]);
    const res = await svc.migrate(SCHOOL, false, ctx, true);
    expect(res.courses![0].matched).toEqual([
      { standardCode: 'whatever', learningStandardId: HELD },
      { standardCode: 'math.4.1', learningStandardId: learningStandardId(LOCAL, 'MATH.4.1') },
    ]);
    expect(res.courses![0].unmatched).toEqual([{ standardCode: 'MATH.4.1', reason: 'ambiguous' }, { standardCode: 'ENG.1', reason: 'not_found' }]);
    const update = audit.commit.mock.calls[0][2][0].Update;
    expect(update.ExpressionAttributeValues[':v']).toBe(7);
    expect(update.ExpressionAttributeValues[':kept'].map((s: any) => s.standardCode)).toEqual(['MATH.4.1', 'ENG.1']);
    expect(res).toMatchObject({ coursesWithCopiedStandards: 1, migrated: 1, matched: 2, notFound: 1, ambiguous: 1 });
  });

  it('answers with counts only unless detail is asked for (ACAD-REVIEW-93)', async () => {
    flags({});
    const { svc } = build([course([{ standardId: HELD, standardCode: 'SCI.4.1', standardName: 'n', framework: 'f' }, { standardId: 'legacy-9', standardCode: 'ART.9', standardName: 'n', framework: 'f' }])]);
    const dry = await svc.migrate(SCHOOL, true, ctx);
    expect(dry).toEqual({ dryRun: true, coursesWithCopiedStandards: 1, migrated: 0, matched: 1, notFound: 1, ambiguous: 0 });
    expect(JSON.stringify(dry)).not.toMatch(/SCI\.4\.1|ART\.9|courseId|courseCode/);
    expect((await svc.migrate(SCHOOL, true, ctx, true)).courses).toHaveLength(1);
  });

  it('a dry run writes nothing and is allowed while off; applying needs acadStandards', async () => {
    flags({});
    const { svc, audit } = build([course([{ standardId: HELD, standardCode: 'SCI.4.1', standardName: 'n', framework: 'f' }])]);
    expect((await svc.migrate(SCHOOL, true, ctx)).matched).toBe(1);
    expect(await code(svc.migrate(SCHOOL, false, ctx))).toBe('STANDARDS_DISABLED');
    expect(audit.commit).not.toHaveBeenCalled();
  });
});

describe('course standards migration request (checklist rule 6)', () => {
  const run = async (body: Record<string, unknown>) => {
    const migration = { migrate: jest.fn().mockResolvedValue({}) };
    await new CourseStandardsMigrationController(migration as never).migrate({ schoolId: SCHOOL } as never, body as never, { tenantId: 't', userId: 'u' } as never, { headers: {} } as never);
    return migration.migrate.mock.calls[0][1];
  };
  const runDetail = async (body: Record<string, unknown>) => {
    const migration = { migrate: jest.fn().mockResolvedValue({}) };
    await new CourseStandardsMigrationController(migration as never).migrate({ schoolId: SCHOOL } as never, body as never, { tenantId: 't', userId: 'u' } as never, { headers: {} } as never);
    return migration.migrate.mock.calls[0][3];
  };

  it('is a dry run by default; only confirm: true applies; detail only on detail: true', async () => {
    expect(await run({})).toBe(true);
    expect(await run({ confirm: false })).toBe(true);
    expect(await run({ confirm: true })).toBe(false);
    expect(await runDetail({})).toBe(false);
    expect(await runDetail({ detail: true })).toBe(true);
    expect(courseStandardsMigrationSchema.strict().safeParse({ dryRun: false }).success).toBe(false);
  });
});

describe('course standards migration role table', () => {
  it('needs courses:edit', async () => {
    const out = await roleTable(createAccessHarness({ service: 'academics' }), { controller: CourseStandardsMigrationController, handler: CourseStandardsMigrationController.prototype.migrate, query: { schoolId: SCHOOL }, body: {} }, async () => undefined);
    expect(Object.keys(out).filter((p) => out[p] === 'allow').sort()).toEqual(['Principal', 'TenantAdmin']);
  });
});
