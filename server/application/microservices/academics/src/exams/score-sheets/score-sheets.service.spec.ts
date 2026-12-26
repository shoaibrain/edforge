import { ScoreSheetsService } from './score-sheets.service';
/**
 * #2380 — score sheets end to end on an in-memory table: the lifecycle with
 * who and when, the role table on the service, version conflicts, change
 * requests and mark history. Behind acadScoreSheets.
 */
import { ConflictException, ForbiddenException, NotFoundException, BadRequestException } from '@nestjs/common';
import { EXAM, FakeTable, MATH, S, SCI, SEC_A, SEC_B, build, ctx, enrollmentOf, flags, seedSchool, users, type Actor } from './__tests__/score-sheets.test-kit';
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

const ref = (over: Record<string, unknown> = {}) => ({ examCourseId: MATH, sectionId: SEC_A, part: 'whole', expectedVersion: 0, ...over });
const enter = (actor: Actor, studentId: string, rawScore: number, examCourseId = MATH, extra: Record<string, unknown> = {}) =>
  svc.scores.recordScore(EXAM, S, { examCourseId, enrollmentId: enrollmentOf(studentId), rawScore, ...extra } as any, ctx(actor));
const fillA = async () => { await enter('teacherA', 'stu-1', 70); await enter('teacherA', 'stu-2', 45); };
const errorOf = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { return e as ConflictException; }
  throw new Error('expected a refusal');
};

describe('#2380 flag off', () => {
  it('every route is 404 SCORE_SHEETS_DISABLED', async () => {
    flags(false);
    for (const call of [
      () => svc.sheets.list(EXAM, S, ctx('vp')),
      () => svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('teacherA')),
      () => svc.sheets.listChangeRequests(EXAM, S, ctx('vp')),
      () => svc.sheets.history(EXAM, S, 'any', ctx('vp')),
    ]) {
      const err = await errorOf(call());
      expect(err).toBeInstanceOf(NotFoundException);
      expect(err.getResponse()).toMatchObject({ code: 'SCORE_SHEETS_DISABLED' });
    }
  });
});

describe('#2380 list', () => {
  it('a school leader sees every classroom x part, and the unassigned students', async () => {
    const out = await svc.sheets.list(EXAM, S, ctx('vp'));
    const keys = out.items.map((i) => `${i.examCourseId}/${i.sectionId}/${i.part}`).sort();
    expect(keys).toEqual([
      `${MATH}/${SEC_A}/whole`, `${MATH}/${SEC_B}/whole`, `${MATH}/unassigned/whole`,
      `${SCI}/sec-sci-a/practical`, `${SCI}/sec-sci-a/theory`, `${SCI}/sec-sci-b/practical`, `${SCI}/sec-sci-b/theory`, `${SCI}/unassigned/practical`, `${SCI}/unassigned/theory`,
    ].sort());
    const a = out.items.find((i) => i.sectionId === SEC_A)!;
    expect(a).toMatchObject({ state: 'entering', version: 0, progress: { students: 2, entered: 0, notTaking: 0, missing: 2 }, history: [] });
    expect(out.examStatus).toBe('in_progress');
  });

  it('a teacher sees only their own classrooms of each paper', async () => {
    const out = await svc.sheets.list(EXAM, S, ctx('teacherA'));
    expect([...new Set(out.items.map((i) => i.sectionId))].sort()).toEqual([SEC_A, 'sec-sci-a']);
    expect(out.items.find((i) => i.sectionId === SEC_A)!.allowed).toEqual(['edit', 'submit']);
  });

  it('counts a missing mark as missing (absent), a zero as entered', async () => {
    await enter('teacherA', 'stu-1', 0);
    const a = (await svc.sheets.list(EXAM, S, ctx('vp'), MATH)).items.find((i) => i.sectionId === SEC_A)!;
    expect(a.progress).toEqual({ students: 2, entered: 1, notTaking: 0, missing: 1 });
  });

  it('counts a split paper per component', async () => {
    await enter('teacherA', 'stu-1', 40, SCI, { componentScores: { theory: 40 } });
    const items = (await svc.sheets.list(EXAM, S, ctx('vp'), SCI)).items.filter((i) => i.sectionId === 'sec-sci-a');
    expect(Object.fromEntries(items.map((i) => [i.part, i.progress.entered]))).toEqual({ theory: 1, practical: 0 });
    expect(items.find((i) => i.part === 'theory')!.partLabel).toBe('Theory');
  });
});

