/// <reference types="node" />
/**
 * Academics Core Wave 1 — QA A2: every write route that is live with no flag
 * (PR #1523 §2b, `docs/academics-core/wave-1-flags-off-changes.md` item 4),
 * end to end on a FRESH course, two fresh classrooms and fresh students the
 * run creates in the test tenant. `npm run smoke:academics-wave1-writes`.
 *
 * Per route: the happy path, a read-back, the audit row (GET /academics/audit)
 * where the route writes one with every flag off, a replay or a concurrent
 * second call (409 or idempotent), a refusal for a Teacher or Accountant
 * token when one is given (403), and another school's id (403/404).
 *
 *   roster      POST sections/{id}/students/batch (30), POST …/students/{s}/move,
 *               then the rosters and GET sections/{id}/eligible-students
 *   grades      PATCH and DELETE grades/assessments/{id}, POST grades/unfinalize/bulk,
 *               each followed by GET grades/overview against a local recomputation
 *   attendance  DELETE section-attendance/{date}/{section}/{student}, then the
 *               monthly report's missing-classroom days
 *   lifecycle   POST sections/{id}/close and /reopen: close ends every membership;
 *               reopen reopens the classroom and the ended memberships stay ended
 *               (ACAD-3.B06) until the students are enrolled again
 *   admissions  POST schools/{s}/years/{y}/admissions, withdraw, POST …/re-enroll;
 *               a student who has not left and a merged student are refused
 *   mappings    PUT schools/{s}/import-mappings/{source}, then the list and the import jobs
 *   curriculum  PUT grade-level-rules/local-subject, then GET grade-level-rules (restored after)
 *   families    POST schools/{s}/sibling-dismissals (behind FamilyGroups only)
 *
 * Writes test data (labelled `W1QA-<run>`) by design. At the end it closes and
 * deletes its classrooms and course, withdraws its students and restores the
 * local-subject setting. Import mappings, sibling dismissals and audit rows
 * stay: they have no delete route. The report carries route templates,
 * statuses, codes and counts only.
 *
 *   export EDFORGE_API_BASE=<api gateway invoke url>   # never committed
 *   export EDFORGE_JWT=<TenantAdmin id token>          # never committed
 *   export EDFORGE_TEACHER_JWT=… EDFORGE_ACCOUNTANT_JWT=…  # optional refusal probes
 *   npm run smoke:academics-wave1-writes -- --school <id> --year <id> --term <id> \
 *     --other-school <id> --confirm-tenant <tenant name> --environment prod \
 *     [--teacher <staffId>] [--grade <school grade code>] [--reenroll-year <id>] \
 *     [--merged-student <id>] [--calendar-month <YYYY-MM in the school's calendar>] [--attendance-date <YYYY-MM-DD>] \
 *     [--report <path outside the repo>]
 * Exit 1 when any check fails, 2 on a usage error.
 */
import { randomUUID } from 'crypto';
import {
  admissionBody,
  assessmentRef,
  batchEnrollBody,
  bulkGradesBody,
  closeBody,
  finalizeBody,
  importMappingBody,
  localSubjectBody,
  moveBody,
  qaLabel,
  reEnrollBody,
  reopenBody,
  sectionAttendanceBody,
  siblingDismissalBody,
  unfinalizeBody,
  updateAssessmentBody,
  withdrawBody,
} from './lib/academics-contracts';
import { flagOf, itemsOf, ok, statusText } from './lib/qa-harness';
import {
  admitStudents,
  area,
  dateInYear,
  expectAudit,
  expectOtherSchoolRefused,
  expectOverviewMatches,
  expectRoleRefused,
  finish,
  freshClassrooms,
  schoolCalendarMonth,
  setup,
  targetHas,
  teacherId,
  type Admitted,
  type Ctx,
} from './lib/wave1-run';

const BATCH = 30;

interface Fixture {
  teacher: string;
  courseId: string;
  a: string;
  b: string;
  students: Admitted[];
  leaver?: Admitted;
  reenrolled?: boolean;
}

const rosterIds = async (ctx: Ctx, sectionId: string): Promise<string[] | undefined> => {
  const res = await ctx.api.get(`/academics/sections/${sectionId}/students`, { schoolId: ctx.schoolId });
  return ok(res) ? itemsOf<{ studentId: string }>(res.body).map((s) => s.studentId) : undefined;
};

