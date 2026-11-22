/// <reference types="node" />
/**
 * Academics Core Wave 1 — QA A3: the behaviour that changed on existing
 * routes with every flag off (PR #1523 §2c,
 * `docs/academics-core/wave-1-flags-off-changes.md` items 1, 2, 3 and 6).
 * `npm run smoke:academics-wave1-behaviour`.
 *
 *   results   Result cards for exams closed after the deploy. Two QA grading
 *             policies (A 90–100, B 80–89, C 40–79, E below; one `nearest`, one
 *             `up`) are made the school's default in turn; for each, a fresh
 *             exam scoped to an isolated grade (`gradeLevels`) gets one exam
 *             course of a fresh course (grade codes from `enabledGradeLevels`),
 *             scores 89.5, 79.99 and 89.991 (`examCourseId` on each) and is
 *             closed. The cards the result batch writes are compared with the
 *             shared-types oracle (`letterBandFor`, `roundPercent`). A score of
 *             101 is refused at entry (SCORE_EXCEEDS_MAX), so the >100 case is
 *             not reachable through the API. One card issued before the run is
 *             read before and after and must be byte-identical. The school's
 *             default policy is restored at the end. Needs --allow-default-policy-switch.
 *   exits     Withdraw, transfer and no-show: each one write with one audit row;
 *             a concurrent second exit of the same student is refused (409
 *             ENROLLMENT_CHANGED / STUDENT_CHANGED, or 400 once the first
 *             committed) and exactly one exit row is written; a missing student is 404.
 *   identity  Parallel "make current" (two fresh far-future years, inside
 *             --year-window <start>..<end> when given, else in the first free
 *             gaps from five years ahead to 2034-03-01), "make default"
 *             (two fresh bell schedules) and default-calendar claims (two fresh
 *             calendars of a fresh year) end with exactly one holder, and the
 *             lists show no lock row. The school's current year and default bell
 *             schedule are restored at the end.
 *   overview  One fresh classroom's row of GET /academics/grades/overview against a
 *             local recomputation from its grades.
 *
 *   export EDFORGE_API_BASE=… EDFORGE_JWT=<TenantAdmin id token>   # never committed
 *   npm run smoke:academics-wave1-behaviour -- --school <id> --year <id> --term <id> \
 *     --other-school <id> --confirm-tenant <tenant name> --environment prod \
 *     --allow-default-policy-switch [--only results,exits,identity,overview] \
 *     [--teacher <staffId>] [--grade <code>] [--exam-grade <code>] [--allow-shared-grade] \
 *     [--snapshot-card <cardId> --snapshot-enrollment <enrollmentId>] [--wait-ms 300000] \
 *     [--year-window <YYYY-MM-DD>..<YYYY-MM-DD>] \
 *     [--report <path outside the repo>]
 * Exit 1 when any check fails, 2 on a usage error.
 */
import { randomUUID } from 'crypto';
import {
  academicYearBody,
  batchEnrollBody,
  bellScheduleBody,
  bulkGradesBody,
  bulkScoresBody,
  calendarBody,
  calendarDefaultPatch,
  closeBody,
  examBody,
  examCourseBody,
  examTransitionBody,
  expectedCard,
  gradingPolicyBody,
  gradingPolicyPatch,
  isolatedGrade,
  judgeCard,
  freshYearWindows,
  noShowBody,
  QA_LETTER_GRADES,
  QA_OVER_MAX_SCORE,
  QA_RAW_SCORES,
  qaLabel,
  transferBody,
  withdrawBody,
} from './lib/academics-contracts';
import { digestOf, flagOf, hasFlag, itemsOf, ok, pollUntil, statusText, type ApiResult } from './lib/qa-harness';
import {
  admitStudents,
  area,
  auditCount,
  expectAudit,
  expectOverviewMatches,
  finish,
  freshClassrooms,
  setup,
  targetHas,
  teacherId,
  type Admitted,
  type Ctx,
} from './lib/wave1-run';