describe('names on the sheet list', () => {
  it('names the classroom teachers, who submitted and who checked; leaves out what has no name', async () => {
    const section = table.get(`SECTION#${S}#${SEC_A}`)!;
    table.seed({ ...section, primaryTeacherId: 't-1', primaryTeacherName: 'Elena Cooper' });
    const key = { examCourseId: MATH, sectionId: SEC_A, part: 'whole' };
    await svc.sheets.transition(EXAM, S, 'submit', { ...key, expectedVersion: 0, acknowledgeMissing: true }, ctx('teacherA'));
    await svc.sheets.transition(EXAM, S, 'check', { ...key, expectedVersion: 1 }, ctx('vp'));

    const { items } = await svc.sheets.list(EXAM, S, ctx('vp'), MATH);
    const a = items.find((i) => i.sectionId === SEC_A)!;
    expect(a).toMatchObject({ teachers: [{ staffId: 't-1', name: 'Elena Cooper' }], submittedByName: `User ${users.teacherA}`, checkedByName: `User ${users.vp}` });
    const b = items.find((i) => i.sectionId === SEC_B)!;
    expect(b).not.toHaveProperty('teachers');
    expect(b).not.toHaveProperty('submittedByName');
  });

  it('names co-teachers through identity and leaves other classroom staff out', async () => {
    const section = table.get(`SECTION#${S}#${SEC_A}`)!;
    table.seed({
      ...section, primaryTeacherId: 't-1', primaryTeacherName: 'Elena Cooper',
      staff: [
        { staffId: 't-1', classroomPosition: 'TeacherOfRecord' },
        { staffId: 't-2', classroomPosition: 'AssistantTeacher' },
        { staffId: 't-3', classroomPosition: 'SubstituteTeacher' },
      ],
    });
    const { items } = await svc.sheets.list(EXAM, S, ctx('vp'), MATH);
    expect(items.find((i) => i.sectionId === SEC_A)!.teachers).toEqual([
      { staffId: 't-1', name: 'Elena Cooper' }, { staffId: 't-2', name: 'Staff t-2' },
    ]);
  });
});

