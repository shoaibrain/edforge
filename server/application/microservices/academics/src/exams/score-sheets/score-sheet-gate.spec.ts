/**
 * #2380 — mark writes under score sheets: a sheet that is not entering takes
 * no direct write, per classroom and per part; two people on one sheet get a
 * 409 naming who changed the mark; every write keeps its source and a
 * history row. With acadScoreSheets off nothing of this applies.
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { EXAM, FakeTable, MATH, S, SCI, SEC_A, build, ctx, enrollmentOf, flags, seedSchool, users } from './__tests__/score-sheets.test-kit';
import { ScoreSheetKeys } from './score-sheet.entity';

let table: FakeTable;
let svc: ReturnType<typeof build>;

beforeEach(() => {
  flags(true);
  table = new FakeTable();
  seedSchool(table);
  svc = build(table);
});
afterAll(() => { delete process.env.CORE_FLAGS_JSON; });

const errorOf = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { return e as ConflictException; }
  throw new Error('expected a refusal');
};
const record = (actor: Parameters<typeof ctx>[0], studentId: string, rawScore: number | undefined, extra: Record<string, unknown> = {}, examCourseId = MATH) =>
  svc.scores.recordScore(EXAM, S, { examCourseId, enrollmentId: enrollmentOf(studentId), ...(rawScore !== undefined && { rawScore }), ...extra } as any, ctx(actor));
const setSheet = (examCourseId: string, sectionId: string, part: string, state: string, version = 1) => table.seed({
  entityKey: ScoreSheetKeys.sheet(EXAM, examCourseId, sectionId, part), entityType: 'EXAM_SCORE_SHEET', examId: EXAM, schoolId: S,
  examCourseId, sectionId, part, state, version, history: [], updatedBy: users.vp, updatedAt: '2026-12-01T00:00:00.000Z',
});
const score = (studentId: string, examCourseId = MATH) => table.all(`EXAM_SCORE#${EXAM}#`).find((r) => r.studentId === studentId && r.examCourseId === examCourseId)!;

describe('#2380 flag off: today\'s behaviour', () => {
  beforeEach(() => flags(false));

  it('writes through any sheet state, without version, source or history', async () => {
    setSheet(MATH, SEC_A, 'whole', 'locked');
    const first = await record('teacherA', 'stu-1', 40);
    await svc.scores.recordScore(EXAM, S, { examCourseId: MATH, enrollmentId: enrollmentOf('stu-1'), rawScore: 41 } as any, ctx('vp'));
    await svc.scores.updateScore(EXAM, first.examScoreId, S, { rawScore: 42 } as any, ctx('vp'));
    expect(score('stu-1')).toMatchObject({ rawScore: 42, version: 3 });
    expect(score('stu-1').source).toBeUndefined();
    expect(first.source).toBeUndefined();
    expect(table.all('EXAM_SCORE_HISTORY#')).toHaveLength(0);
    expect(table.ddb.transactWrite).not.toHaveBeenCalled();
    expect(table.ddb.putItem).toHaveBeenCalledTimes(1);
  });

  it('bulk keeps chunks of 100 and writes no history', async () => {
    await svc.scores.recordBulk(EXAM, S, { correlationId: '00000000-0000-4000-8000-000000000001', scores: [{ examCourseId: MATH, enrollmentId: enrollmentOf('stu-1'), rawScore: 5 }] } as any, ctx('vp'));
    expect(table.ddb.transactWrite.mock.calls[0][1]).toHaveLength(1);
    expect(table.all('EXAM_SCORE_HISTORY#')).toHaveLength(0);
  });
});

describe('#2380 a sheet that is not entering takes no direct write', () => {
  it.each(['submitted', 'checked', 'locked'])('%s: refused for its classroom (409 SCORE_SHEET_NOT_OPEN), not for another', async (state) => {
    setSheet(MATH, SEC_A, 'whole', state);
    const err = await errorOf(record('teacherA', 'stu-1', 40));
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'SCORE_SHEET_NOT_OPEN', meta: { state, changeRequestRequired: state === 'checked', sheets: [{ sectionId: SEC_A, part: 'whole', state }] } });
    await expect(record('teacherB', 'stu-3', 40)).resolves.toMatchObject({ rawScore: 40 });
    expect(table.all(`EXAM_SCORE#${EXAM}#`)).toHaveLength(1);
  });

  it('locked marks are immutable: update, delete and bulk are refused too, for every role', async () => {
    const first = await record('teacherA', 'stu-1', 40);
    setSheet(MATH, SEC_A, 'whole', 'locked');
    for (const actor of ['teacherA', 'vp', 'principal', 'admin'] as const) {
      expect((await errorOf(svc.scores.updateScore(EXAM, first.examScoreId, S, { rawScore: 41, expectedVersion: 1 } as any, ctx(actor)))).getResponse()).toMatchObject({ code: 'SCORE_SHEET_NOT_OPEN' });
      expect((await errorOf(svc.scores.deleteScore(EXAM, first.examScoreId, S, ctx(actor), 1))).getResponse()).toMatchObject({ code: 'SCORE_SHEET_NOT_OPEN' });
      expect((await errorOf(svc.scores.recordBulk(EXAM, S, { correlationId: '00000000-0000-4000-8000-000000000002', scores: [{ examCourseId: MATH, enrollmentId: enrollmentOf('stu-1'), rawScore: 41, expectedVersion: 1 }] } as any, ctx(actor)))).getResponse()).toMatchObject({ code: 'SCORE_SHEET_NOT_OPEN' });
    }
    expect(score('stu-1')).toMatchObject({ rawScore: 40, version: 1 });
  });

  it('a student in no classroom of the course is on the unassigned sheet', async () => {
    setSheet(MATH, 'unassigned', 'whole', 'submitted');
    expect((await errorOf(record('vp', 'stu-9', 40))).getResponse()).toMatchObject({ meta: { sheets: [{ sectionId: 'unassigned' }] } });
    await expect(record('vp', 'stu-1', 40)).resolves.toBeDefined();
  });

  describe('a split paper is gated per part', () => {
    beforeEach(() => setSheet(SCI, 'sec-sci-a', 'theory', 'submitted'));

    it('the practical mark can still be entered while theory is sent for checking', async () => {
      flags(false);
      await record('teacherA', 'stu-1', 40, { componentScores: { theory: 40 } }, SCI);
      flags(true);
      await expect(record('teacherA', 'stu-1', 60, { componentScores: { theory: 40, practical: 20 }, expectedVersion: 1 }, SCI)).resolves.toMatchObject({ rawScore: 60 });
    });

    it('changing the theory mark is refused', async () => {
      flags(false);
      await record('teacherA', 'stu-1', 60, { componentScores: { theory: 40, practical: 20 } }, SCI);
      flags(true);
      const err = await errorOf(record('teacherA', 'stu-1', 61, { componentScores: { theory: 41, practical: 20 }, expectedVersion: 1 }, SCI));
      expect(err.getResponse()).toMatchObject({ code: 'SCORE_SHEET_NOT_OPEN', meta: { sheets: [{ part: 'theory', state: 'submitted' }] } });
    });

    it('a new mark touches every part, so it is refused', async () => {
      expect((await errorOf(record('teacherA', 'stu-1', 20, { componentScores: { theory: 0, practical: 20 } }, SCI))).getResponse()).toMatchObject({ code: 'SCORE_SHEET_NOT_OPEN' });
    });

    it('re-saving the grid unchanged passes while a part is still entering', async () => {
      flags(false);
      await record('teacherA', 'stu-1', 60, { componentScores: { theory: 40, practical: 20 } }, SCI);
      flags(true);
      await expect(record('teacherA', 'stu-1', 60, { componentScores: { theory: 40, practical: 20 }, expectedVersion: 1 }, SCI)).resolves.toBeDefined();
      setSheet(SCI, 'sec-sci-a', 'practical', 'submitted');
      await expect(errorOf(record('teacherA', 'stu-1', 60, { componentScores: { theory: 40, practical: 20 }, expectedVersion: 2 }, SCI))).resolves.toBeInstanceOf(ConflictException);
    });
  });
});

describe('#2380 two people on one sheet are told, not overwritten', () => {
  it('entering into a cell someone just filled is 409 naming them', async () => {
    await record('teacherA', 'stu-1', 40);
    const err = await errorOf(record('vp', 'stu-1', 55));
    expect(err.getResponse()).toMatchObject({ code: 'SCORE_VERSION_CONFLICT', meta: { expectedVersion: null, currentVersion: 1, updatedBy: users.teacherA, rawScore: 40 } });
    expect(score('stu-1').rawScore).toBe(40);
  });

  it('a stale version is 409; the current one writes', async () => {
    const first = await record('teacherA', 'stu-1', 40);
    await record('vp', 'stu-1', 41, { expectedVersion: 1 });
    expect((await errorOf(svc.scores.updateScore(EXAM, first.examScoreId, S, { rawScore: 50, expectedVersion: 1 } as any, ctx('teacherA')))).getResponse())
      .toMatchObject({ code: 'SCORE_VERSION_CONFLICT', meta: { currentVersion: 2, updatedBy: users.vp, rawScore: 41 } });
    await expect(svc.scores.updateScore(EXAM, first.examScoreId, S, { rawScore: 50, expectedVersion: 2 } as any, ctx('teacherA'))).resolves.toMatchObject({ rawScore: 50, version: 3 });
  });

  it('PATCH and DELETE need the version read', async () => {
    const first = await record('teacherA', 'stu-1', 40);
    expect(await errorOf(svc.scores.updateScore(EXAM, first.examScoreId, S, { rawScore: 50 } as any, ctx('teacherA')))).toBeInstanceOf(BadRequestException);
    expect(await errorOf(svc.scores.deleteScore(EXAM, first.examScoreId, S, ctx('teacherA')))).toBeInstanceOf(BadRequestException);
  });

  it('a write that loses the race at commit is 409 with the winner', async () => {
    const first = await record('teacherA', 'stu-1', 40);
    table.beforeCommit = () => {
      table.beforeCommit = undefined;
      table.seed({ ...score('stu-1'), rawScore: 44, version: 2, updatedBy: users.vp });
    };
    const err = await errorOf(svc.scores.updateScore(EXAM, first.examScoreId, S, { rawScore: 50, expectedVersion: 1 } as any, ctx('teacherA')));
    expect(err.getResponse()).toMatchObject({ code: 'SCORE_VERSION_CONFLICT', meta: { currentVersion: 2, updatedBy: users.vp, rawScore: 44 } });
    expect(score('stu-1').rawScore).toBe(44);
  });

  it('a concurrent first entry loses with a 409, never an overwrite', async () => {
    // The other writer's row lands between our read and our commit.
    const realPut = table.ddb.transactWrite.getMockImplementation()!;
    table.ddb.transactWrite.mockImplementationOnce(async (c: unknown, items: any[]) => {
      table.seed({ ...items[0].Put.Item, rawScore: 61, updatedBy: users.vp });
      return realPut(c, items);
    });
    const err = await errorOf(record('teacherA', 'stu-1', 40));
    expect(err.getResponse()).toMatchObject({ code: 'SCORE_VERSION_CONFLICT', meta: { currentVersion: 1, updatedBy: users.vp, rawScore: 61 } });
    expect(score('stu-1').rawScore).toBe(61);
  });

  it('bulk: every stale mark is listed and nothing is written', async () => {
    await record('teacherA', 'stu-1', 40);
    await record('teacherA', 'stu-2', 41);
    const err = await errorOf(svc.scores.recordBulk(EXAM, S, {
      correlationId: '00000000-0000-4000-8000-000000000003',
      scores: [
        { examCourseId: MATH, enrollmentId: enrollmentOf('stu-1'), rawScore: 50 },
        { examCourseId: MATH, enrollmentId: enrollmentOf('stu-2'), rawScore: 51, expectedVersion: 1 },
        { examCourseId: MATH, enrollmentId: enrollmentOf('stu-3'), rawScore: 52, expectedVersion: 4 },
      ],
    } as any, ctx('vp')));
    expect(err.getResponse()).toMatchObject({ code: 'SCORE_VERSION_CONFLICT', meta: { conflicts: [
      { enrollmentId: enrollmentOf('stu-1'), expectedVersion: null, currentVersion: 1, updatedBy: users.teacherA },
      { enrollmentId: enrollmentOf('stu-3'), expectedVersion: 4, currentVersion: null },
    ] } });
    expect(score('stu-2').rawScore).toBe(41);
  });

  it('bulk: a retry of the same correlation id is not a conflict with itself', async () => {
    const dto = { correlationId: '00000000-0000-4000-8000-000000000004', scores: [{ examCourseId: MATH, enrollmentId: enrollmentOf('stu-1'), rawScore: 50 }, { examCourseId: MATH, enrollmentId: enrollmentOf('stu-3'), rawScore: 52 }] };
    await svc.scores.recordBulk(EXAM, S, dto as any, ctx('vp'));
    await expect(svc.scores.recordBulk(EXAM, S, dto as any, ctx('vp'))).resolves.toMatchObject({ alreadyProcessed: true });
  });
});

describe('#2380 source and history on every write', () => {
  it('a single write is typed unless it says imported; each version has a history row', async () => {
    const first = await record('teacherA', 'stu-1', 40);
    expect(first.source).toBe('typed');
    await record('teacherA', 'stu-2', 41, { source: 'imported' });
    expect(score('stu-2').source).toBe('imported');
    expect(table.all(ScoreSheetKeys.historyPrefix(EXAM, first.examScoreId))).toEqual([expect.objectContaining({ scoreVersion: 1, action: 'recorded', rawScore: 40, source: 'typed', createdBy: users.teacherA })]);
  });

  it('bulk writes 50 marks per transaction, each with its history row, and the source given', async () => {
    const many = Array.from({ length: 120 }, (_, i) => `stu-x${i}`);
    for (const studentId of many) {
      table.seed({ entityKey: `ENROLLMENT#${S}#${enrollmentOf(studentId)}`, entityType: 'ENROLLMENT', enrollmentId: enrollmentOf(studentId), studentId, academicYearId: 'ay', status: 'active', gsi1pk: `TENANT#t#SCHOOL#${S}`, gsi1sk: `ENROLLMENT#ay#${studentId}` });
    }
    const out = await svc.scores.recordBulk(EXAM, S, {
      correlationId: '00000000-0000-4000-8000-000000000005', source: 'imported',
      scores: many.map((s, i) => ({ examCourseId: MATH, enrollmentId: enrollmentOf(s), rawScore: i % 100 })),
    } as any, ctx('admin'));
    expect(out).toMatchObject({ totalCreated: 120, totalFailed: 0 });
    expect(table.ddb.transactWrite.mock.calls.map((c) => c[1].length)).toEqual([100, 100, 40]);
    expect(table.all('EXAM_SCORE_HISTORY#')).toHaveLength(120);
    expect(table.all(`EXAM_SCORE#${EXAM}#`).every((r) => r.source === 'imported')).toBe(true);
  });

  it('a restored mark is recorded as restored', async () => {
    const first = await record('teacherA', 'stu-1', 40);
    await svc.scores.deleteScore(EXAM, first.examScoreId, S, ctx('teacherA'), 1);
    await record('teacherA', 'stu-1', 42);
    const actions = table.all(ScoreSheetKeys.historyPrefix(EXAM, first.examScoreId)).map((r) => [r.scoreVersion, r.action, r.isActive]);
    expect(actions).toEqual([[1, 'recorded', true], [2, 'deleted', false], [3, 'restored', true]]);
  });

  it('a sheet move never writes a mark', async () => {
    await record('teacherA', 'stu-1', 40);
    await record('teacherA', 'stu-2', 0, {});
    const before = table.all(`EXAM_SCORE#${EXAM}#`);
    await svc.sheets.transition(EXAM, S, 'submit', { examCourseId: MATH, sectionId: SEC_A, part: 'whole', expectedVersion: 0 }, ctx('teacherA'));
    await svc.sheets.transition(EXAM, S, 'check', { examCourseId: MATH, sectionId: SEC_A, part: 'whole', expectedVersion: 1 }, ctx('vp'));
    await svc.sheets.transition(EXAM, S, 'lock', { examCourseId: MATH, sectionId: SEC_A, part: 'whole', expectedVersion: 2 }, ctx('principal'));
    expect(table.all(`EXAM_SCORE#${EXAM}#`)).toEqual(before);
  });
});