const AREAS = ['results', 'exits', 'identity', 'overview'] as const;
type Area = (typeof AREAS)[number];

const isQaName = (name?: string) => !!name && /w1qa/i.test(name);

async function yearEnrollments(ctx: Ctx): Promise<Array<{ gradeLevel?: string; studentName?: string }>> {
  const out: Array<{ gradeLevel?: string; studentName?: string }> = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const res = await ctx.api.get<{ items: Array<{ gradeLevel?: string; studentName?: string }>; lastEvaluatedKey?: string; hasMore?: boolean }>(
      `/academics/schools/${ctx.schoolId}/years/${ctx.yearId}/enrollments`, { limit: 100, cursor },
    );
    if (!ok(res) || !res.body) throw new Error('The year enrollments could not be read');
    out.push(...res.body.items);
    if (!res.body.hasMore || !res.body.lastEvaluatedKey) break;
    cursor = res.body.lastEvaluatedKey;
  }
  return out;
}

async function snapshotCard(ctx: Ctx): Promise<{ read: () => Promise<ApiResult>; label: string } | undefined> {
  let cardId = flagOf(ctx.argv, 'snapshot-card');
  let enrollmentId = flagOf(ctx.argv, 'snapshot-enrollment');
  if (!cardId || !enrollmentId) {
    const list = await ctx.api.get('/academics/result-cards', { schoolId: ctx.schoolId, limit: 20 });
    const card = itemsOf<{ cardId: string; enrollmentId: string; createdAt: string }>(list.body).find((c) => c.createdAt < ctx.since);
    if (!card) return undefined;
    cardId = card.cardId;
    enrollmentId = card.enrollmentId;
  }
  const path = `/academics/result-cards/${cardId}`;
  return { read: () => ctx.api.get(path, { enrollmentId }), label: 'GET /academics/result-cards/{cardId}' };
}