describe('#2380 lifecycle: entering -> submitted -> checked -> locked, with who and when', () => {
  it('runs the whole way and records each step', async () => {
    await fillA();
    const submitted = await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('teacherA'));
    expect(submitted).toMatchObject({ state: 'submitted', version: 1, submittedBy: users.teacherA });
    const checked = await svc.sheets.transition(EXAM, S, 'check', ref({ expectedVersion: 1 }), ctx('vp'));
    expect(checked).toMatchObject({ state: 'checked', version: 2, checkedBy: users.vp, submittedBy: users.teacherA });
    const locked = await svc.sheets.transition(EXAM, S, 'lock', ref({ expectedVersion: 2 }), ctx('principal'));
    expect(locked).toMatchObject({ state: 'locked', version: 3, lockedBy: users.principal, allowed: [] });
    expect(locked.history.map((h) => [h.action, h.from, h.to, h.by])).toEqual([
      ['submit', 'entering', 'submitted', users.teacherA],
      ['check', 'submitted', 'checked', users.vp],
      ['lock', 'checked', 'locked', users.principal],
    ]);
    expect(locked.history.every((h) => !!h.at)).toBe(true);
  });

  it('writes an audit row with each transition', async () => {
    await fillA();
    await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('teacherA'));
    const audit = table.all('AUDIT#ACAD#').find((r) => r.action === 'SCORE_SHEET_SUBMIT');
    expect(audit).toMatchObject({ changedBy: users.teacherA, before: { state: 'entering' }, after: { state: 'submitted' } });
  });

  it('a checker returns a submitted sheet with a note, and it opens again', async () => {
    await fillA();
    await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('teacherA'));
    await expect(svc.sheets.transition(EXAM, S, 'return', ref({ expectedVersion: 1 }), ctx('vp'))).rejects.toBeInstanceOf(BadRequestException);
    const back = await svc.sheets.transition(EXAM, S, 'return', ref({ expectedVersion: 1, note: 'Check roll 2' }), ctx('vp'));
    expect(back).toMatchObject({ state: 'entering', returnedBy: users.vp, returnNote: 'Check roll 2' });
    await expect(enter('teacherA', 'stu-2', 46, MATH, { expectedVersion: 1 })).resolves.toMatchObject({ rawScore: 46, version: 2 });
  });

  it.each([
    ['entering', 'check'], ['entering', 'lock'], ['entering', 'return'],
  ] as const)('a %s sheet refuses %s (409 SCORE_SHEET_INVALID_TRANSITION)', async (_state, action) => {
    const err = await errorOf(svc.sheets.transition(EXAM, S, action, ref({ note: 'n' }), ctx('admin')));
    expect(err.getResponse()).toMatchObject({ code: 'SCORE_SHEET_INVALID_TRANSITION', meta: { state: 'entering', allowed: ['submit'] } });
  });

  it('a checked sheet cannot be returned; a locked one cannot move', async () => {
    await fillA();
    await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('teacherA'));
    await svc.sheets.transition(EXAM, S, 'check', ref({ expectedVersion: 1 }), ctx('vp'));
    expect((await errorOf(svc.sheets.transition(EXAM, S, 'return', ref({ expectedVersion: 2, note: 'n' }), ctx('vp')))).getResponse()).toMatchObject({ code: 'SCORE_SHEET_INVALID_TRANSITION' });
    await svc.sheets.transition(EXAM, S, 'lock', ref({ expectedVersion: 2 }), ctx('admin'));
    for (const action of ['submit', 'return', 'check', 'lock'] as const) {
      expect((await errorOf(svc.sheets.transition(EXAM, S, action, ref({ expectedVersion: 3, note: 'n' }), ctx('admin')))).getResponse()).toMatchObject({ code: 'SCORE_SHEET_INVALID_TRANSITION', meta: { state: 'locked', allowed: [] } });
    }
  });

  it('submitting with marks missing needs acknowledging; they stay missing, not zero', async () => {
    await enter('teacherA', 'stu-1', 70);
    expect((await errorOf(svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('teacherA')))).getResponse()).toMatchObject({ code: 'SCORE_SHEET_MARKS_MISSING', meta: { missing: 1 } });
    const out = await svc.sheets.transition(EXAM, S, 'submit', ref({ acknowledgeMissing: true }), ctx('teacherA'));
    expect(out.history[0].missing).toBe(1);
    expect(out.progress).toMatchObject({ entered: 1, missing: 1 });
    expect(table.all(`EXAM_SCORE#${EXAM}#`)).toHaveLength(1);
  });

  it('refuses an unknown part and a classroom of another course', async () => {
    expect(await errorOf(svc.sheets.transition(EXAM, S, 'submit', ref({ part: 'theory' }), ctx('admin')))).toBeInstanceOf(BadRequestException);
    expect(await errorOf(svc.sheets.transition(EXAM, S, 'submit', ref({ sectionId: 'sec-sci-a' }), ctx('admin')))).toBeInstanceOf(NotFoundException);
  });

  it('a draft exam has no sheets', async () => {
    table.seed({ ...table.get(`EXAM#${S}#${EXAM}`), status: 'draft' });
    expect((await errorOf(svc.sheets.list(EXAM, S, ctx('vp')))).getResponse()).toMatchObject({ code: 'EXAM_NOT_SCHEDULED' });
  });
});