async function roster(ctx: Ctx, f: Fixture): Promise<void> {
  const { api, r, schoolId } = ctx;
  const ids = f.students.map((s) => s.studentId);
  const path = `/academics/sections/${f.a}/students/batch`;
  await expectRoleRefused(ctx, 'POST /academics/sections/{id}/students/batch', (role) => role.post(path, batchEnrollBody(ids.slice(0, 1)), { schoolId }));
  await expectOtherSchoolRefused(ctx, 'POST /academics/sections/{id}/students/batch', (other) => api.post(path, batchEnrollBody(ids.slice(0, 1)), { schoolId: other }));

  const batch = await api.post<{ results: Array<{ status: string; code?: string }> }>(path, batchEnrollBody(ids), { schoolId });
  const enrolled = batch.body?.results?.filter((x) => x.status === 'enrolled').length ?? 0;
  r.expect(`POST /academics/sections/{id}/students/batch enrolls ${BATCH}`, batch.status === 200 && enrolled === ids.length, `${statusText(batch)}, enrolled ${enrolled}`);
  const here = await rosterIds(ctx, f.a);
  r.expect('read-back: GET /academics/sections/{id}/students', here?.length === ids.length, `rows ${here?.length ?? 'unreadable'}`);
  r.skip('audit row SECTION_STUDENT_ENROLLED', 'written only with acadAuditCoverage on (flags off)');
  const replay = await api.post<{ results: Array<{ status: string; code?: string }> }>(path, batchEnrollBody(ids), { schoolId });
  const already = replay.body?.results?.filter((x) => x.code === 'SECTION_STUDENT_ALREADY_ENROLLED').length ?? 0;
  r.expect('replay: every student refused SECTION_STUDENT_ALREADY_ENROLLED', replay.status === 200 && already === ids.length, `${statusText(replay)}, refused ${already}`);
  r.expect('replay: the roster is unchanged', (await rosterIds(ctx, f.a))?.length === ids.length);

  const mover = ids[0];
  const movePath = `/academics/sections/${f.a}/students/${mover}/move`;
  await expectRoleRefused(ctx, 'POST /academics/sections/{id}/students/{studentId}/move', (role) => role.post(movePath, moveBody(f.b, ctx.runId), { schoolId }));
  await expectOtherSchoolRefused(ctx, 'POST /academics/sections/{id}/students/{studentId}/move', (other) => api.post(movePath, moveBody(f.b, ctx.runId), { schoolId: other }));
  const both = await Promise.all([api.post(movePath, moveBody(f.b, ctx.runId), { schoolId }), api.post(movePath, moveBody(f.b, ctx.runId), { schoolId })]);
  const won = both.filter((x) => x.status === 200).length;
  const lost = both.find((x) => x.status !== 200);
  r.expect('two concurrent moves of one student: exactly one succeeds', won === 1, both.map(statusText).join(', '));
  r.expect('the other move is refused (404 SECTION_STUDENT_NOT_ENROLLED or 409)', !!lost && (lost.status === 404 || lost.status === 409), lost ? statusText(lost) : 'none');
  const inA = await rosterIds(ctx, f.a);
  const inB = await rosterIds(ctx, f.b);
  r.expect('read-back: classroom A has 29, classroom B has 1', inA?.length === ids.length - 1 && inB?.length === 1 && inB[0] === mover, `A ${inA?.length}, B ${inB?.length}`);
  const sections = await Promise.all([f.a, f.b].map((id) => api.get<{ currentEnrollment: number }>(`/academics/sections/${id}`, { schoolId })));
  r.expect('read-back: the counters follow (29 and 1)', sections[0].body?.currentEnrollment === ids.length - 1 && sections[1].body?.currentEnrollment === 1,
    `A ${sections[0].body?.currentEnrollment}, B ${sections[1].body?.currentEnrollment}`);
  await expectAudit(ctx, 'SECTION_STUDENT_MOVED', targetHas(f.a, mover), 1);

  const eligA = await api.get(`/academics/sections/${f.a}/eligible-students`, { schoolId });
  const listedA = new Set(itemsOf<{ studentId: string }>(eligA.body).map((x) => x.studentId));
  r.expect('GET /academics/sections/{A}/eligible-students lists the moved student and none of the 29', eligA.status === 200 && listedA.has(mover) && ids.slice(1).every((id) => !listedA.has(id)),
    `${statusText(eligA)}, QA students listed ${ids.filter((id) => listedA.has(id)).length}`);
  const eligB = await api.get(`/academics/sections/${f.b}/eligible-students`, { schoolId });
  const listedB = new Set(itemsOf<{ studentId: string }>(eligB.body).map((x) => x.studentId));
  r.expect('GET /academics/sections/{B}/eligible-students lists the 29 and not the moved student', eligB.status === 200 && !listedB.has(mover) && ids.slice(1).every((id) => listedB.has(id)),
    `${statusText(eligB)}, QA students listed ${ids.filter((id) => listedB.has(id)).length}`);
}