async function results(ctx: Ctx, teacher: string): Promise<void> {
  const { api, r, schoolId, yearId } = ctx;
  if (!ctx.termId) return r.skip('result cards', 'no --term');
  if (!hasFlag(ctx.argv, 'allow-default-policy-switch')) {
    return r.skip('result cards', 'needs --allow-default-policy-switch: the batch uses the school default policy, which the run switches and restores');
  }
  const termId = ctx.termId;
  const snapshot = await snapshotCard(ctx);
  const before = snapshot ? await snapshot.read() : undefined;
  if (!snapshot) r.skip('a card issued before the run stays byte-identical', 'the school has no result card yet');
  else r.status(`${snapshot.label}: a card issued before the run (before)`, before!, 200);

  const enrolled = await yearEnrollments(ctx);
  const others = enrolled.filter((e) => !isQaName(e.studentName)).map((e) => e.gradeLevel);
  const asked = flagOf(ctx.argv, 'exam-grade');
  const grade = asked ?? isolatedGrade(ctx.enabledGradeLevels, others);
  const shared = !!grade && others.includes(grade);
  if (!grade || (shared && !hasFlag(ctx.argv, 'allow-shared-grade'))) {
    r.record('an exam grade with no other student, so the batch writes QA cards only', 'fail',
      grade ? 'the grade has other students; pass --allow-shared-grade to write their cards too' : 'every enabled grade has students');
    return;
  }
  r.record('an exam grade for the QA students', 'pass', shared ? 'shared with other students (--allow-shared-grade)' : 'no other student at that grade');

  const original = itemsOf<{ policyId: string; isDefault: boolean; isActive?: boolean }>((await api.get('/academics/grading-policies', { schoolId })).body)
    .find((p) => p.isDefault && p.isActive !== false);
  r.expect('the school default policy is read before the switch', !!original);
  if (!original) return;

  const examGradeCtx = { ...ctx, grade };
  const rooms = await freshClassrooms(examGradeCtx, teacher, 0, 'R');
  const students = await admitStudents(examGradeCtx, QA_RAW_SCORES.length, grade, 40);
  if (!rooms || students.length !== QA_RAW_SCORES.length) return;
  const pattern = await api.get<{ examPattern: string[] }>('/academics/exams/exam-pattern');
  const examType = pattern.body?.examPattern?.[0] ?? 'unit_test';
  const created: string[] = [];
  try {
    for (const rule of ['nearest', 'up'] as const) {
      const policy = await api.post<{ policyId: string }>('/academics/grading-policies',
        gradingPolicyBody({ schoolId, policyName: `${qaLabel(ctx.runId)} ${rule}`, roundingRule: rule, isDefault: true }));
      r.status(`POST /academics/grading-policies (${rule}, made default)`, policy, [200, 201]);
      if (!ok(policy) || !policy.body) continue;
      created.push(policy.body.policyId);
      const exam = await api.post<{ examId: string }>('/academics/exams', examBody({
        schoolId, academicYearId: yearId, termId, examType, gradeLevels: [grade], name: `${qaLabel(ctx.runId)} ${rule}`, date: ctx.entryDate,
      }));
      r.status(`POST /academics/exams with gradeLevels (${rule})`, exam, [200, 201]);
      if (!ok(exam) || !exam.body) continue;
      const examId = exam.body.examId;
      const ec = await api.post<{ examCourseId: string }>(`/academics/exams/${examId}/courses`, examCourseBody({ schoolId, courseId: rooms.courseId }));
      r.status('POST /academics/exams/{id}/courses (course grades from enabledGradeLevels)', ec, [200, 201]);
      if (!ok(ec) || !ec.body) continue;
      for (const target of ['scheduled', 'in_progress'] as const) {
        r.status(`PATCH /academics/exams/{id}/status → ${target}`, await api.patch(`/academics/exams/${examId}/status`, examTransitionBody(target), { schoolId }), 200);
      }
      const examCourseId = ec.body.examCourseId;
      r.status('a score above maxMarks is refused', await api.post(`/academics/exams/${examId}/scores/bulk`,
        bulkScoresBody(randomUUID(), [{ examCourseId, enrollmentId: students[0].enrollmentId, rawScore: QA_OVER_MAX_SCORE }]), { schoolId }), 400, 'SCORE_EXCEEDS_MAX');
      const scores = await api.post<{ totalCreated: number }>(`/academics/exams/${examId}/scores/bulk`,
        bulkScoresBody(randomUUID(), students.map((s, i) => ({ examCourseId, enrollmentId: s.enrollmentId, rawScore: QA_RAW_SCORES[i] }))), { schoolId });
      r.expect('POST /academics/exams/{id}/scores/bulk with examCourseId', ok(scores) && scores.body?.totalCreated === students.length, `${statusText(scores)}, created ${scores.body?.totalCreated}`);
      r.status('PATCH /academics/exams/{id}/status → closed', await api.patch(`/academics/exams/${examId}/status`, examTransitionBody('closed'), { schoolId }), 200);

      const want = new Set(students.map((s) => s.enrollmentId));
      const { value: cards, met } = await pollUntil(async () => itemsOf<any>((await api.get('/academics/result-cards', { schoolId, examId, limit: 100 })).body)
        .filter((c) => want.has(c.enrollmentId)), (cs) => cs.length >= want.size, Number(flagOf(ctx.argv, 'wait-ms') ?? 300_000), 10_000);
      r.expect(`the result batch wrote a card per QA student (${rule})`, met && cards.length === want.size, `cards ${cards.length} of ${want.size}`);
      const verdicts = students.map((s, i) => {
        const card = cards.find((c) => c.enrollmentId === s.enrollmentId);
        const expected = expectedCard(QA_RAW_SCORES[i], 100, { letterGrades: QA_LETTER_GRADES, roundingRule: rule });
        const nearest = expectedCard(QA_RAW_SCORES[i], 100, { letterGrades: QA_LETTER_GRADES, roundingRule: 'nearest' });
        const subject = judgeCard({ letter: card?.courseScores?.[0]?.grade, percentage: card?.percentage }, expected, nearest);
        const overall = judgeCard({ letter: card?.overallGrade, percentage: card?.percentage }, expected, nearest);
        return { score: QA_RAW_SCORES[i], expected, card: card ? `${card.courseScores?.[0]?.grade}/${card.overallGrade} ${card.percentage}` : 'none', subject, overall };
      });
      for (const v of verdicts) {
        r.expect(`card for ${v.score}/100 under ${rule}: subject and overall letter, percentage`, v.subject === 'match' && v.overall === 'match',
          `expected ${v.expected.letter} ${v.expected.percentage}; card ${v.card}${v.subject === 'rounding-rule-ignored' ? '; follows nearest: the policy rounding rule was not applied' : ''}`);
      }
    }
  } finally {
    r.status('restore the school default policy', await api.patch(`/academics/grading-policies/${original.policyId}`, gradingPolicyPatch({ isDefault: true }), { schoolId }), 200);
    for (const id of created) r.status('deactivate the QA policy', await api.patch(`/academics/grading-policies/${id}`, gradingPolicyPatch({ isActive: false }), { schoolId }), 200);
    if (snapshot && before && ok(before)) {
      const after = await snapshot.read();
      r.expect('a card issued before the run is byte-identical after it', ok(after) && digestOf(after.body) === digestOf(before.body), statusText(after));
    }
    await withdrawAll(ctx, students);
    await api.delete(`/academics/courses/${rooms.courseId}`, { schoolId });
  }
}