describe('#2380 roles on the service', () => {
  const advance = async (to: 'submitted' | 'checked') => {
    await fillA();
    await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('teacherA'));
    if (to === 'checked') await svc.sheets.transition(EXAM, S, 'check', ref({ expectedVersion: 1 }), ctx('vp'));
  };

  it.each([
    ['teacherA', true], ['teacherB', false], ['vp', true], ['principal', true], ['admin', true], ['accountant', false], ['parent', false],
  ] as const)('submit classroom A by %s: %s', async (actor, ok) => {
    await fillA();
    const p = svc.sheets.transition(EXAM, S, 'submit', ref(), ctx(actor));
    if (ok) await expect(p).resolves.toMatchObject({ state: 'submitted' });
    else expect((await errorOf(p))).toBeInstanceOf(ForbiddenException);
  });

  it.each([
    ['teacherA', false], ['vp', true], ['principal', true], ['admin', true], ['accountant', false],
  ] as const)('check by %s: %s', async (actor, ok) => {
    await advance('submitted');
    const p = svc.sheets.transition(EXAM, S, 'check', ref({ expectedVersion: 1 }), ctx(actor));
    if (ok) await expect(p).resolves.toMatchObject({ state: 'checked' });
    else expect(await errorOf(p)).toBeInstanceOf(ForbiddenException);
  });

  it.each([
    ['teacherA', false], ['vp', false], ['principal', true], ['admin', true], ['accountant', false],
  ] as const)('lock by %s: %s', async (actor, ok) => {
    await advance('checked');
    const p = svc.sheets.transition(EXAM, S, 'lock', ref({ expectedVersion: 2 }), ctx(actor));
    if (ok) await expect(p).resolves.toMatchObject({ state: 'locked' });
    else expect(await errorOf(p)).toBeInstanceOf(ForbiddenException);
  });

  it('the unassigned sheet is a school leader\'s: a teacher cannot submit it', async () => {
    const p = svc.sheets.transition(EXAM, S, 'submit', ref({ sectionId: 'unassigned', acknowledgeMissing: true }), ctx('teacherA'));
    expect(await errorOf(p)).toBeInstanceOf(ForbiddenException);
    await expect(svc.sheets.transition(EXAM, S, 'submit', ref({ sectionId: 'unassigned', acknowledgeMissing: true }), ctx('vp'))).resolves.toMatchObject({ state: 'submitted' });
  });
});

describe('#2380 four eyes: whoever submitted a sheet does not check or return it', () => {
  it('a vice principal who submitted is refused check and return (403 SCORE_SHEET_SELF_CHECK); another vice principal checks', async () => {
    await fillA();
    await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('vp'));
    for (const action of ['check', 'return'] as const) {
      const err = await errorOf(svc.sheets.transition(EXAM, S, action, ref({ expectedVersion: 1, note: 'n' }), ctx('vp')));
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err.getResponse()).toMatchObject({ errorCode: 'SCORE_SHEET_SELF_CHECK', code: 'SCORE_SHEET_SELF_CHECK', meta: { action, submittedBy: users.vp } });
    }
    expect(table.get(ScoreSheetKeys.sheet(EXAM, MATH, SEC_A, 'whole'))).toMatchObject({ state: 'submitted', version: 1 });
    await expect(svc.sheets.transition(EXAM, S, 'check', ref({ expectedVersion: 1 }), ctx('vp2'))).resolves.toMatchObject({ state: 'checked', checkedBy: users.vp2, submittedBy: users.vp });
  });

  it('a different vice principal may return it', async () => {
    await fillA();
    await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('vp'));
    await expect(svc.sheets.transition(EXAM, S, 'return', ref({ expectedVersion: 1, note: 'Roll 2' }), ctx('vp2'))).resolves.toMatchObject({ state: 'entering', returnedBy: users.vp2 });
  });

  it('holds the principal and the admin to it too', async () => {
    await fillA();
    await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('principal'));
    expect((await errorOf(svc.sheets.transition(EXAM, S, 'check', ref({ expectedVersion: 1 }), ctx('principal')))).getResponse()).toMatchObject({ code: 'SCORE_SHEET_SELF_CHECK' });
    await expect(svc.sheets.transition(EXAM, S, 'check', ref({ expectedVersion: 1 }), ctx('admin'))).resolves.toMatchObject({ state: 'checked' });
  });

  it('a sheet re-submitted after a return compares against the latest submitter', async () => {
    await fillA();
    await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('vp'));
    await svc.sheets.transition(EXAM, S, 'return', ref({ expectedVersion: 1, note: 'Roll 2' }), ctx('vp2'));
    await svc.sheets.transition(EXAM, S, 'submit', ref({ expectedVersion: 2 }), ctx('vp2'));
    expect((await errorOf(svc.sheets.transition(EXAM, S, 'check', ref({ expectedVersion: 3 }), ctx('vp2')))).getResponse()).toMatchObject({ code: 'SCORE_SHEET_SELF_CHECK', meta: { submittedBy: users.vp2 } });
    await expect(svc.sheets.transition(EXAM, S, 'check', ref({ expectedVersion: 3 }), ctx('vp'))).resolves.toMatchObject({ state: 'checked', checkedBy: users.vp, submittedBy: users.vp2 });
  });

  it('the sheet list does not offer check or return to the submitter', async () => {
    await fillA();
    await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('vp'));
    const allowedFor = async (actor: Actor) => (await svc.sheets.list(EXAM, S, ctx(actor), MATH)).items.find((i) => i.sectionId === SEC_A)!.allowed;
    expect(await allowedFor('vp')).toEqual([]);
    expect((await allowedFor('vp2')).sort()).toEqual(['check', 'return']);
  });
});