async function grades(ctx: Ctx, f: Fixture): Promise<void> {
  const { api, r, schoolId } = ctx;
  if (!ctx.termId) {
    r.skip('assessments and unfinalize', 'no --term');
    return;
  }
  const termId = ctx.termId;
  const members = (await rosterIds(ctx, f.a))?.slice(0, 5) ?? [];
  if (members.length < 5) {
    r.record('classroom A has 5 students to mark', 'fail', `students ${members.length}`);
    return;
  }
  const ref = assessmentRef({ schoolId, sectionId: f.a, courseId: f.courseId, termId });
  const x = `w1qa-${ctx.runId.toLowerCase()}-x`;
  const y = `w1qa-${ctx.runId.toLowerCase()}-y`;
  const common = { schoolId, sectionId: f.a, courseId: f.courseId, termId, academicYearId: ctx.yearId, teacherId: f.teacher };
  const recX = await api.post('/academics/grades/record/bulk', bulkGradesBody({ ...common, assignmentId: x, assignmentName: `${qaLabel(ctx.runId)} X`, possiblePoints: 100, marks: members.map((studentId, i) => ({ studentId, earnedPoints: [95, 85, 75, 65, 30][i] })) }));
  const recY = await api.post('/academics/grades/record/bulk', bulkGradesBody({ ...common, assignmentId: y, assignmentName: `${qaLabel(ctx.runId)} Y`, possiblePoints: 50, marks: members.map((studentId, i) => ({ studentId, earnedPoints: [45, 40, 35, 30, 10][i] })) }));
  if (!r.expect('setup: two assessments marked for 5 students (POST /academics/grades/record/bulk)', ok(recX) && ok(recY) && members.length === 5, `${statusText(recX)}, ${statusText(recY)}, students ${members.length}`)) return;
  await expectOverviewMatches(ctx, 'before the edits', { sectionId: f.a, courseId: f.courseId, termId });

  const patchPath = `/academics/grades/assessments/${x}`;
  await expectRoleRefused(ctx, 'PATCH /academics/grades/assessments/{id}', (role) => role.patch(patchPath, updateAssessmentBody(ref, 120)));
  await expectOtherSchoolRefused(ctx, 'PATCH /academics/grades/assessments/{id}', (other) => api.patch(patchPath, updateAssessmentBody({ ...ref, schoolId: other }, 120)));
  const patch = await api.patch<{ changed: number }>(patchPath, updateAssessmentBody(ref, 120));
  r.expect('PATCH /academics/grades/assessments/{id} repoints 5 grades', patch.status === 200 && patch.body?.changed === 5, `${statusText(patch)}, changed ${patch.body?.changed}`);
  const readGrades = async () => itemsOf<{ numericGrade?: number; isFinal?: boolean; assignments?: Array<{ assignmentId: string; possiblePoints: number }> }>(
    (await api.get(`/academics/grades/section/${f.a}`, { schoolId, termId })).body).filter((g) => g.assignments?.some((a) => a.assignmentId === x || a.assignmentId === y));
  const after = await readGrades();
  r.expect('read-back: every grade holds X at 120 points', after.length === 5 && after.every((g) => g.assignments?.find((a) => a.assignmentId === x)?.possiblePoints === 120), `grades ${after.length}`);
  await expectAudit(ctx, 'ASSESSMENT_UPDATED', targetHas(x), 5);
  const replay = await api.patch<{ changed: number }>(patchPath, updateAssessmentBody(ref, 120));
  const again = await readGrades();
  r.expect('replay: idempotent (200, the same marks)', replay.status === 200 && JSON.stringify(again.map((g) => g.numericGrade)) === JSON.stringify(after.map((g) => g.numericGrade)), statusText(replay));
  await expectOverviewMatches(ctx, 'after PATCH', { sectionId: f.a, courseId: f.courseId, termId });

  const fin = await api.post<{ finalized: number }>('/academics/grades/finalize/bulk', finalizeBody({ sectionId: f.a, termId, schoolId }));
  r.expect('setup: finalize the classroom term (POST /academics/grades/finalize/bulk)', ok(fin) && fin.body?.finalized === 5, `${statusText(fin)}, finalized ${fin.body?.finalized}`);
  r.status('PATCH on a finalized grade is refused', await api.patch(patchPath, updateAssessmentBody(ref, 130)), 409, 'GRADE_FINALIZED');

  const unPath = '/academics/grades/unfinalize/bulk';
  await expectRoleRefused(ctx, 'POST /academics/grades/unfinalize/bulk', (role) => role.post(unPath, unfinalizeBody({ sectionId: f.a, termId, schoolId }, ctx.runId)));
  if (ctx.otherSchoolId) {
    const other = await api.post<{ unfinalized: number }>(unPath, unfinalizeBody({ sectionId: f.a, termId, schoolId: ctx.otherSchoolId }, ctx.runId));
    const stillFinal = (await readGrades()).every((g) => g.isFinal);
    r.expect('POST /academics/grades/unfinalize/bulk: another school\'s id reopens nothing', ([403, 404].includes(other.status) || (ok(other) && other.body?.unfinalized === 0)) && stillFinal,
      `${statusText(other)}, unfinalized ${other.body?.unfinalized ?? '-'}`);
  } else r.skip('POST /academics/grades/unfinalize/bulk: another school\'s id refused', 'no --other-school');
  const un = await api.post<{ unfinalized: number; notFinal: number }>(unPath, unfinalizeBody({ sectionId: f.a, termId, schoolId }, ctx.runId));
  r.expect('POST /academics/grades/unfinalize/bulk reopens 5 grades', ok(un) && un.body?.unfinalized === 5, `${statusText(un)}, unfinalized ${un.body?.unfinalized}`);
  r.expect('read-back: no grade is final', (await readGrades()).every((g) => g.isFinal === false));
  await expectAudit(ctx, 'GRADE_UNFINALIZED', targetHas(f.courseId), 5);
  const unAgain = await api.post<{ unfinalized: number; notFinal: number }>(unPath, unfinalizeBody({ sectionId: f.a, termId, schoolId }, ctx.runId));
  r.expect('replay: idempotent (unfinalized 0, notFinal 5)', ok(unAgain) && unAgain.body?.unfinalized === 0 && unAgain.body?.notFinal === 5, `${statusText(unAgain)}, unfinalized ${unAgain.body?.unfinalized}`);

  const delPath = `/academics/grades/assessments/${y}`;
  await expectRoleRefused(ctx, 'DELETE /academics/grades/assessments/{id}', (role) => role.delete(delPath, ref));
  await expectOtherSchoolRefused(ctx, 'DELETE /academics/grades/assessments/{id}', (other) => api.delete(delPath, { ...ref, schoolId: other }));
  const del = await api.delete<{ changed: number }>(delPath, ref);
  r.expect('DELETE /academics/grades/assessments/{id} removes Y from 5 grades', del.status === 200 && del.body?.changed === 5, `${statusText(del)}, changed ${del.body?.changed}`);
  r.expect('read-back: no grade holds Y', (await readGrades()).every((g) => !g.assignments?.some((a) => a.assignmentId === y)));
  await expectAudit(ctx, 'ASSESSMENT_DELETED', targetHas(y), 5);
  r.status('replay: refused', await api.delete(delPath, ref), 404, 'ASSESSMENT_NOT_FOUND');
  await expectOverviewMatches(ctx, 'after unfinalize and DELETE', { sectionId: f.a, courseId: f.courseId, termId });
}