async function withdrawAll(ctx: Ctx, students: Admitted[]): Promise<void> {
  let n = 0;
  for (const s of students) {
    const res = await ctx.api.post(`/academics/schools/${ctx.schoolId}/years/${ctx.yearId}/students/${s.studentId}/withdraw`, withdrawBody(ctx.entryDate, ctx.runId));
    if (ok(res)) n++;
  }
  ctx.r.record('cleanup: withdraw the QA students', 'pass', `withdrawn ${n} of ${students.length}`);
}

async function exits(ctx: Ctx): Promise<void> {
  const { api, r, schoolId, yearId } = ctx;
  const enrollmentPath = (school: string, studentId: string) => `/academics/schools/${school}/years/${yearId}/students/${studentId}/enrollment`;
  const exit = (kind: 'withdraw' | 'transfer' | 'no-show', studentId: string) => {
    const base = `/academics/schools/${schoolId}/years/${yearId}/students/${studentId}`;
    if (kind === 'withdraw') return api.post(`${base}/withdraw`, withdrawBody(ctx.entryDate, ctx.runId));
    if (kind === 'transfer') return api.post(`${base}/transfer`, transferBody(ctx.otherSchoolId!, ctx.entryDate, ctx.runId));
    return api.post(`${base}/no-show`, noShowBody(ctx.runId));
  };
  const actionOf = { withdraw: 'STUDENT_WITHDRAWN', transfer: 'STUDENT_TRANSFERRED_OUT', 'no-show': 'STUDENT_NO_SHOW' } as const;
  const kinds = ctx.otherSchoolId ? (['withdraw', 'transfer', 'no-show'] as const) : (['withdraw', 'no-show'] as const);
  if (!ctx.otherSchoolId) r.skip('transfer', 'no --other-school (the destination school)');
  const students = await admitStudents(ctx, kinds.length * 2, ctx.grade, 60);
  if (students.length !== kinds.length * 2) return;

  for (const [i, kind] of kinds.entries()) {
    const s = students[i].studentId;
    const res = await exit(kind, s);
    r.status(`POST …/students/{id}/${kind}`, res, [200, 201]);
    const enr = await api.get<{ status: string; exitWithdrawDate?: string }>(enrollmentPath(schoolId, s));
    r.expect(`read-back (${kind}): the year enrollment has ended`, ok(enr) && enr.body?.status !== 'enrolled' && !!enr.body?.exitWithdrawDate, `${statusText(enr)} ${enr.body?.status ?? ''}`);
    if (kind === 'withdraw') {
      const st = await api.get<{ status: string }>(`/academics/students/${s}`, { schoolId });
      r.expect('read-back (withdraw): the student row moved in the same write', st.body?.status === 'withdrawn', `${statusText(st)} ${st.body?.status ?? ''}`);
    }
    if (kind === 'transfer') {
      const dest = await api.get<{ status: string }>(enrollmentPath(ctx.otherSchoolId!, s));
      r.expect('read-back (transfer): the destination enrollment was opened in the same write', ok(dest) && dest.body?.status === 'enrolled', statusText(dest));
    }
    await expectAudit(ctx, actionOf[kind], targetHas(s), 1);
  }

  for (const [i, kind] of kinds.entries()) {
    const s = students[kinds.length + i].studentId;
    const both = await Promise.all([exit('withdraw', s), exit(kind, s)]);
    const won = both.filter(ok).length;
    const lost = both.find((x) => !ok(x));
    r.expect(`concurrent withdraw and ${kind} of one student: exactly one succeeds`, won === 1, both.map(statusText).join(', '));
    r.expect(`the other is refused (409 ENROLLMENT_CHANGED / STUDENT_CHANGED, or 400 after the first committed)`,
      !!lost && (lost.status === 409 ? ['ENROLLMENT_CHANGED', 'STUDENT_CHANGED', 'VERSION_CONFLICT'].includes(lost.code ?? '') : lost.status === 400), lost ? statusText(lost) : 'none');
    const rows = (await Promise.all(Object.values(actionOf).map((a) => auditCount(ctx, a, targetHas(s))))).reduce<number>((n, c) => n + (c ?? 0), 0);
    r.expect('exactly one exit audit row for the student', rows === 1, `rows ${rows}`);
  }

  const missing = randomUUID();
  for (const kind of kinds) r.status(`POST …/students/{id}/${kind} for a missing student`, await exit(kind, missing), 404);
  r.skip('the STUDENT row version bump', 'the student response carries no version; covered by the integration suite');
  if (ctx.otherSchoolId) {
    const transferred = students[1].studentId;
    await api.post(`/academics/schools/${ctx.otherSchoolId}/years/${yearId}/students/${transferred}/withdraw`, withdrawBody(ctx.entryDate, ctx.runId));
  }
}