describe('#2380 sheet version conflicts', () => {
  it('a stale expectedVersion is 409 with the current version and who moved it', async () => {
    await fillA();
    await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('teacherA'));
    const err = await errorOf(svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('vp')));
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'SCORE_SHEET_VERSION_CONFLICT', meta: { expectedVersion: 0, currentVersion: 1, state: 'submitted', updatedBy: users.teacherA } });
  });

  it('two checkers at once: the second loses the race with a 409, never a silent overwrite', async () => {
    await fillA();
    await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('teacherA'));
    const key = ScoreSheetKeys.sheet(EXAM, MATH, SEC_A, 'whole');
    // vp2 reads version 1 and writes; just before it commits, vp checks first.
    table.beforeCommit = () => {
      table.beforeCommit = undefined;
      table.seed({ ...table.get(key), state: 'checked', version: 2, updatedBy: users.vp, checkedBy: users.vp });
    };
    const err = await errorOf(svc.sheets.transition(EXAM, S, 'check', ref({ expectedVersion: 1 }), ctx('vp2')));
    expect(err.getResponse()).toMatchObject({ code: 'SCORE_SHEET_VERSION_CONFLICT', meta: { currentVersion: 2, updatedBy: users.vp } });
    expect(table.get(key)!.checkedBy).toBe(users.vp);
  });
});