async function attendance(ctx: Ctx, f: Fixture): Promise<void> {
  const { api, r, schoolId } = ctx;
  const date = flagOf(ctx.argv, 'attendance-date') ?? ctx.entryDate;
  const student = (await rosterIds(ctx, f.a))?.[0];
  if (!student) throw new Error('classroom A has no student');
  const mark = await api.post('/academics/section-attendance', sectionAttendanceBody({ studentId: student, sectionId: f.a, schoolId, date, academicYearId: ctx.yearId }));
  r.status('setup: mark one student absent (POST /academics/section-attendance)', mark, [200, 201]);
  const month = await schoolCalendarMonth(ctx, date);
  const missingOn = async () => {
    const res = await api.get<{ missingClassroomDays: Array<{ date: string; sectionIds: string[] }> }>('/academics/attendance/monthly-report', { schoolId, academicYearId: ctx.yearId, calendarMonth: month });
    return ok(res) ? res.body?.missingClassroomDays?.find((d) => d.date === date)?.sectionIds?.includes(f.a) ?? false : undefined;
  };
  const before = month ? await missingOn() : undefined;
  if (month) r.expect('monthly report before: the classroom has a record that day', before === false, `missing ${before}`);

  const path = `/academics/section-attendance/${date}/${f.a}/${student}`;
  await expectRoleRefused(ctx, 'DELETE /academics/section-attendance/{date}/{sectionId}/{studentId}', (role) => role.delete(path, { schoolId }));
  await expectOtherSchoolRefused(ctx, 'DELETE /academics/section-attendance/{date}/{sectionId}/{studentId}', (other) => api.delete(path, { schoolId: other }), [403, 404]);
  const del = await api.delete(path, { schoolId });
  r.status('DELETE /academics/section-attendance/{date}/{sectionId}/{studentId} clears the mark', del, 204);
  const rows = await api.get('/academics/section-attendance', { sectionId: f.a, schoolId, date });
  r.expect('read-back: the classroom has no record for the student that day', ok(rows) && !itemsOf<{ studentId: string }>(rows.body).some((x) => x.studentId === student), statusText(rows));
  await expectAudit(ctx, 'SECTION_ATTENDANCE_CLEARED', targetHas(f.a, student), 1);
  r.status('replay: refused', await api.delete(path, { schoolId }), 404, 'SECTION_ATTENDANCE_NOT_FOUND');
  if (!month) r.skip('monthly report reflects the cleared mark', 'no --calendar-month and the school calendar could not be read');
  else {
    const after = await missingOn();
    r.expect('monthly report after: the classroom is listed as missing that day', after === true, `missing ${after}`);
  }
}

