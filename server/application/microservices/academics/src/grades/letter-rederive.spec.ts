/**
 * ACAD-4.B06 (#1249.4): letters follow a changed default grading policy. The
 * band rule over the S1.B12 fixture scales, and which policy writes queue the
 * re-derivation in their own transaction under each flag mode. The worker run
 * over DynamoDB Local is test/integration/rederive-letters.integration.spec.ts.
 */
import { LEGACY_INTEGER_POLICY, NEB_POLICY } from '@aibrains/shared-types';
import { REDERIVE_GRADE_LETTERS, rederivedLetters } from './letter-rederive';
import { GradingPolicyService } from './grading-policy.service';
import type { RequestContext } from '../common/entities/base.entity';

const scored = [{ assignmentId: 'a', assignmentName: 'Quiz', assignmentType: 'quiz', possiblePoints: 10, earnedPoints: 7 }];
const neb = { letterGrades: NEB_POLICY.letterGrades, minimumPassingGrade: 35 } as never;
const legacy = { letterGrades: LEGACY_INTEGER_POLICY.letterGrades, minimumPassingGrade: 60 } as never;

describe('rederivedLetters (ACAD-4.B06)', () => {
  it('moves a non-final grade to the new bands: letter, grade points and pass', () => {
    const grade = { numericGrade: 55, letterGrade: 'F', gpaPoints: 0, isPassing: false, isFinal: false, assignments: scored } as never;
    expect(rederivedLetters(grade, neb)).toEqual({ letterGrade: 'C+', gpaPoints: 2.4, isPassing: true });
  });

  it('uses the same rounding at a band edge as the grade calculation (89.995 is A+ on the NEB scale)', () => {
    const grade = { numericGrade: 89.995, letterGrade: 'B', gpaPoints: 3, isPassing: true, isFinal: false, assignments: scored } as never;
    expect(rederivedLetters(grade, neb)).toMatchObject({ letterGrade: 'A+', gpaPoints: 4 });
  });

  it('a finalized grade keeps its letters', () => {
    const grade = { numericGrade: 55, letterGrade: 'F', gpaPoints: 0, isPassing: false, isFinal: true, assignments: scored } as never;
    expect(rederivedLetters(grade, neb)).toBeUndefined();
  });

  it('a grade with no scored or missing marks has no letter to derive', () => {
    const blank = { numericGrade: 0, isPassing: false, isFinal: false, assignments: [{ ...scored[0], earnedPoints: undefined }] } as never;
    const excused = { numericGrade: 0, isPassing: false, isFinal: false, assignments: [{ ...scored[0], isExcused: true }] } as never;
    expect(rederivedLetters(blank, neb)).toBeUndefined();
    expect(rederivedLetters(excused, neb)).toBeUndefined();
  });

  it('a missing mark counts as scored zero: it gets the bottom band', () => {
    const grade = { numericGrade: 0, letterGrade: 'F', gpaPoints: 0, isPassing: false, isFinal: false, assignments: [{ ...scored[0], earnedPoints: undefined, isMissing: true }] } as never;
    expect(rederivedLetters(grade, neb)).toEqual({ letterGrade: 'E', gpaPoints: 0.8, isPassing: false });
  });

  it('re-letters each category from its stored percentage; a category without a letter keeps none (ACAD-REVIEW-40)', () => {
    const categoryGrades = [
      { categoryId: 't', categoryName: 'Tests', weight: 60, earnedPoints: 55, possiblePoints: 100, percentage: 55, letterGrade: 'F' },
      { categoryId: 'h', categoryName: 'Homework', weight: 40, earnedPoints: 0, possiblePoints: 0, percentage: 0 },
    ];
    const grade = { numericGrade: 55, letterGrade: 'C+', gpaPoints: 2.4, isPassing: true, isFinal: false, assignments: scored, categoryGrades } as never;
    expect(rederivedLetters(grade, neb)).toEqual({
      letterGrade: 'C+', gpaPoints: 2.4, isPassing: true,
      categoryGrades: [{ ...categoryGrades[0], letterGrade: 'C+' }, categoryGrades[1]],
    });
  });

  it('nothing changes when the bands give the same result', () => {
    const grade = { numericGrade: 85, letterGrade: 'B', gpaPoints: 3, isPassing: true, isFinal: false, assignments: scored } as never;
    expect(rederivedLetters(grade, legacy)).toBeUndefined();
  });
});