describe('#2380 change requests after checking', () => {
  const checked = async () => {
    await fillA();
    await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('teacherA'));
    await svc.sheets.transition(EXAM, S, 'check', ref({ expectedVersion: 1 }), ctx('vp'));
  };
  const scoreOf = (studentId: string) => table.all(`EXAM_SCORE#${EXAM}#`).find((r) => r.studentId === studentId && r.examCourseId === MATH)!;
  const ask = (actor: Actor, studentId: string, rawScore: number, expectedVersion?: number) => svc.sheets.createChangeRequest(EXAM, S, {
    examCourseId: MATH, enrollmentId: enrollmentOf(studentId), rawScore, reason: 'Totalled wrong', ...(expectedVersion !== undefined && { expectedVersion }),
  }, ctx(actor));

  it('a direct edit of a checked sheet is refused and points to a change request', async () => {
    await checked();
    const err = await errorOf(svc.scores.recordScore(EXAM, S, { examCourseId: MATH, enrollmentId: enrollmentOf('stu-2'), rawScore: 50, expectedVersion: 1 } as any, ctx('teacherA')));
    expect(err.getResponse()).toMatchObject({ code: 'SCORE_SHEET_NOT_OPEN', meta: { state: 'checked', changeRequestRequired: true } });
  });

  it('request -> approve applies the mark with its source and history; the sheet stays checked', async () => {
    await checked();
    const req = await ask('teacherA', 'stu-2', 50, 1);
    expect(req).toMatchObject({ status: 'pending', current: { rawScore: 45, version: 1 }, proposed: { rawScore: 50 }, sectionIds: [SEC_A], parts: ['whole'] });
    const out = await svc.sheets.decideChangeRequest(EXAM, S, req.requestId, 'approve', { expectedVersion: 1 }, ctx('vp'));
    expect(out).toMatchObject({ status: 'approved', decidedBy: users.vp, version: 2 });
    expect(scoreOf('stu-2')).toMatchObject({ rawScore: 50, version: 2, source: 'change_request', updatedBy: users.vp });
    const history = await svc.sheets.history(EXAM, S, scoreOf('stu-2').examScoreId, ctx('vp'));
    expect(history.items.map((h) => [h.version, h.action, h.rawScore, h.source])).toEqual([
      [1, 'recorded', 45, 'typed'],
      [2, 'change_approved', 50, 'change_request'],
    ]);
    expect(history.items[1].changeRequestId).toBe(req.requestId);
    const sheet = (await svc.sheets.list(EXAM, S, ctx('vp'), MATH)).items.find((i) => i.sectionId === SEC_A)!;
    expect(sheet).toMatchObject({ state: 'checked', version: 2, pendingChangeRequests: 0 });
  });

  it('reject needs a note and leaves the mark', async () => {
    await checked();
    const req = await ask('teacherA', 'stu-2', 50, 1);
    expect(await errorOf(svc.sheets.decideChangeRequest(EXAM, S, req.requestId, 'reject', { expectedVersion: 1 }, ctx('vp')))).toBeInstanceOf(BadRequestException);
    await expect(svc.sheets.decideChangeRequest(EXAM, S, req.requestId, 'reject', { expectedVersion: 1, note: 'Marks are right' }, ctx('vp'))).resolves.toMatchObject({ status: 'rejected', decisionNote: 'Marks are right' });
    expect(scoreOf('stu-2').rawScore).toBe(45);
  });

  it('can be asked only on a checked sheet', async () => {
    await fillA();
    expect((await errorOf(ask('teacherA', 'stu-2', 50, 1))).getResponse()).toMatchObject({ code: 'SCORE_CHANGE_SHEET_NOT_CHECKED' });
    await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('teacherA'));
    expect((await errorOf(ask('teacherA', 'stu-2', 50, 1))).getResponse()).toMatchObject({ code: 'SCORE_CHANGE_SHEET_NOT_CHECKED', meta: { sheets: [{ state: 'submitted' }] } });
  });

  it('a stale score version on asking is 409 SCORE_VERSION_CONFLICT', async () => {
    await checked();
    expect((await errorOf(ask('teacherA', 'stu-2', 50))).getResponse()).toMatchObject({ code: 'SCORE_VERSION_CONFLICT', meta: { currentVersion: 1 } });
  });

  it('one pending request per mark', async () => {
    await checked();
    await ask('teacherA', 'stu-2', 50, 1);
    expect((await errorOf(ask('vp', 'stu-2', 51, 1))).getResponse()).toMatchObject({ code: 'SCORE_CHANGE_REQUEST_PENDING' });
  });

  it('roles: a teacher of another classroom cannot ask; a teacher cannot decide; nobody decides their own request', async () => {
    await checked();
    expect(await errorOf(ask('teacherB', 'stu-2', 50, 1))).toBeInstanceOf(ForbiddenException);
    const req = await ask('vp', 'stu-2', 50, 1);
    expect(await errorOf(svc.sheets.decideChangeRequest(EXAM, S, req.requestId, 'approve', { expectedVersion: 1 }, ctx('teacherA')))).toBeInstanceOf(ForbiddenException);
    expect((await errorOf(svc.sheets.decideChangeRequest(EXAM, S, req.requestId, 'approve', { expectedVersion: 1 }, ctx('vp')))).getResponse()).toMatchObject({ code: 'SCORE_CHANGE_SELF_DECISION' });
    await expect(svc.sheets.decideChangeRequest(EXAM, S, req.requestId, 'approve', { expectedVersion: 1 }, ctx('principal'))).resolves.toMatchObject({ status: 'approved' });
  });

  it('the tenant admin decides their own request, recorded as done without a second person', async () => {
    await checked();
    const req = await ask('admin', 'stu-2', 50, 1);
    await expect(svc.sheets.decideChangeRequest(EXAM, S, req.requestId, 'approve', { expectedVersion: 1 }, ctx('admin'))).resolves.toMatchObject({ status: 'approved', decidedBy: users.admin });
    expect(table.get(ScoreSheetKeys.change(EXAM, req.requestId))).toMatchObject({ noSecondPerson: true });
    expect(table.all('AUDIT#ACAD#').find((r) => r.action === 'SCORE_CHANGE_APPROVED')).toMatchObject({ after: { noSecondPerson: true } });
  });

  it('a decided request cannot be decided again', async () => {
    await checked();
    const req = await ask('teacherA', 'stu-2', 50, 1);
    await svc.sheets.decideChangeRequest(EXAM, S, req.requestId, 'approve', { expectedVersion: 1 }, ctx('vp'));
    expect((await errorOf(svc.sheets.decideChangeRequest(EXAM, S, req.requestId, 'reject', { expectedVersion: 2, note: 'n' }, ctx('principal')))).getResponse()).toMatchObject({ code: 'SCORE_CHANGE_REQUEST_DECIDED', meta: { status: 'approved', decidedBy: users.vp } });
  });

  it('approving after the mark changed is 409, and nothing is written', async () => {
    await checked();
    const req = await ask('teacherA', 'stu-2', 50, 1);
    table.seed({ ...scoreOf('stu-2'), rawScore: 44, version: 2, updatedBy: users.admin });
    const err = await errorOf(svc.sheets.decideChangeRequest(EXAM, S, req.requestId, 'approve', { expectedVersion: 1 }, ctx('vp')));
    expect(err.getResponse()).toMatchObject({ code: 'SCORE_VERSION_CONFLICT', meta: { currentVersion: 2, updatedBy: users.admin } });
    expect(scoreOf('stu-2').rawScore).toBe(44);
    expect(table.get(ScoreSheetKeys.change(EXAM, req.requestId))!.status).toBe('pending');
  });

  it('locking waits for pending requests; a locked sheet takes no request', async () => {
    await checked();
    const req = await ask('teacherA', 'stu-2', 50, 1);
    expect((await errorOf(svc.sheets.transition(EXAM, S, 'lock', ref({ expectedVersion: 2 }), ctx('principal')))).getResponse()).toMatchObject({ code: 'SCORE_SHEET_CHANGE_REQUESTS_PENDING', meta: { requestIds: [req.requestId] } });
    await svc.sheets.decideChangeRequest(EXAM, S, req.requestId, 'reject', { expectedVersion: 1, note: 'n' }, ctx('vp'));
    await svc.sheets.transition(EXAM, S, 'lock', ref({ expectedVersion: 2 }), ctx('principal'));
    expect((await errorOf(ask('teacherA', 'stu-2', 50, 1))).getResponse()).toMatchObject({ code: 'SCORE_CHANGE_SHEET_NOT_CHECKED', meta: { sheets: [{ state: 'locked' }] } });
  });

  it('a request on a closed exam is refused (marks there are immutable)', async () => {
    await checked();
    table.seed({ ...table.get(`EXAM#${S}#${EXAM}`), status: 'closed' });
    expect((await errorOf(ask('teacherA', 'stu-2', 50, 1))).getResponse()).toMatchObject({ errorCode: 'EXAM_LOCKED' });
  });

  it('a teacher lists only requests on their own classrooms', async () => {
    await checked();
    await ask('teacherA', 'stu-2', 50, 1);
    expect((await svc.sheets.listChangeRequests(EXAM, S, ctx('teacherA'))).items).toEqual([
      expect.objectContaining({ requestedByName: `User ${users.teacherA}` }),
    ]);
    expect((await svc.sheets.listChangeRequests(EXAM, S, ctx('teacherB'))).items).toHaveLength(0);
    expect((await svc.sheets.listChangeRequests(EXAM, S, ctx('vp'), { status: 'approved' })).items).toHaveLength(0);
  });
});

