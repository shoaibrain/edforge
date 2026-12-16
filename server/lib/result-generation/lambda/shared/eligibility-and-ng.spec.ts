/**
 * #1581 B23 (D3) and B13 — which enrollments sit a paper, and what an absent
 * paper earns. Mirrors academics `term-aggregation.service.ts`.
 */
import { NEB_POLICY } from '@aibrains/shared-types';
import {
  aggregateTermResults,
  buildPaperEligibility,
  resolveNotGradedLetter,
  type AggEnrollment,
  type AggExamCourse,
} from './term-aggregation';

const papers: AggExamCourse[] = [
  { examCourseId: 'p-math', courseId: 'c-math', maxMarks: 100 },
  { examCourseId: 'p-opt', courseId: 'c-opt', maxMarks: 100 },
  { examCourseId: 'p-g10', courseId: 'c-g10', maxMarks: 100 },
];
const enrollmentRows = [
  { enrollmentId: 'e9', studentId: 's9', gradeLevel: '9' },
  { enrollmentId: 'e10', studentId: 's10', gradeLevel: '10' },
];
const courses = new Map([
  ['c-math', { courseId: 'c-math', gradeLevels: ['9', '10'], requirement: 'compulsory' }],
  ['c-opt', { courseId: 'c-opt', gradeLevels: ['9', '10'], requirement: 'optional' }],
  ['c-g10', { courseId: 'c-g10', gradeLevels: ['10'], requirement: 'compulsory' }],
]);

describe('B23 — paper eligibility (D3)', () => {
  const eligible = buildPaperEligibility(papers, courses, new Map([['c-opt', new Set(['s10'])]]), new Map(enrollmentRows.map((e) => [e.enrollmentId, e])));

  it('an optional course goes only to its section roster', () => {
    expect(eligible('e10', 'p-opt')).toBe(true);
    expect(eligible('e9', 'p-opt')).toBe(false);
  });

  it('a compulsory course without a roster falls back to its grade levels', () => {
    expect(eligible('e9', 'p-math')).toBe(true);
    expect(eligible('e9', 'p-g10')).toBe(false);
    expect(eligible('e10', 'p-g10')).toBe(true);
  });

  it('a compulsory course that keeps a roster uses it', () => {
    const roster = buildPaperEligibility(papers, courses, new Map([['c-math', new Set(['s9'])]]), new Map(enrollmentRows.map((e) => [e.enrollmentId, e])));
    expect(roster('e9', 'p-math')).toBe(true);
    expect(roster('e10', 'p-math')).toBe(false);
  });

  it('an optional course with no roster gives the paper to nobody; an unknown course to everybody', () => {
    const empty = buildPaperEligibility(papers, courses, new Map(), new Map(enrollmentRows.map((e) => [e.enrollmentId, e])));
    expect(empty('e10', 'p-opt')).toBe(false);
    const unknown = buildPaperEligibility([{ examCourseId: 'p-x', courseId: 'c-x' }], courses, new Map(), new Map());
    expect(unknown('e9', 'p-x')).toBe(true);
  });

  it('the card leaves out papers the student does not sit: no NG, no max marks', () => {
    const enrollments = new Map<string, AggEnrollment>(enrollmentRows.map((e) => [e.enrollmentId, { enrollmentId: e.enrollmentId, studentId: e.studentId }]));
    const out = aggregateTermResults({
      exam: { examId: 'x', schoolId: 's', termId: 't', academicYearId: 'ay' },
      examCourses: papers,
      examScores: [{ examCourseId: 'p-math', enrollmentId: 'e9', rawScore: 80 }],
      enrollments,
      gradingPolicy: { policyId: 'p', letterGrades: NEB_POLICY.letterGrades as never },
      isTerminalExam: false,
      isEligible: eligible,
    });
    const nine = out.perEnrollment.find((r) => r.enrollmentId === 'e9')!;
    expect(nine.courseScores.map((c) => c.examCourseId)).toEqual(['p-math']);
    expect(nine.totalMaxMarks).toBe(100);
    const ten = out.perEnrollment.find((r) => r.enrollmentId === 'e10')!;
    expect(ten.courseScores.map((c) => c.examCourseId)).toEqual(['p-math', 'p-opt', 'p-g10']);
    expect(ten.courseScores.every((c) => c.notGraded)).toBe(true);
  });
});