async function lifecycle(ctx: Ctx, f: Fixture): Promise<void> {
  const { api, r, schoolId } = ctx;
  const members = (await rosterIds(ctx, f.a)) ?? [];
  if (members.length < 2) {
    r.record('classroom A has students to end', 'fail', `students ${members.length}`);
    return;
  }
  const close = `/academics/sections/${f.a}/close`;
  const reopen = `/academics/sections/${f.a}/reopen`;
  await expectRoleRefused(ctx, 'POST /academics/sections/{id}/close', (role) => role.post(close, closeBody(ctx.runId), { schoolId }));
  await expectOtherSchoolRefused(ctx, 'POST /academics/sections/{id}/close', (other) => api.post(close, closeBody(ctx.runId), { schoolId: other }));
  const closed = await api.post<{ ended: number; moved: number; section: { status: string } }>(close, closeBody(ctx.runId), { schoolId });
  r.expect(`POST /academics/sections/{id}/close ends every membership (${members.length})`, closed.status === 200 && closed.body?.ended === members.length && closed.body.section?.status === 'closed',
    `${statusText(closed)}, ended ${closed.body?.ended}, moved ${closed.body?.moved}`);
  const sec = await api.get<{ status: string; currentEnrollment: number }>(`/academics/sections/${f.a}`, { schoolId });
  r.expect('read-back: closed, counter 0, roster empty', sec.body?.status === 'closed' && sec.body.currentEnrollment === 0 && (await rosterIds(ctx, f.a))?.length === 0,
    `status ${sec.body?.status}, counter ${sec.body?.currentEnrollment}`);
  await expectAudit(ctx, 'SECTION_CLOSED', targetHas(f.a), 1);
  await expectAudit(ctx, 'SECTION_STUDENT_DROPPED', targetHas(f.a), members.length);
  const again = await api.post<{ ended: number; moved: number }>(close, closeBody(ctx.runId), { schoolId });
  r.expect('replay: idempotent (200, nothing more ended)', again.status === 200 && again.body?.ended === 0 && again.body?.moved === 0, `${statusText(again)}, ended ${again.body?.ended}`);

  const one = await api.post<{ results: Array<{ status: string }> }>(`/academics/sections/${f.a}/students/batch`, batchEnrollBody(members.slice(0, 1)), { schoolId });
  r.expect('flags off: an enroll into the closed classroom is still written (acadSectionClosedLock off)', one.status === 200 && one.body?.results?.[0]?.status === 'enrolled', statusText(one));

  await expectRoleRefused(ctx, 'POST /academics/sections/{id}/reopen', (role) => role.post(reopen, reopenBody(ctx.runId), { schoolId }));
  await expectOtherSchoolRefused(ctx, 'POST /academics/sections/{id}/reopen', (other) => api.post(reopen, reopenBody(ctx.runId), { schoolId: other }));
  const opened = await api.post<{ status: string }>(reopen, reopenBody(ctx.runId), { schoolId });
  r.expect('POST /academics/sections/{id}/reopen opens the classroom', opened.status === 200 && opened.body?.status === 'open', statusText(opened));
  const afterReopen = await rosterIds(ctx, f.a);
  r.expect('read-back: memberships ended by the close stay ended (ACAD-3.B06)', afterReopen?.length === 1, `rows ${afterReopen?.length}`);
  await expectAudit(ctx, 'SECTION_REOPENED', targetHas(f.a), 1);
  r.status('replay: refused', await api.post(reopen, reopenBody(ctx.runId), { schoolId }), 409, 'SECTION_NOT_CLOSED');
  const back = await api.post<{ results: Array<{ status: string }> }>(`/academics/sections/${f.a}/students/batch`, batchEnrollBody(members.slice(1)), { schoolId });
  const backN = back.body?.results?.filter((x) => x.status === 'enrolled').length ?? 0;
  r.expect('the memberships come back when the students are enrolled again', ok(back) && (await rosterIds(ctx, f.a))?.length === members.length, `enrolled ${backN}`);
}