describe('#2380 history', () => {
  it('keeps every version of a mark with who and its source, and a deletion', async () => {
    const first = await enter('teacherA', 'stu-1', 30, MATH, { source: 'imported' });
    await svc.scores.updateScore(EXAM, first.examScoreId, S, { rawScore: 33, expectedVersion: 1 } as any, ctx('vp'));
    await svc.scores.deleteScore(EXAM, first.examScoreId, S, ctx('vp'), 2);
    const out = await svc.sheets.history(EXAM, S, first.examScoreId, ctx('admin'));
    expect(out.items.map((h) => [h.version, h.action, h.rawScore, h.isActive, h.source, h.changedBy])).toEqual([
      [1, 'recorded', 30, true, 'imported', users.teacherA],
      [2, 'updated', 33, true, 'typed', users.vp],
      [3, 'deleted', 33, false, 'typed', users.vp],
    ]);
  });

  it('a mark written before history shows as it stands', async () => {
    flags(false);
    const first = await enter('teacherA', 'stu-1', 30);
    flags(true);
    const out = await svc.sheets.history(EXAM, S, first.examScoreId, ctx('vp'));
    expect(out.items).toEqual([expect.objectContaining({ version: 1, action: 'before_history', rawScore: 30 })]);
  });

  it('a teacher reads history only for their own students', async () => {
    const first = await enter('teacherA', 'stu-1', 30);
    expect(await errorOf(svc.sheets.history(EXAM, S, first.examScoreId, ctx('teacherB')))).toBeInstanceOf(ForbiddenException);
    await expect(svc.sheets.history(EXAM, S, first.examScoreId, ctx('teacherA'))).resolves.toBeDefined();
  });
});

