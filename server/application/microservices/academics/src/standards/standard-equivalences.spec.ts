/**
 * ACAD-8.B07 (#1255.7) — crosswalks: two rows per pair, frameworks must
 * differ, the flag gate, and the role table. Both sides reading it back are
 * proven over DynamoDB Local (standard-equivalences.integration.spec.ts).
 */
import { createLearningStandardEquivalenceSchema } from '@aibrains/shared-types';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { StandardEquivalencesController } from './standard-equivalences.controller';
import { StandardEquivalencesService } from './standard-equivalences.service';

const ctx = { tenantId: 't', userId: 'head-1', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
const std = (id: string, cs: string, c: string) => ({ learningStandardId: id, contentStandardId: cs, learningStandardItemCode: c });
const NCF = std('a', 'cs-ncf', 'SCI.4.1');
const LOCAL = std('b', 'cs-local', 'L.SCI.4');
const NCF2 = std('c', 'cs-ncf', 'SCI.4.2');

function build() {
  const ddb: any = { getClient: jest.fn().mockResolvedValue({}), getTableName: () => 'table' };
  const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
  const byId: Record<string, unknown> = { a: NCF, b: LOCAL, c: NCF2 };
  const standards: any = { load: jest.fn(async (_c: unknown, _s: string, id: string) => byId[id]) };
  return { svc: new StandardEquivalencesService(ddb, audit, standards), audit };
}

describe('StandardEquivalencesService', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'on' } }); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('a pair is two conditional rows, one per side, with the audit row', async () => {
    const { svc, audit } = build();
    expect(createLearningStandardEquivalenceSchema.safeParse({ targetLearningStandardId: 'x' }).success).toBe(false);
    const res = await svc.create(SCHOOL, 'a', { targetLearningStandardId: 'b', learningStandardEquivalenceStrengthDescriptor: 'strong' } as any, ctx);
    expect(res).toMatchObject({ sourceLearningStandardId: 'a', targetLearningStandardId: 'b', targetLearningStandardItemCode: 'L.SCI.4', learningStandardEquivalenceStrengthDescriptor: 'strong' });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items.map((i: any) => [i.Put.Item.sourceLearningStandardId, i.Put.Item.targetLearningStandardId, i.Put.ConditionExpression])).toEqual([['a', 'b', 'attribute_not_exists(entityKey)'], ['b', 'a', 'attribute_not_exists(entityKey)']]);
    expect(events[0]).toMatchObject({ action: 'LEARNING_STANDARD_EQUIVALENCE_CREATED', after: { source: 'SCI.4.1', target: 'L.SCI.4' } });
    audit.commit.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    expect(await code(svc.create(SCHOOL, 'a', { targetLearningStandardId: 'b' } as any, ctx))).toBe('LEARNING_STANDARD_EQUIVALENCE_EXISTS');
  });

  it('the same standard or the same framework is refused; writes need acadStandards', async () => {
    const { svc } = build();
    expect(await code(svc.create(SCHOOL, 'a', { targetLearningStandardId: 'a' } as any, ctx))).toBe('EQUIVALENCE_SAME_STANDARD');
    expect(await code(svc.create(SCHOOL, 'a', { targetLearningStandardId: 'c' } as any, ctx))).toBe('EQUIVALENCE_SAME_FRAMEWORK');
    process.env.CORE_FLAGS_JSON = '{}';
    expect(await code(svc.create(SCHOOL, 'a', { targetLearningStandardId: 'b' } as any, ctx))).toBe('STANDARDS_DISABLED');
    expect(await code(svc.remove(SCHOOL, 'a', 'b', ctx))).toBe('STANDARDS_DISABLED');
  });

  it('delete removes both sides; a missing pair is LEARNING_STANDARD_EQUIVALENCE_NOT_FOUND', async () => {
    const { svc, audit } = build();
    await svc.remove(SCHOOL, 'a', 'b', ctx);
    expect(audit.commit.mock.calls[0][2].map((i: any) => i.Delete.Key.entityKey)).toEqual([`LS_EQUIVALENCE#${SCHOOL}#a#b`, `LS_EQUIVALENCE#${SCHOOL}#b#a`]);
    audit.commit.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    expect(await code(svc.remove(SCHOOL, 'a', 'b', ctx))).toBe('LEARNING_STANDARD_EQUIVALENCE_NOT_FOUND');
  });
});

describe('equivalences role table', () => {
  const allowed = (out: Record<string, unknown>) => Object.keys(out).filter((p) => out[p] === 'allow').sort();
  const run = (handler: (...args: never[]) => unknown, extra: Record<string, unknown> = {}) =>
    roleTable(createAccessHarness({ service: 'academics' }), { controller: StandardEquivalencesController, handler, params: { learningStandardId: 'a', targetLearningStandardId: 'b' }, query: { schoolId: SCHOOL }, ...extra }, async () => undefined);

  it('list needs courses:view; create and delete courses:edit', async () => {
    expect(allowed(await run(StandardEquivalencesController.prototype.list))).toEqual(['Parent', 'Principal', 'Student', 'Teacher', 'TenantAdmin', 'VicePrincipal']);
    expect(allowed(await run(StandardEquivalencesController.prototype.create, { body: {} }))).toEqual(['Principal', 'TenantAdmin']);
    expect(allowed(await run(StandardEquivalencesController.prototype.remove))).toEqual(['Principal', 'TenantAdmin']);
  });
});
