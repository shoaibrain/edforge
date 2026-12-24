/**
 * #2380 — score sheet states never change a computed result. For every
 * grading scheme the result cards support (letter + GPA, division) and every
 * rounding rule, the term aggregation of an exam's marks is the same before
 * and after its sheets are submitted, checked and locked; a student with no
 * mark stays not graded (absent), never zero; and an approved change request
 * changes exactly the one mark it names.
 */
import type { LetterGradeEntryDto } from '@aibrains/shared-types';
import { TermAggregationService } from '../../results/term-aggregation.service';
import type { GradingPolicyEntity } from '../../common/entities/grading-policy.entity';
import type { Enrollment } from '../../common/entities/enrollment.entity';
import { EXAM, FakeTable, MATH, S, SCI, build, ctx, enrollmentOf, flags, seedSchool, students } from './__tests__/score-sheets.test-kit';

const PABSON: LetterGradeEntryDto[] = [
  { letter: 'A+', minPercentage: 90, maxPercentage: 100, gpaPoints: 4.0, isPassing: true },
  { letter: 'A', minPercentage: 80, maxPercentage: 89, gpaPoints: 3.6, isPassing: true },
  { letter: 'B+', minPercentage: 70, maxPercentage: 79, gpaPoints: 3.2, isPassing: true },
  { letter: 'B', minPercentage: 60, maxPercentage: 69, gpaPoints: 2.8, isPassing: true },
  { letter: 'C+', minPercentage: 50, maxPercentage: 59, gpaPoints: 2.4, isPassing: true },
  { letter: 'C', minPercentage: 40, maxPercentage: 49, gpaPoints: 2.0, isPassing: true },
  { letter: 'D', minPercentage: 32, maxPercentage: 39, gpaPoints: 1.6, isPassing: true },
  { letter: 'E', minPercentage: 0, maxPercentage: 31, gpaPoints: 0.8, isPassing: false },
  { letter: 'NG', minPercentage: 0, maxPercentage: 0, gpaPoints: 0, isPassing: false, isTerminalFail: true },
];
const GENERIC: LetterGradeEntryDto[] = [
  { letter: 'A', minPercentage: 90, maxPercentage: 100, gpaPoints: 4, isPassing: true },
  { letter: 'B', minPercentage: 80, maxPercentage: 89, gpaPoints: 3, isPassing: true },
  { letter: 'C', minPercentage: 70, maxPercentage: 79, gpaPoints: 2, isPassing: true },
  { letter: 'D', minPercentage: 60, maxPercentage: 69, gpaPoints: 1, isPassing: true },
  { letter: 'F', minPercentage: 0, maxPercentage: 59, gpaPoints: 0, isPassing: false },
];
const DIVISIONS = [
  { label: 'Distinction', minPercentage: 85 },
  { label: 'First Division', minPercentage: 65 },
  { label: 'Second Division', minPercentage: 50 },
  { label: 'Third Division', minPercentage: 40 },
];

function policy(letterGrades: LetterGradeEntryDto[], schemeType: 'letter_gpa' | 'division', roundingRule: 'up' | 'down' | 'nearest'): GradingPolicyEntity {
  return {
    tenantId: 't', entityKey: 'GRADEPOLICY#s#p', entityType: 'GRADEPOLICY', policyId: 'p', schoolId: S, policyName: 'p', gpaScale: '4.0',
    letterGrades, categoryWeights: [], roundingRule, minimumPassingGrade: 32, isDefault: true, isActive: true,
    schemeType, ...(schemeType === 'division' && { divisions: DIVISIONS }),
    gsi1pk: '', gsi1sk: '', createdAt: '', createdBy: '', updatedAt: '', updatedBy: '', version: 1,
  } as GradingPolicyEntity;
}

const SCHEMES = [
  ['PABSON letters', PABSON, 'letter_gpa'],
  ['generic A-F letters', GENERIC, 'letter_gpa'],
  ['division', PABSON, 'division'],
] as const;
const ROUNDING = ['up', 'down', 'nearest'] as const;

let table: FakeTable;
let svc: ReturnType<typeof build>;
const aggregator = new TermAggregationService();

beforeEach(async () => {
  flags(true);
  table = new FakeTable();
  seedSchool(table);
  svc = build(table);
  const rec = (actor: 'teacherA' | 'teacherB', studentId: string, examCourseId: string, body: Record<string, unknown>) =>
    svc.scores.recordScore(EXAM, S, { examCourseId, enrollmentId: enrollmentOf(studentId), ...body } as any, ctx(actor));
  // stu-1 strong, stu-2 borderline with odd marks, stu-3 absent from Mathematics, stu-9 has no classroom and is entered by a leader.
  await rec('teacherA', 'stu-1', MATH, { rawScore: 89.5 });
  await rec('teacherA', 'stu-2', MATH, { rawScore: 31.5 });
  await rec('teacherA', 'stu-1', SCI, { rawScore: 92, componentScores: { theory: 70, practical: 22 } });
  await rec('teacherA', 'stu-2', SCI, { rawScore: 36, componentScores: { theory: 26, practical: 10 } });
  await rec('teacherB', 'stu-3', SCI, { notTaking: true });
  await svc.scores.recordScore(EXAM, S, { examCourseId: MATH, enrollmentId: enrollmentOf('stu-9'), rawScore: 64.5 } as any, ctx('vp'));
});
afterAll(() => { delete process.env.CORE_FLAGS_JSON; });