describe('a paper\'s teachers are those on the school\'s day', () => {
  afterEach(() => jest.useRealTimers());

  it('counts a teacher who starts today in Nepal, while UTC still says yesterday', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-15T19:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    const section = { entityType: 'SECTION', sectionId: 'sec', courseId: 'c', academicYearId: 'y', staff: [{ staffId: 'new', classroomPosition: 'TeacherOfRecord', beginDate: '2026-12-16' }] };
    const ddb = { queryGSI: jest.fn(async (_c: unknown, _i: string, _p: string, sk: string) => ({ items: sk.startsWith('SECTION#') ? [section] : [] })) };
    const service = Object.create(ScoreSheetsService.prototype);
    Object.assign(service, {
      dynamoDb: ddb,
      identityClient: { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') },
      gsi: async () => [],
    });
    service.gsi = async (_c: unknown, _i: string, _p: string, sk: string) => (sk.startsWith('SECTION#') ? [section] : []);
    const out = await service.paperSections({}, { tenantId: 't' }, 's', 'y', new Set(['c']));
    expect(out.get('c')[0].teachers).toEqual([{ staffId: 'new' }]);
  });
});

describe('a course that spans more grades than the exam', () => {
  const setExamGrades = () => table.seed({ ...table.get(`EXAM#${S}#${EXAM}`)!, entityKey: `EXAM#${S}#${EXAM}`, gradeLevels: ['5'] });
  const toGrade6 = (studentId: string) => table.seed({ ...table.get(`ENROLLMENT#${S}#${enrollmentOf(studentId)}`)!, entityKey: `ENROLLMENT#${S}#${enrollmentOf(studentId)}`, gradeLevel: '6' });
  const sheetsOfMath = async () => (await svc.sheets.list(EXAM, S, ctx('vp'), MATH)).items.map((i) => i.sectionId);

  it('leaves out a classroom that holds only other grades', async () => {
    setExamGrades();
    toGrade6('stu-3');
    expect(await sheetsOfMath()).not.toContain(SEC_B);
    expect(await sheetsOfMath()).toContain(SEC_A);
  });

  it('counts only the exam\'s grades in a mixed classroom', async () => {
    setExamGrades();
    toGrade6('stu-2');
    const { items } = await svc.sheets.list(EXAM, S, ctx('vp'), MATH);
    expect(items.find((i) => i.sectionId === SEC_A)!.progress).toMatchObject({ students: 1 });
  });

  it('sends a mixed classroom without asking about the other grade, with the list\'s counts', async () => {
    setExamGrades();
    toGrade6('stu-2');
    await enter('teacherA', 'stu-1', 70);
    const sent = await svc.sheets.transition(EXAM, S, 'submit', ref(), ctx('teacherA'));
    const { items } = await svc.sheets.list(EXAM, S, ctx('vp'), MATH);
    expect(sent.progress).toMatchObject({ students: 1, missing: 0 });
    expect(sent.progress).toEqual(items.find((i) => i.sectionId === SEC_A)!.progress);
  });

  it('keeps every classroom when the exam names no grade', async () => {
    toGrade6('stu-3');
    expect(await sheetsOfMath()).toContain(SEC_B);
  });
});