async function admissions(ctx: Ctx, f: Fixture): Promise<void> {
  const { api, r, schoolId, yearId } = ctx;
  const path = `/academics/schools/${schoolId}/years/${yearId}/admissions`;
  const body = admissionBody({ schoolId, grade: ctx.grade, entryDate: ctx.entryDate, runId: ctx.runId, index: 99, requestId: randomUUID() });
  await expectRoleRefused(ctx, 'POST /academics/schools/{s}/years/{y}/admissions', (role) => role.post(path, { ...body, requestId: randomUUID() }));
  await expectOtherSchoolRefused(ctx, 'POST /academics/schools/{s}/years/{y}/admissions', (other) => api.post(`/academics/schools/${other}/years/${yearId}/admissions`, { ...body, requestId: randomUUID() }), [400, 403, 404]);
  const adm = await api.post<{ studentId: string; enrollmentId: string; outcome: string }>(path, body);
  r.expect('POST /academics/schools/{s}/years/{y}/admissions admits', (adm.status === 200 || adm.status === 201) && adm.body?.outcome === 'admitted', statusText(adm));
  if (!ok(adm) || !adm.body) return;
  f.leaver = { studentId: adm.body.studentId, enrollmentId: adm.body.enrollmentId };
  const leaver = adm.body.studentId;
  const enr = await api.get<{ status: string }>(`/academics/schools/${schoolId}/years/${yearId}/students/${leaver}/enrollment`);
  r.expect('read-back: the year enrollment exists', ok(enr) && ['enrolled', 'active'].includes(enr.body?.status ?? ''), `${statusText(enr)} ${enr.body?.status ?? ''}`);
  await expectAudit(ctx, 'STUDENT_ADMITTED', targetHas(leaver), 1);
  const replay = await api.post<{ studentId: string }>(path, body);
  r.expect('replay with the same requestId: idempotent (the same student)', ok(replay) && replay.body?.studentId === leaver, statusText(replay));

  const wd = await api.post(`/academics/schools/${schoolId}/years/${yearId}/students/${leaver}/withdraw`, withdrawBody(ctx.entryDate, ctx.runId));
  r.status('setup: withdraw the admitted student', wd, [200, 201]);

  const reYear = flagOf(ctx.argv, 'reenroll-year');
  const reSame = await api.post(`/academics/schools/${schoolId}/years/${yearId}/students/${leaver}/re-enroll`, reEnrollBody(ctx.grade, ctx.entryDate, ctx.runId));
  r.status('re-enroll into the year the student left is refused', reSame, 409, 'REENROLL_SAME_YEAR');
  if (!reYear) r.skip('POST …/students/{id}/re-enroll (happy path)', 'no --reenroll-year (another active year of the school)');
  else {
    const y = await api.get<{ startDate: string; endDate: string }>(`/schools/${schoolId}/academic-years/${reYear}`);
    const entry = y.body ? dateInYear(y.body) : ctx.entryDate;
    const rePath = `/academics/schools/${schoolId}/years/${reYear}/students/${leaver}/re-enroll`;
    await expectRoleRefused(ctx, 'POST /academics/schools/{s}/years/{y}/students/{id}/re-enroll', (role) => role.post(rePath, reEnrollBody(ctx.grade, entry, ctx.runId)));
    await expectOtherSchoolRefused(ctx, 'POST /academics/schools/{s}/years/{y}/students/{id}/re-enroll', (other) => api.post(`/academics/schools/${other}/years/${reYear}/students/${leaver}/re-enroll`, reEnrollBody(ctx.grade, entry, ctx.runId)));
    const re = await api.post(rePath, reEnrollBody(ctx.grade, entry, ctx.runId));
    r.status('POST /academics/schools/{s}/years/{y}/students/{id}/re-enroll', re, [200, 201]);
    const back = await api.get<{ status: string }>(`/academics/schools/${schoolId}/years/${reYear}/students/${leaver}/enrollment`);
    r.expect('read-back: enrolled for the other year', ok(back) && ['enrolled', 'active'].includes(back.body?.status ?? ''), `${statusText(back)} ${back.body?.status ?? ''}`);
    await expectAudit(ctx, 'STUDENT_REENROLLED', targetHas(leaver), 1);
    r.status('replay: refused', await api.post(rePath, reEnrollBody(ctx.grade, entry, ctx.runId)), 409, 'REENROLL_SAME_YEAR');
    f.reenrolled = ok(re);
  }
  const active = f.students[1]?.studentId;
  if (active) r.status('re-enroll of a student who has not left is refused', await api.post(`/academics/schools/${schoolId}/years/${reYear ?? yearId}/students/${active}/re-enroll`, reEnrollBody(ctx.grade, ctx.entryDate, ctx.runId)), 409, ['STUDENT_NOT_LEFT', 'REENROLL_SAME_YEAR']);
  const merged = flagOf(ctx.argv, 'merged-student');
  if (!merged) r.skip('re-enroll of a merged student is refused', 'no --merged-student (merges need acadStudentMerge on, so the run cannot make one)');
  else r.status('re-enroll of a merged student is refused', await api.post(`/academics/schools/${schoolId}/years/${reYear ?? yearId}/students/${merged}/re-enroll`, reEnrollBody(ctx.grade, ctx.entryDate, ctx.runId)), 409, 'STUDENT_ALREADY_MERGED');
}