function aggregate(p: GradingPolicyEntity) {
  const exam = table.get(`EXAM#${S}#${EXAM}`) as any;
  const examCourses = table.all(`EXAM_COURSE#${EXAM}#`) as any[];
  const examScores = table.all(`EXAM_SCORE#${EXAM}#`).filter((r) => r.isActive !== false) as any[];
  const enrollments = new Map<string, Enrollment>([...students.a, ...students.b, ...students.loose].map((id) => [enrollmentOf(id), { enrollmentId: enrollmentOf(id), studentId: id } as Enrollment]));
  return aggregator.aggregateTermResults({ exam, examCourses, examScores, enrollments, gradingPolicy: p, isTerminalExam: false }).perEnrollment;
}

async function runEverySheetToLocked(): Promise<void> {
  const sheets = (await svc.sheets.list(EXAM, S, ctx('admin'))).items;
  for (const sheet of sheets) {
    const ref = { examCourseId: sheet.examCourseId, sectionId: sheet.sectionId, part: sheet.part };
    await svc.sheets.transition(EXAM, S, 'submit', { ...ref, expectedVersion: 0, acknowledgeMissing: true }, ctx('vp'));
    await svc.sheets.transition(EXAM, S, 'check', { ...ref, expectedVersion: 1 }, ctx('vp2'));
    await svc.sheets.transition(EXAM, S, 'lock', { ...ref, expectedVersion: 2 }, ctx('principal'));
  }
  expect((await svc.sheets.list(EXAM, S, ctx('admin'))).items.every((i) => i.state === 'locked')).toBe(true);
}

describe.each(SCHEMES)('#2380 %s', (_name, letters, scheme) => {
  it.each(ROUNDING)('rounding %s: locking every sheet changes no computed result', async (rounding) => {
    const p = policy([...letters], scheme, rounding);
    const before = aggregate(p);
    await runEverySheetToLocked();
    expect(aggregate(p)).toEqual(before);
  });

  it('absent is not zero: a student with no Mathematics mark is not graded on it, before and after', async () => {
    const p = policy([...letters], scheme, 'nearest');
    const row = () => aggregate(p).find((r) => r.studentId === 'stu-3')!;
    const math = () => row().courseScores.find((c) => c.examCourseId === MATH)!;
    expect(math().notGraded).toBe(true);
    await runEverySheetToLocked();
    expect(math().notGraded).toBe(true);
    expect(row().totalScore).toBe(0);
  });

  it('an approved change request changes exactly the mark it names', async () => {
    const p = policy([...letters], scheme, 'nearest');
    for (const sectionId of ['sec-a']) {
      const ref = { examCourseId: MATH, sectionId, part: 'whole' };
      await svc.sheets.transition(EXAM, S, 'submit', { ...ref, expectedVersion: 0 }, ctx('teacherA'));
      await svc.sheets.transition(EXAM, S, 'check', { ...ref, expectedVersion: 1 }, ctx('vp'));
    }
    const before = aggregate(p);
    const req = await svc.sheets.createChangeRequest(EXAM, S, { examCourseId: MATH, enrollmentId: enrollmentOf('stu-2'), rawScore: 33, expectedVersion: 1, reason: 'Page 3 not added' }, ctx('teacherA'));
    await svc.sheets.decideChangeRequest(EXAM, S, req.requestId, 'approve', { expectedVersion: 1 }, ctx('vp'));
    const after = aggregate(p);
    // Other students keep their marks and letters (cohort figures such as the highest mark may move).
    const marks = (rows: typeof before) => rows.filter((r) => r.studentId !== 'stu-2')
      .map((r) => [r.studentId, r.totalScore, r.overallGrade, r.division, r.courseScores.map((c) => [c.examCourseId, c.rawScore, c.grade, c.gpa, c.pass, c.notGraded])]);
    expect(marks(after)).toEqual(marks(before));
    const mathAfter = after.find((r) => r.studentId === 'stu-2')!.courseScores.find((c) => c.examCourseId === MATH)!;
    expect(mathAfter.rawScore).toBe(33);
    // The same result as if 33 had been typed in the first place.
    const typed = new FakeTable();
    const rows = table.all(`EXAM_SCORE#${EXAM}#`).map((r) => (r.studentId === 'stu-2' && r.examCourseId === MATH ? { ...r, rawScore: 33 } : r));
    typed.seed(...table.all(`EXAM#`), ...table.all(`EXAM_COURSE#`), ...rows);
    const swap = table;
    table = typed;
    const expected = aggregate(p);
    table = swap;
    expect(after).toEqual(expected);
  });
});