type Holder = { isCurrent?: boolean; isDefault?: boolean; yearId?: string; calendarId?: string; bellScheduleId?: string; academicYearId?: string; entityType?: string };

async function identity(ctx: Ctx): Promise<void> {
  const { api, r, schoolId } = ctx;
  const listYears = async () => itemsOf<Holder & { startDate: string; endDate: string }>((await api.get(`/schools/${schoolId}/academic-years`, { limit: 100 })).body);
  const years = await listYears();
  const original = years.filter((y) => y.isCurrent);
  r.expect('the school has exactly one current year before the run', original.length === 1, `current ${original.length}`);
  const [w1, w2] = freshYearWindows(years, `${new Date().getUTCFullYear() + 5}-01-01`, flagOf(ctx.argv, 'year-window'));
  const made: string[] = [];
  for (const [i, w] of [w1, w2].entries()) {
    const y = await api.post<{ yearId: string }>(`/schools/${schoolId}/academic-years`, academicYearBody(`W1QA${ctx.runId}-${i + 1}`, w));
    r.status(`POST /schools/{s}/academic-years (fresh far-future year ${i + 1})`, y, [200, 201]);
    if (ok(y) && y.body) made.push(y.body.yearId);
  }
  if (made.length !== 2 || original.length !== 1) return;
  try {
    const claims = await Promise.all([...made, ...made].map((id) => api.put(`/schools/${schoolId}/academic-years/${id}/set-current`)));
    r.expect('parallel PUT …/academic-years/{id}/set-current: each succeeds or is told to retry', claims.every((c) => ok(c) || (c.status === 409 && c.code === 'SINGLE_HOLDER_CONTENDED')), claims.map(statusText).join(', '));
    const after = await listYears();
    const holders = after.filter((y) => y.isCurrent);
    r.expect('exactly one current year after the parallel claims', holders.length === 1 && made.includes(holders[0].yearId!), `current ${holders.length}`);
    r.expect('the year list shows no lock row', after.every((y) => !!y.yearId && y.entityType !== 'SINGLE_HOLDER'), `rows ${after.length}`);

    const cals: string[] = [];
    for (const i of [1, 2]) {
      const c = await api.post<{ calendarId: string }>(`/schools/${schoolId}/calendars`, calendarBody(made[0], `W1QA-${ctx.runId}-${i}`));
      r.status(`POST /schools/{s}/calendars (fresh calendar ${i} of the fresh year)`, c, [200, 201]);
      if (ok(c) && c.body) cals.push(c.body.calendarId);
    }
    if (cals.length === 2) {
      const calClaims = await Promise.all([...cals, ...cals].map((id) => api.patch(`/schools/${schoolId}/calendars/${id}`, calendarDefaultPatch())));
      r.expect('parallel PATCH …/calendars/{id} { isDefault: true }: each succeeds or is told to retry', calClaims.every((c) => ok(c) || (c.status === 409 && c.code === 'SINGLE_HOLDER_CONTENDED')), calClaims.map(statusText).join(', '));
      const list = itemsOf<Holder>((await api.get(`/schools/${schoolId}/calendars`)).body);
      const defaults = list.filter((c) => c.academicYearId === made[0] && c.isDefault);
      r.expect('exactly one default calendar for the year', defaults.length === 1, `defaults ${defaults.length}`);
      r.expect('the calendar list shows no lock row', list.every((c) => !!c.calendarId && c.entityType !== 'SINGLE_HOLDER'), `rows ${list.length}`);
    }
  } finally {
    r.status('restore the school\'s current year', await api.put(`/schools/${schoolId}/academic-years/${original[0].yearId}/set-current`), 200);
    const restored = (await listYears()).filter((y) => y.isCurrent);
    r.expect('the original year is the one current year again', restored.length === 1 && restored[0].yearId === original[0].yearId, `current ${restored.length}`);
  }

  const listBells = async () => itemsOf<Holder>((await api.get(`/schools/${schoolId}/bell-schedules`)).body);
  const bellsBefore = (await listBells()).filter((b) => b.isDefault);
  const bells: string[] = [];
  for (const i of [1, 2]) {
    const b = await api.post<{ bellScheduleId: string }>(`/schools/${schoolId}/bell-schedules`, bellScheduleBody(`${qaLabel(ctx.runId)} bells ${i}`, ctx.entryDate));
    r.status(`POST /schools/{s}/bell-schedules (fresh schedule ${i})`, b, [200, 201]);
    if (ok(b) && b.body) bells.push(b.body.bellScheduleId);
  }
  if (bells.length !== 2) return;
  try {
    const claims = await Promise.all([...bells, ...bells].map((id) => api.post(`/schools/${schoolId}/bell-schedules/${id}/set-default`)));
    r.expect('parallel POST …/bell-schedules/{id}/set-default: each succeeds or is told to retry', claims.every((c) => ok(c) || (c.status === 409 && c.code === 'SINGLE_HOLDER_CONTENDED')), claims.map(statusText).join(', '));
    const list = await listBells();
    const defaults = list.filter((b) => b.isDefault);
    r.expect('exactly one default bell schedule', defaults.length === 1 && bells.includes(defaults[0].bellScheduleId!), `defaults ${defaults.length}`);
    r.expect('the bell-schedule list shows no lock row', list.every((b) => !!b.bellScheduleId && b.entityType !== 'SINGLE_HOLDER'), `rows ${list.length}`);
  } finally {
    if (bellsBefore.length === 1) {
      r.status('restore the school\'s default bell schedule', await api.post(`/schools/${schoolId}/bell-schedules/${bellsBefore[0].bellScheduleId}/set-default`), [200, 201]);
    } else r.skip('restore the school\'s default bell schedule', `the school had ${bellsBefore.length} default schedules before the run`);
    for (const id of bells) r.status('DELETE /schools/{s}/bell-schedules/{id} (QA schedule)', await api.delete(`/schools/${schoolId}/bell-schedules/${id}`), [200, 204]);
  }
}