describe('policy writes queue the re-derivation (ACAD-4.B06)', () => {
  const ctx = { tenantId: 'tenant-1', userId: 'u1', jwtToken: 'jwt', email: '' } as RequestContext;
  const policy = (o: object = {}) => ({
    tenantId: 'tenant-1', entityKey: 'GRADEPOLICY#school-1#p1', entityType: 'GRADEPOLICY', policyId: 'p1', schoolId: 'school-1', policyName: 'Standard',
    gpaScale: '4.0', letterGrades: LEGACY_INTEGER_POLICY.letterGrades, categoryWeights: [{ categoryId: 'c', categoryName: 'C', weight: 100 }],
    roundingRule: 'nearest', minimumPassingGrade: 60, isDefault: true, isActive: true, version: 3, ...o,
  });

  function build(stored = policy()) {
    const db = {
      transactions: [] as unknown[][],
      updates: 0,
      async getClient() { return {}; },
      getTableName: () => 'academics',
      async getItem() { return stored; },
      async putItem() { return undefined; },
      async updateItem() { this.updates++; return stored; },
      async transactWrite(_c: unknown, items: unknown[]) { this.transactions.push(items); },
      async queryGSI() { return { items: [], hasMore: false }; },
    };
    const service = new GradingPolicyService(db as never, new Proxy({}, { get: () => async () => undefined }) as never);
    return { db, service };
  }
  const queued = (items: unknown[] = []) => items.filter((i) => (i as { Put?: { Item?: { kind?: string } } }).Put?.Item?.kind === REDERIVE_GRADE_LETTERS);
  const setMode = (mode?: string) => {
    if (mode) process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadRederiveLetters: mode } });
    else delete process.env.CORE_FLAGS_JSON;
  };
  afterEach(() => setMode());

  it('off: a band change on the default policy is written as today, with nothing queued', async () => {
    const { db, service } = build();
    await service.updateGradingPolicy('p1', 'school-1', { letterGrades: NEB_POLICY.letterGrades } as never, ctx);
    expect(db.updates).toBe(1);
    expect(db.transactions).toHaveLength(0);
  });

  it.each(['warn', 'enforce'])('%s: a band change on the default policy commits the policy and the queued item together', async (mode) => {
    setMode(mode);
    const { db, service } = build();
    await service.updateGradingPolicy('p1', 'school-1', { minimumPassingGrade: 35 } as never, ctx);
    expect(db.updates).toBe(0);
    expect(db.transactions).toHaveLength(1);
    expect(db.transactions[0]).toHaveLength(2);
    expect(queued(db.transactions[0])[0]).toMatchObject({ Put: { Item: { kind: REDERIVE_GRADE_LETTERS, payload: { schoolId: 'school-1', policyId: 'p1' } } } });
  });

  it('enforce: a name change, a rounding change, or a band change on a policy that is not the default, queues nothing', async () => {
    setMode('enforce');
    const named = build();
    await named.service.updateGradingPolicy('p1', 'school-1', { policyName: 'Renamed' } as never, ctx);
    expect(named.db.transactions).toHaveLength(0);
    // Letters are re-derived from the stored numeric grade, so a rounding change alone has nothing to re-derive (ACAD-REVIEW-40).
    const rounded = build();
    await rounded.service.updateGradingPolicy('p1', 'school-1', { roundingRule: 'down' } as never, ctx);
    expect(rounded.db.transactions).toHaveLength(0);
    const other = build(policy({ isDefault: false }));
    await other.service.updateGradingPolicy('p1', 'school-1', { letterGrades: NEB_POLICY.letterGrades } as never, ctx);
    expect(other.db.transactions).toHaveLength(0);
  });

  it('enforce: making a policy the default queues it in the default-switch transaction', async () => {
    setMode('enforce');
    const { db, service } = build(policy({ isDefault: false }));
    await service.updateGradingPolicy('p1', 'school-1', { isDefault: true } as never, ctx);
    expect(db.transactions).toHaveLength(1);
    expect(queued(db.transactions[0])).toHaveLength(1);
  });

  it('enforce: creating a default policy queues it with the create; a non-default one does not', async () => {
    setMode('enforce');
    const body = {
      schoolId: 'school-1', policyName: 'NEB', gpaScale: '4.0', letterGrades: NEB_POLICY.letterGrades,
      categoryWeights: [{ categoryId: 'c', categoryName: 'C', weight: 100 }], roundingRule: 'nearest', minimumPassingGrade: 35,
    };
    const made = build();
    await made.service.createGradingPolicy({ ...body, isDefault: true } as never, ctx);
    expect(queued(made.db.transactions[0])).toHaveLength(1);
    const plain = build();
    await plain.service.createGradingPolicy({ ...body, isDefault: false } as never, ctx);
    expect(plain.db.transactions).toHaveLength(0);
  });
});
