/**
 * ACAD-8.B02 (#1255.2) — LearningStandard: the body, the id, the parent
 * rule, the filters and the role table. Storage is proven over DynamoDB
 * Local (learning-standards.integration.spec.ts).
 */
import { createLearningStandardSchema, updateLearningStandardSchema } from '@aibrains/shared-types';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { unknownFields } from '../common/dto/strict-body';
import { LearningStandardsController } from './learning-standards.controller';
import { learningStandardId, LearningStandardsService } from './learning-standards.service';

const ctx = { tenantId: 't', userId: 'head-1', jwtToken: 'j', role: 'User' } as any;
const CS = 'aaaaaaaa-0000-4000-8000-00000000000c';
const OTHER_CS = 'aaaaaaaa-0000-4000-8000-00000000000d';
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);

function row(code: string, extra: Record<string, unknown> = {}) {
  return { learningStandardId: learningStandardId(CS, code), contentStandardId: CS, schoolId: SCHOOL, learningStandardItemCode: code, description: code, gradeLevels: [], version: 1, createdAt: 'a', updatedAt: 'a', updatedBy: 'x', entityKey: `k-${code}`, ...extra };
}

function build(rows: any[]) {
  const byKey = new Map(rows.map((r) => [`LEARNING_STANDARD#${SCHOOL}#${r.learningStandardId}`, r]));
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => byKey.get(key) ?? null),
    query: jest.fn().mockResolvedValue({ items: rows, hasMore: false }),
    getTableName: () => 'table',
  };
  const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
  const contentStandards: any = { load: jest.fn().mockResolvedValue({ contentStandardId: CS }) };
  return { svc: new LearningStandardsService(ddb, audit, contentStandards), audit, contentStandards };
}

describe('LearningStandard bodies', () => {
  it('a standard needs its framework, a code and a description; the code is not patched', () => {
    expect(createLearningStandardSchema.safeParse({ contentStandardId: CS, learningStandardItemCode: 'SCI.4.1', description: 'Names the parts of a plant', academicSubjectDescriptor: 'Science', gradeLevels: ['4'], learningStandardCategory: 'outcome' }).success).toBe(true);
    expect(createLearningStandardSchema.safeParse({ contentStandardId: CS, description: 'x' }).success).toBe(false);
    expect(unknownFields(updateLearningStandardSchema, { learningStandardItemCode: 'x' })).toEqual(['learningStandardItemCode']);
  });
});

describe('LearningStandardsService', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'on' } }); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('create: the id comes from the framework and the code; a repeat is LEARNING_STANDARD_CODE_TAKEN', async () => {
    const { svc, audit } = build([]);
    const res = await svc.create(SCHOOL, { contentStandardId: CS, learningStandardItemCode: 'SCI.4', description: 'Science, grade 4' }, ctx);
    expect(res.learningStandardId).toBe(learningStandardId(CS, 'sci.4'));
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'LEARNING_STANDARD_CREATED', target: { type: 'LearningStandard' } });
    audit.commit.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    expect(await code(svc.create(SCHOOL, { contentStandardId: CS, learningStandardItemCode: 'SCI.4', description: 'again' }, ctx))).toBe('LEARNING_STANDARD_CODE_TAKEN');
  });

  it('a parent must be in the same framework; a standard cannot sit under its own descendant', async () => {
    const band = row('SCI');
    const grade = row('SCI.4', { parentLearningStandardId: band.learningStandardId });
    const outcome = row('SCI.4.1', { parentLearningStandardId: grade.learningStandardId });
    const foreign = row('MATH', { contentStandardId: OTHER_CS });
    const { svc } = build([band, grade, outcome, foreign]);
    expect(await code(svc.create(SCHOOL, { contentStandardId: CS, learningStandardItemCode: 'SCI.4.2', description: 'x', parentLearningStandardId: grade.learningStandardId }, ctx))).toBe('ok');
    expect(await code(svc.create(SCHOOL, { contentStandardId: CS, learningStandardItemCode: 'SCI.5', description: 'x', parentLearningStandardId: foreign.learningStandardId }, ctx))).toBe('LEARNING_STANDARD_PARENT_INVALID');
    expect(await code(svc.update(SCHOOL, band.learningStandardId, { parentLearningStandardId: outcome.learningStandardId }, ctx))).toBe('LEARNING_STANDARD_PARENT_CYCLE');
    expect(await code(svc.update(SCHOOL, band.learningStandardId, { parentLearningStandardId: band.learningStandardId }, ctx))).toBe('LEARNING_STANDARD_PARENT_CYCLE');
  });

  it('writes are refused while acadStandards is off', async () => {
    process.env.CORE_FLAGS_JSON = '{}';
    expect(await code(build([]).svc.create(SCHOOL, { contentStandardId: CS, learningStandardItemCode: 'X', description: 'x' }, ctx))).toBe('STANDARDS_DISABLED');
  });

  it('the list filters by framework, grade label, subject and parent, and sorts codes numerically', async () => {
    const band = row('SCI', { academicSubjectDescriptor: 'Science' });
    const rows = [
      row('SCI.10', { parentLearningStandardId: band.learningStandardId, gradeLevels: ['10'], academicSubjectDescriptor: 'Science' }),
      row('SCI.4', { parentLearningStandardId: band.learningStandardId, gradeLevels: ['4'], academicSubjectDescriptor: 'Science' }),
      band,
      row('MATH.4', { contentStandardId: OTHER_CS, gradeLevels: ['4'], academicSubjectDescriptor: 'Mathematics' }),
    ];
    const { svc } = build(rows);
    const codes = async (q: Record<string, string>) => (await svc.list({ schoolId: SCHOOL, ...q }, ctx)).items.map((s) => s.learningStandardItemCode);
    expect(await codes({})).toEqual(['MATH.4', 'SCI', 'SCI.4', 'SCI.10']);
    expect(await codes({ contentStandardId: CS })).toEqual(['SCI', 'SCI.4', 'SCI.10']);
    expect(await codes({ gradeLevel: '4' })).toEqual(['MATH.4', 'SCI.4']);
    expect(await codes({ academicSubjectDescriptor: 'science', parentLearningStandardId: band.learningStandardId })).toEqual(['SCI.4', 'SCI.10']);
  });
});

describe('learning-standards role table', () => {
  const allowed = (out: Record<string, unknown>) => Object.keys(out).filter((p) => out[p] === 'allow').sort();
  const run = (handler: (...args: never[]) => unknown, extra: Record<string, unknown> = {}) =>
    roleTable(createAccessHarness({ service: 'academics' }), { controller: LearningStandardsController, handler, query: { schoolId: SCHOOL }, ...extra }, async () => undefined);

  it('reads need courses:view, create courses:create, PATCH courses:edit', async () => {
    const readers = ['Parent', 'Principal', 'Student', 'Teacher', 'TenantAdmin', 'VicePrincipal'];
    expect(allowed(await run(LearningStandardsController.prototype.list))).toEqual(readers);
    expect(allowed(await run(LearningStandardsController.prototype.get, { params: { learningStandardId: 'x' } }))).toEqual(readers);
    expect(allowed(await run(LearningStandardsController.prototype.create, { body: {} }))).toEqual(['Principal', 'TenantAdmin']);
    expect(allowed(await run(LearningStandardsController.prototype.update, { params: { learningStandardId: 'x' }, body: {} }))).toEqual(['Principal', 'TenantAdmin']);
  });
});