async function overview(ctx: Ctx, teacher: string): Promise<void> {
  const { api, r, schoolId } = ctx;
  if (!ctx.termId) return r.skip('grade overview', 'no --term');
  const termId = ctx.termId;
  const rooms = await freshClassrooms(ctx, teacher, 1, 'O');
  const students = rooms ? await admitStudents(ctx, 6, ctx.grade, 80) : [];
  if (!rooms || students.length !== 6) return;
  const sectionId = rooms.sectionIds[0];
  try {
    const ids = students.map((s) => s.studentId);
    const enroll = await api.post(`/academics/sections/${sectionId}/students/batch`, batchEnrollBody(ids), { schoolId });
    r.status('setup: enroll the QA students', enroll, 200);
    const common = { schoolId, sectionId, courseId: rooms.courseId, termId, academicYearId: ctx.yearId, teacherId: teacher };
    const marks = [[92, 47], [81, 44], [77.5, 30], [64, 25], [38, 12], [12, 5]];
    for (const [j, possible] of [100, 50].entries()) {
      const rec = await api.post('/academics/grades/record/bulk', bulkGradesBody({
        ...common, assignmentId: `w1qa-${ctx.runId.toLowerCase()}-o${j}`, assignmentName: `${qaLabel(ctx.runId)} O${j}`, possiblePoints: possible,
        marks: ids.map((studentId, i) => ({ studentId, earnedPoints: marks[i][j] })),
      }));
      r.status(`setup: mark assessment ${j + 1} (POST /academics/grades/record/bulk)`, rec, [200, 201]);
    }
    await expectOverviewMatches(ctx, 'one fresh classroom', { sectionId, courseId: rooms.courseId, termId }, Number(flagOf(ctx.argv, 'wait-ms') ?? 150_000));
  } finally {
    await api.post(`/academics/sections/${sectionId}/close`, closeBody(ctx.runId), { schoolId });
    await api.delete(`/academics/sections/${sectionId}`, { schoolId });
    await api.delete(`/academics/courses/${rooms.courseId}`, { schoolId });
    await withdrawAll(ctx, students);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const ctx = await setup(argv, { script: 'smoke:academics-wave1-behaviour', required: ['school', 'year', 'confirm-tenant'] });
  const only = flagOf(argv, 'only')?.split(',') ?? [...AREAS];
  const run = (a: Area) => only.includes(a);
  const teacher = run('results') || run('overview') ? await teacherId(ctx) : undefined;
  if ((run('results') || run('overview')) && !teacher) ctx.r.record('a teacher for the QA classrooms', 'fail', 'no --teacher and no classroom to take one from');
  if (run('results') && teacher) await area(ctx, 'results', () => results(ctx, teacher));
  if (run('exits')) await area(ctx, 'exits', () => exits(ctx));
  if (run('identity')) await area(ctx, 'identity', () => identity(ctx));
  if (run('overview') && teacher) await area(ctx, 'overview', () => overview(ctx, teacher));
  finish(ctx, 'Academics Wave 1 changed behaviour (A3)', [
    'A score above maxMarks cannot be entered, so the card letter for more than 100% is covered by unit tests only.',
    'The STUDENT version bump on an exit is not in any response; the integration suite covers it.',
    'The fresh far-future years, calendars, exams, result cards and audit rows stay: they have no delete route.',
  ]);
}

if (require.main === module) {
  main().catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
  });
}