describe('B13 — explicit NG', () => {
  const bands = NEB_POLICY.letterGrades as never as Array<{ letter: string; minPercentage: number; maxPercentage: number; gpaPoints: number; isPassing: boolean; isTerminalFail?: boolean }>;

  it('a policy without an NG band still marks an absent paper NG at 0 GPA', () => {
    expect(resolveNotGradedLetter(bands.filter((b) => !b.isTerminalFail) as never)).toMatchObject({ letter: 'NG', gpaPoints: 0, isPassing: false, isTerminalFail: true });
  });

  it('band order does not change the NG letter', () => {
    const two = [...bands, { letter: 'AB', minPercentage: 0, maxPercentage: 0, gpaPoints: 0, isPassing: false, isTerminalFail: true }];
    expect(resolveNotGradedLetter(two as never).letter).toBe(resolveNotGradedLetter([...two].reverse() as never).letter);
  });

  it('a deleted score counts as absent, and of two live rows the newest is used', () => {
    const out = aggregateTermResults({
      exam: { examId: 'x', schoolId: 's', termId: 't', academicYearId: 'ay' },
      examCourses: [papers[0]],
      examScores: [
        { examCourseId: 'p-math', enrollmentId: 'e9', rawScore: 90, isActive: false, updatedAt: '2026-03-01T00:00:00.000Z' },
        { examCourseId: 'p-math', enrollmentId: 'e10', rawScore: 20, updatedAt: '2026-01-01T00:00:00.000Z' },
        { examCourseId: 'p-math', enrollmentId: 'e10', rawScore: 70, updatedAt: '2026-02-01T00:00:00.000Z' },
      ],
      enrollments: new Map(enrollmentRows.map((e) => [e.enrollmentId, { enrollmentId: e.enrollmentId, studentId: e.studentId }])),
      gradingPolicy: { policyId: 'p', letterGrades: NEB_POLICY.letterGrades as never },
      isTerminalExam: false,
    });
    expect(out.perEnrollment.find((r) => r.enrollmentId === 'e9')!.courseScores[0].notGraded).toBe(true);
    expect(out.perEnrollment.find((r) => r.enrollmentId === 'e10')!.courseScores[0].rawScore).toBe(70);
  });
});

describe('EXM-3 — a paper the student does not take', () => {
  it('is left off the card: no NG, no max marks, and the rest still grades', () => {
    const out = aggregateTermResults({
      exam: { examId: 'x', schoolId: 's', termId: 't', academicYearId: 'ay' },
      examCourses: [papers[0], papers[1]],
      examScores: [
        { examCourseId: 'p-math', enrollmentId: 'e9', rawScore: 80 },
        { examCourseId: 'p-opt', enrollmentId: 'e9', rawScore: 0, notTaking: true },
        { examCourseId: 'p-math', enrollmentId: 'e10', rawScore: 0, notTaking: true },
        { examCourseId: 'p-opt', enrollmentId: 'e10', rawScore: 0, notTaking: true },
      ],
      enrollments: new Map(enrollmentRows.map((e) => [e.enrollmentId, { enrollmentId: e.enrollmentId, studentId: e.studentId }])),
      gradingPolicy: { policyId: 'p', letterGrades: NEB_POLICY.letterGrades as never },
      isTerminalExam: false,
    });
    const nine = out.perEnrollment.find((r) => r.enrollmentId === 'e9')!;
    expect(nine.courseScores.map((c) => c.examCourseId)).toEqual(['p-math']);
    expect(nine.courseScores.some((c) => c.notGraded)).toBe(false);
    expect([nine.totalScore, nine.totalMaxMarks, nine.percentage]).toEqual([80, 100, 80]);
    expect(out.perEnrollment.find((r) => r.enrollmentId === 'e10')).toBeUndefined();
  });
});

describe('cohort classAverage (mirrors academics)', () => {
  it('is the mean obtained mark of the graded roster, one decimal; absent rows excluded', () => {
    const enrollments = new Map<string, AggEnrollment>(
      ['e1', 'e2', 'e3', 'e4'].map((id) => [id, { enrollmentId: id, studentId: `s-${id}` }]),
    );
    const out = aggregateTermResults({
      exam: { examId: 'x', schoolId: 's', termId: 't', academicYearId: 'ay' },
      examCourses: [{ examCourseId: 'p-math', courseId: 'c-math', maxMarks: 100 }],
      examScores: [
        { examCourseId: 'p-math', enrollmentId: 'e1', rawScore: 80 },
        { examCourseId: 'p-math', enrollmentId: 'e2', rawScore: 90 },
        { examCourseId: 'p-math', enrollmentId: 'e3', rawScore: 50 },
      ],
      enrollments,
      gradingPolicy: { policyId: 'p', letterGrades: NEB_POLICY.letterGrades as never },
      isTerminalExam: false,
    });
    for (const row of out.perEnrollment) {
      expect(row.courseScores[0].classAverage).toBe(73.3);
      expect(row.courseScores[0].highestInClass).toBe(90);
    }
  });
});