async function mappings(ctx: Ctx): Promise<void> {
  const { api, r, schoolId } = ctx;
  const source = `w1qa-${ctx.runId.toLowerCase()}`;
  const path = `/academics/schools/${schoolId}/import-mappings/${source}`;
  await expectRoleRefused(ctx, 'PUT /academics/schools/{s}/import-mappings/{source}', (role) => role.put(path, importMappingBody(ctx.runId)));
  const put = await api.put<{ source: string; columns: Record<string, string> }>(path, importMappingBody(ctx.runId));
  r.expect('PUT /academics/schools/{s}/import-mappings/{source}', put.status === 200 && put.body?.source === source, statusText(put));
  const list = await api.get(`/academics/schools/${schoolId}/import-mappings`);
  const saved = itemsOf<{ source: string; columns: Record<string, string> }>(list.body).find((m) => m.source === source);
  r.expect('read-back: the mapping is listed with its 4 columns', !!saved && Object.keys(saved.columns).length === 4, statusText(list));
  r.skip('audit row', 'import mappings are a working preference and write no audit row');
  const again = await api.put(path, importMappingBody(ctx.runId));
  r.status('replay: idempotent (the last save wins)', again, 200);
  if (ctx.otherSchoolId) {
    const other = await api.get(`/academics/schools/${ctx.otherSchoolId}/import-mappings`);
    r.expect('another school\'s list does not show this school\'s mapping', ok(other) && !itemsOf<{ source: string }>(other.body).some((m) => m.source === source), statusText(other));
  } else r.skip('another school\'s list does not show the mapping', 'no --other-school');
  r.status('then an import job read: GET /academics/students/import/jobs', await api.get('/academics/students/import/jobs', { schoolId }), 200);
}

async function curriculum(ctx: Ctx, f: Fixture): Promise<void> {
  const { api, r, schoolId } = ctx;
  type Rules = { localSubjectReplacement: { replacedBy: { courseId: string } | { academicSubject: string } | null; version: number } };
  const read = () => api.get<Rules>('/academics/grade-level-rules', { schoolId });
  const prior = await read();
  r.status('GET /academics/grade-level-rules', prior, 200);
  if (!ok(prior) || !prior.body) return;
  const { replacedBy, version } = prior.body.localSubjectReplacement;
  const path = '/academics/grade-level-rules/local-subject';
  await expectRoleRefused(ctx, 'PUT /academics/grade-level-rules/local-subject', (role) => role.put(path, localSubjectBody({ courseId: f.courseId }, version), { schoolId }));
  await expectOtherSchoolRefused(ctx, 'PUT /academics/grade-level-rules/local-subject', (other) => api.put(path, localSubjectBody({ courseId: f.courseId }, version), { schoolId: other }), [400, 403, 404, 409]);
  const put = await api.put(path, localSubjectBody({ courseId: f.courseId }, version), { schoolId });
  r.status('PUT /academics/grade-level-rules/local-subject', put, 200);
  try {
    const now = await read();
    const got = now.body?.localSubjectReplacement;
    r.expect('read-back: GET /academics/grade-level-rules shows the QA course', !!got && 'courseId' in (got.replacedBy ?? {}) && (got.replacedBy as { courseId: string }).courseId === f.courseId && got.version === version + 1,
      `version ${got?.version}`);
    await expectAudit(ctx, 'CURRICULUM_LOCAL_SUBJECT_REPLACED', () => true, 1);
    r.status('replay with the version read before: refused', await api.put(path, localSubjectBody({ courseId: f.courseId }, version), { schoolId }), 409, 'VERSION_CONFLICT');
  } finally {
    const current = (await read()).body?.localSubjectReplacement?.version ?? version + 1;
    r.status('restore the school\'s setting', await api.put(path, localSubjectBody(replacedBy, current), { schoolId }), 200);
  }
}

