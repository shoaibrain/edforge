/**
 * #1581 B27 / B10 / B1 — exam score reads by key condition, writes as an
 * upsert on (examCourseId, enrollmentId), soft delete, and the teacher's
 * reach (own course sections' students). DynamoDB Local coverage:
 * test/integration/exam-score-upsert.integration.spec.ts.
 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ExamScoresService, examScoreIdFor, newestExamScore } from './exam-scores.service';
import { bulkExamScoreSchema, createExamScoreSchema, updateExamScoreSchema } from '@aibrains/shared-types';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
const exam = { examId: 'x', schoolId: 's', status: 'in_progress', academicYearId: 'ay', termId: 'tm' };
const paper = { examCourseId: 'c', examId: 'x', schoolId: 's', courseId: 'course-1', maxMarks: 100 };
const other = { examCourseId: 'c2', examId: 'x', schoolId: 's', courseId: 'course-2', maxMarks: 100 };
const enrollment = { enrollmentId: 'e1', studentId: 'stu-1', academicYearId: 'ay' };
const row = (over: Record<string, unknown> = {}) => ({
  entityKey: 'EXAM_SCORE#x#old', examScoreId: 'old', examId: 'x', examCourseId: 'c', enrollmentId: 'e1', schoolId: 's',
  studentId: 'stu-1', rawScore: 10, status: 'entered', version: 1, updatedAt: '2026-01-01T00:00:00.000Z', ...over,
});

function make(opts: { rows?: any[]; scope?: any; score?: any } = {}) {
  const rows = opts.rows ?? [];
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      if (key.startsWith('EXAM_COURSE#')) return paper;
      if (key.startsWith('EXAM_SCORE#')) return opts.score;
      return exam;
    }),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string, op: string, ..._rest: unknown[]) => {
      if (sk === 'ENROLLMENT#ay#') return { items: [enrollment] };
      if (sk === 'course#') return { items: [paper, other] };
      if (sk.startsWith('exam-score#')) return { items: rows.filter((r) => (op === 'eq' ? `exam-score#x#${r.examCourseId}#${r.enrollmentId}` === sk : `exam-score#x#${r.examCourseId}#${r.enrollmentId}`.startsWith(sk))) };
      return { items: [] };
    }),
    putItem: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn(async (_c: unknown, _t: string, entityKey: string, ..._rest: any[]) => ({ ...row(), entityKey, rawScore: 42, version: 2 })),
    transactWrite: jest.fn().mockResolvedValue(undefined),
  };
  const events = new Proxy({}, { get: () => () => Promise.resolve() }) as any;
  const dataScope = { resolveScope: jest.fn().mockResolvedValue(opts.scope ?? { type: 'school', schoolId: 's' }) };
  return { svc: new ExamScoresService(ddb as any, events, dataScope as any), ddb };
}

const teacher = (courseId: string, studentIds: string[]) => ({ type: 'section', schoolId: 's', role: 'Teacher', sections: [{ sectionId: 'sec', courseId, studentIds }] });

beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadExamScoreEnrollment: 'off' } }); });
afterAll(() => { delete process.env.CORE_FLAGS_JSON; });

describe('B27 — list by key condition', () => {
  it('reads one paper by its sort-key prefix, with no paper filter after the limit', async () => {
    const { svc, ddb } = make({ rows: [row()] });
    const out = await svc.listScoresInSchool('x', 's', ctx, { examCourseId: 'c' }, 50);
    const call = ddb.queryGSI.mock.calls.find((c) => String(c[3]).startsWith('exam-score#'))!;
    expect(call[3]).toBe('exam-score#x#c#');
    expect(call[4]).toBe('begins_with');
    expect(String(call[5])).not.toContain('examCourseId');
    expect(out.items).toHaveLength(1);
  });

  it('reads one (paper, enrollment) by exact key', async () => {
    const { svc, ddb } = make({ rows: [row()] });
    await svc.listScoresInSchool('x', 's', ctx, { examCourseId: 'c', enrollmentId: 'e1' });
    const call = ddb.queryGSI.mock.calls.find((c) => String(c[3]).startsWith('exam-score#'))!;
    expect([call[3], call[4]]).toEqual(['exam-score#x#c#e1', 'eq']);
  });

  it('leaves soft-deleted rows out', async () => {
    const { svc, ddb } = make({ rows: [row()] });
    await svc.listScoresInSchool('x', 's', ctx, { examCourseId: 'c' });
    const call = ddb.queryGSI.mock.calls.find((c) => String(c[3]).startsWith('exam-score#'))!;
    expect(call[5]).toContain('isActive = :live');
  });

  it('a teacher sees only their own sections\' students on their own course', async () => {
    const { svc } = make({ rows: [row(), row({ examScoreId: 'b', studentId: 'stu-2', enrollmentId: 'e2' }), row({ examScoreId: 'z', examCourseId: 'c2' })], scope: teacher('course-1', ['stu-1']) });
    const out = await svc.listScoresInSchool('x', 's', ctx);
    expect(out.items.map((i) => i.examScoreId)).toEqual(['old']);
  });
});

describe('B10 — single write is an upsert', () => {
  it('a new pair is put with the deterministic id under attribute_not_exists', async () => {
    const { svc, ddb } = make();
    const out = await svc.recordScore('x', 's', { examCourseId: 'c', enrollmentId: 'e1', rawScore: 40 }, ctx);
    expect(out.examScoreId).toBe(examScoreIdFor('x', 'c', 'e1'));
    expect(ddb.putItem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ isActive: true }), 'attribute_not_exists(entityKey)');
  });

  it('an existing (legacy random-id) row is updated in place, never duplicated', async () => {
    const { svc, ddb } = make({ rows: [row()] });
    await svc.recordScore('x', 's', { examCourseId: 'c', enrollmentId: 'e1', rawScore: 42 }, ctx);
    expect(ddb.putItem).not.toHaveBeenCalled();
    expect(ddb.updateItem).toHaveBeenCalledWith(expect.anything(), 't', 'EXAM_SCORE#x#old', expect.stringContaining('rawScore = :rawScore'), expect.objectContaining({ ':rawScore': 42, ':currentVersion': 1 }), 'version = :currentVersion');
  });

  it('a concurrent create that already holds the id becomes an update', async () => {
    const { svc, ddb } = make({ score: row({ examScoreId: examScoreIdFor('x', 'c', 'e1'), entityKey: 'EXAM_SCORE#x#det' }) });
    ddb.putItem.mockRejectedValueOnce(Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' }));
    await svc.recordScore('x', 's', { examCourseId: 'c', enrollmentId: 'e1', rawScore: 42 }, ctx);
    expect(ddb.updateItem).toHaveBeenCalledWith(expect.anything(), 't', 'EXAM_SCORE#x#det', expect.any(String), expect.any(Object), 'version = :currentVersion');
  });

  it('a teacher outside the paper\'s course sections is refused', async () => {
    const { svc, ddb } = make({ scope: teacher('course-2', ['stu-1']) });
    await expect(svc.recordScore('x', 's', { examCourseId: 'c', enrollmentId: 'e1', rawScore: 1 }, ctx)).rejects.toBeInstanceOf(ForbiddenException);
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it('a paper of another school is not found', async () => {
    const { svc } = make();
    await expect(svc.recordScore('x', 'other-school', { examCourseId: 'c', enrollmentId: 'e1', rawScore: 1 }, ctx)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('B10 — bulk upsert', () => {
  it('updates the existing pair and creates the new one in one chunk', async () => {
    const { svc, ddb } = make({ rows: [row()] });
    const out = await svc.recordBulk('x', 's', {
      correlationId: 'k', scores: [{ examCourseId: 'c', enrollmentId: 'e1', rawScore: 5 }, { examCourseId: 'c2', enrollmentId: 'e1', rawScore: 6 }],
    } as any, ctx);
    const items = ddb.transactWrite.mock.calls[0][1];
    expect(items[0].Update.Key.entityKey).toBe('EXAM_SCORE#x#old');
    expect(items[1].Put.Item.examScoreId).toBe(examScoreIdFor('x', 'c2', 'e1'));
    expect(out).toMatchObject({ totalCreated: 1, totalUpdated: 1, totalFailed: 0 });
  });

  it('a pair repeated in one request is 400 before any write', async () => {
    const { svc, ddb } = make();
    const err = await svc.recordBulk('x', 's', {
      correlationId: 'k', scores: [{ examCourseId: 'c', enrollmentId: 'e1', rawScore: 5 }, { examCourseId: 'c', enrollmentId: 'e1', rawScore: 6 }],
    } as any, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ errorCode: 'EXAM_SCORE_DUPLICATE_IN_REQUEST' });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('a retry of the same correlationId and pairs is an idempotent skip', async () => {
    const { svc, ddb } = make({ rows: [row({ correlationId: 'k' })] });
    const out = await svc.recordBulk('x', 's', { correlationId: 'k', scores: [{ examCourseId: 'c', enrollmentId: 'e1', rawScore: 5 }] } as any, ctx);
    expect(out.alreadyProcessed).toBe(true);
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });
});

describe('B10 — PATCH and DELETE', () => {
  it('PATCH applies componentScores with the version condition', async () => {
    const { svc, ddb } = make({ score: row() });
    ddb.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => {
      if (key.startsWith('EXAM_COURSE#')) return { ...paper, components: [{ code: 'TH', fullMarks: 75, passMarks: 27 }, { code: 'PR', fullMarks: 25, passMarks: 9 }] };
      if (key.startsWith('EXAM_SCORE#')) return row();
      return exam;
    });
    await svc.updateScore('x', 'old', 's', { rawScore: 50, componentScores: { TH: 40, PR: 10 } }, ctx);
    expect(ddb.updateItem.mock.calls[0][3]).toContain('componentScores = :componentScores');
    expect(ddb.updateItem.mock.calls[0][4][':componentScores']).toEqual({ TH: 40, PR: 10 });
  });

  it('DELETE soft-deletes the row', async () => {
    const { svc, ddb } = make({ score: row() });
    await svc.deleteScore('x', 'old', 's', ctx);
    expect(ddb.updateItem.mock.calls[0][3]).toContain('isActive = :false');
    expect(ddb.updateItem.mock.calls[0][5]).toBe('version = :currentVersion');
  });

  it('DELETE refuses a locked score and a deleted one', async () => {
    await expect(make({ score: row({ status: 'locked' }) }).svc.deleteScore('x', 'old', 's', ctx)).rejects.toBeInstanceOf(ConflictException);
    await expect(make({ score: row({ isActive: false }) }).svc.deleteScore('x', 'old', 's', ctx)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('EXM-3 — not taking', () => {
  it('a new not-taking score is put with rawScore 0, no components and the flag', async () => {
    const { svc, ddb } = make();
    const out = await svc.recordScore('x', 's', { examCourseId: 'c', enrollmentId: 'e1', notTaking: true }, ctx);
    expect(ddb.putItem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ rawScore: 0, notTaking: true, componentScores: undefined }), 'attribute_not_exists(entityKey)');
    expect(out).toMatchObject({ rawScore: 0, notTaking: true });
  });

  it('marking an existing score not taking sets the flag and drops its components', async () => {
    const { svc, ddb } = make({ rows: [row({ componentScores: { TH: 5, PR: 5 } })] });
    await svc.recordScore('x', 's', { examCourseId: 'c', enrollmentId: 'e1', notTaking: true }, ctx);
    const [, , , expr, values] = ddb.updateItem.mock.calls[0];
    expect(expr).toContain('notTaking = :notTaking');
    expect(expr).toMatch(/REMOVE .*componentScores/);
    expect(values).toMatchObject({ ':rawScore': 0, ':notTaking': true });
  });

  it('PATCH with marks takes a not-taking score back; PATCH without marks to taken is 400', async () => {
    const { svc, ddb } = make({ score: row({ rawScore: 0, notTaking: true }) });
    await svc.updateScore('x', 'old', 's', { rawScore: 55 }, ctx);
    expect(ddb.updateItem.mock.calls[0][3]).toMatch(/REMOVE .*notTaking/);
    expect(ddb.updateItem.mock.calls[0][4][':rawScore']).toBe(55);
    const err = await make({ score: row({ rawScore: 0, notTaking: true }) }).svc.updateScore('x', 'old', 's', { notTaking: false } as any, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ errorCode: 'SCORE_REQUIRED' });
  });

  it('bulk writes a not-taking score without checking marks', async () => {
    const { svc, ddb } = make();
    await svc.recordBulk('x', 's', { correlationId: 'k', scores: [{ examCourseId: 'c', enrollmentId: 'e1', notTaking: true }] } as any, ctx);
    expect(ddb.transactWrite.mock.calls[0][1][0].Put.Item).toMatchObject({ rawScore: 0, notTaking: true });
  });

  it('the schemas want marks unless notTaking, and no marks with it', () => {
    const base = { examCourseId: '11111111-1111-4111-8111-111111111111', enrollmentId: '22222222-2222-4222-8222-222222222222' };
    expect(createExamScoreSchema.safeParse(base).success).toBe(false);
    expect(createExamScoreSchema.safeParse({ ...base, notTaking: true }).success).toBe(true);
    expect(createExamScoreSchema.safeParse({ ...base, notTaking: true, rawScore: 4 }).success).toBe(false);
    expect(createExamScoreSchema.safeParse({ ...base, rawScore: 4 }).success).toBe(true);
    expect(updateExamScoreSchema.safeParse({ notTaking: false }).success).toBe(false);
    expect(bulkExamScoreSchema.safeParse({ correlationId: '33333333-3333-4333-8333-333333333333', scores: [{ ...base, notTaking: true }] }).success).toBe(true);
  });
});

describe('newestExamScore', () => {
  it('keeps the newest row, then the highest version', () => {
    expect(newestExamScore([row({ examScoreId: 'a' }), row({ examScoreId: 'b', updatedAt: '2026-02-01T00:00:00.000Z' })])!.examScoreId).toBe('b');
    expect(newestExamScore([row({ examScoreId: 'a', version: 3 }), row({ examScoreId: 'b', version: 2 })])!.examScoreId).toBe('a');
  });
});

describe('a mark saved with the version read, score sheets off', () => {
  it('refuses a correction or a clear made on an old version, writing nothing', async () => {
    const { svc, ddb } = make({ score: row({ version: 3 }) });
    for (const save of [
      () => svc.updateScore('x', 'old', 's', { rawScore: 41, expectedVersion: 2 } as any, ctx),
      () => svc.deleteScore('x', 'old', 's', ctx, 2),
    ]) await expect(save()).rejects.toMatchObject({ response: { code: 'SCORE_VERSION_CONFLICT' } });
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });
});