async function families(ctx: Ctx, f: Fixture): Promise<void> {
  const { api, r, schoolId } = ctx;
  const pair = f.students.slice(-2).map((s) => s.studentId);
  const path = `/academics/schools/${schoolId}/sibling-dismissals`;
  const post = await api.post<{ key: string }>(path, siblingDismissalBody(pair));
  if (post.status === 404 && post.code !== 'STUDENT_NOT_FOUND') {
    r.skip('POST /academics/schools/{s}/sibling-dismissals', 'FamilyGroups is off for this tenant (404)');
    return;
  }
  const key = [...pair].sort().join(',');
  r.expect('POST /academics/schools/{s}/sibling-dismissals', (post.status === 200 || post.status === 201) && post.body?.key === key, statusText(post));
  const list = await api.get(path);
  r.expect('read-back: the dismissal is listed', itemsOf<{ key: string }>(list.body).some((d) => d.key === key), statusText(list));
  r.skip('audit row', 'sibling dismissals write no audit row');
  const again = await api.post<{ key: string }>(path, siblingDismissalBody([...pair].reverse()));
  r.expect('replay: idempotent (the same dismissal)', ok(again) && again.body?.key === key, statusText(again));
  await expectRoleRefused(ctx, 'POST /academics/schools/{s}/sibling-dismissals', (role) => role.post(path, siblingDismissalBody(pair)));
  await expectOtherSchoolRefused(ctx, 'POST /academics/schools/{s}/sibling-dismissals', (other) => api.post(`/academics/schools/${other}/sibling-dismissals`, siblingDismissalBody(pair)), [403, 404]);
}

async function cleanup(ctx: Ctx, f: Fixture): Promise<void> {
  const { api, r, schoolId, yearId } = ctx;
  for (const id of [f.a, f.b]) {
    const sec = await api.get<{ status: string; currentEnrollment: number }>(`/academics/sections/${id}`, { schoolId });
    if (sec.body && sec.body.currentEnrollment > 0 && sec.body.status !== 'closed') await api.post(`/academics/sections/${id}/close`, closeBody(ctx.runId), { schoolId });
    r.status('DELETE /academics/sections/{id} (QA classroom)', await api.delete(`/academics/sections/${id}`, { schoolId }), 204);
  }
  r.status('DELETE /academics/courses/{id} (QA course)', await api.delete(`/academics/courses/${f.courseId}`, { schoolId }), 204);
  let withdrawn = 0;
  for (const s of f.students) {
    const res = await api.post(`/academics/schools/${schoolId}/years/${yearId}/students/${s.studentId}/withdraw`, withdrawBody(ctx.entryDate, ctx.runId));
    if (ok(res)) withdrawn++;
  }
  r.expect('withdraw the QA students', withdrawn === f.students.length, `withdrawn ${withdrawn} of ${f.students.length}`);
  const reYear = flagOf(ctx.argv, 'reenroll-year');
  if (f.leaver && f.reenrolled && reYear) {
    const y = await api.get<{ startDate: string; endDate: string }>(`/schools/${schoolId}/academic-years/${reYear}`);
    const res = await api.post(`/academics/schools/${schoolId}/years/${reYear}/students/${f.leaver.studentId}/withdraw`, withdrawBody(y.body ? dateInYear(y.body) : ctx.entryDate, ctx.runId));
    r.status('withdraw the re-enrolled QA student', res, [200, 201]);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const ctx = await setup(argv, { script: 'smoke:academics-wave1-writes', required: ['school', 'year', 'confirm-tenant'] });
  const teacher = await teacherId(ctx);
  if (!teacher) {
    ctx.r.record('a teacher for the QA classrooms', 'fail', 'no --teacher and no classroom to take one from');
    finish(ctx, 'Academics Wave 1 writes (A2)', []);
  }
  const rooms = await freshClassrooms(ctx, teacher!, 2);
  const students = rooms ? await admitStudents(ctx, BATCH) : [];
  if (!rooms || students.length !== BATCH) {
    ctx.r.record('fresh fixtures', 'fail', 'the course, classrooms or students could not be created');
    finish(ctx, 'Academics Wave 1 writes (A2)', []);
  }
  const f: Fixture = { teacher: teacher!, courseId: rooms!.courseId, a: rooms!.sectionIds[0], b: rooms!.sectionIds[1], students };
  try {
    await area(ctx, 'roster', () => roster(ctx, f));
    await area(ctx, 'grades', () => grades(ctx, f));
    await area(ctx, 'attendance', () => attendance(ctx, f));
    await area(ctx, 'lifecycle', () => lifecycle(ctx, f));
    await area(ctx, 'admissions', () => admissions(ctx, f));
    await area(ctx, 'mappings', () => mappings(ctx));
    await area(ctx, 'curriculum', () => curriculum(ctx, f));
    await area(ctx, 'families', () => families(ctx, f));
  } finally {
    await area(ctx, 'cleanup', () => cleanup(ctx, f));
  }
  finish(ctx, 'Academics Wave 1 writes (A2)', [
    'Flags off: SECTION_STUDENT_ENROLLED audit rows are written only with acadAuditCoverage on.',
    'Reopen does not restore ended memberships (ACAD-3.B06); the run enrolls the students again.',
    'A merged student exists only if the run is given one (--merged-student): merging needs acadStudentMerge on.',
    'Import mappings, sibling dismissals and audit rows are left in place: they have no delete route.',
  ]);
}

if (require.main === module) {
  main().catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
  });
}
