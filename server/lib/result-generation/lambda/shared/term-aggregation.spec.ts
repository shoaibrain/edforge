import { getArchetypeDefaults, LEGACY_INTEGER_POLICY, LETTER_CASES, NEB_POLICY } from '@aibrains/shared-types';
import { aggregateTermResults, deriveLetterForPercentage, type TermAggregationInput } from './term-aggregation';

const scales = { NEB: NEB_POLICY, LEGACY: LEGACY_INTEGER_POLICY };

describe('result letters follow the shared policy fixtures (ACAD-1.B12)', () => {
  it.each(LETTER_CASES.filter(c => c.letter !== null))('$policy $percent ($rounding) → $letter', ({ policy, percent, rounding, letter }) => {
    const scale = scales[policy];
    expect(deriveLetterForPercentage(percent, scale.letterGrades as never, rounding ?? scale.roundingRule).letter).toBe(letter);
  });

  it('no longer drops a mark between two-decimal bands to the lowest letter (179.99 of 200)', () => {
    expect(deriveLetterForPercentage((179.99 / 200) * 100, NEB_POLICY.letterGrades as never).letter).toBe('A+');
  });

  it('gives a mark below every floor the lowest band', () => {
    expect(deriveLetterForPercentage(-5, NEB_POLICY.letterGrades as never).letter).toBe('E');
  });
});

describe('Nepal default scale: below 35% and a failed part are not graded', () => {
  const letterGrades = getArchetypeDefaults('PABSON').letterGrades.map(
    ({ minPct, maxPct, ...band }) => ({ ...band, minPercentage: minPct, maxPercentage: maxPct }),
  );
  const paper = (rawScore: number, componentScores?: Record<string, number>, scale: unknown = letterGrades) =>
    aggregateTermResults({
      exam: { examId: 'exam-1', schoolId: 'school-1', termId: 'term-1', academicYearId: 'ay-1' },
      examCourses: [{
        examCourseId: 'ec-1', courseId: 'c-1', courseName: 'Science', academicSubject: 'science',
        maxMarks: 100, passingMarks: 32,
        components: componentScores && [
          { code: 'TH', fullMarks: 75, passMarks: 27 },
          { code: 'PR', fullMarks: 25, passMarks: 10 },
        ],
      }],
      examScores: [{ enrollmentId: 'enroll-1', examCourseId: 'ec-1', rawScore, componentScores }],
      enrollments: new Map([['enroll-1', { enrollmentId: 'enroll-1', studentId: 'student-1', gradeLevel: '9' }]]),
      gradingPolicy: { policyId: 'p-1', letterGrades: scale, schemeType: 'division', divisions: [] },
      isTerminalExam: true,
    } as unknown as TermAggregationInput).perEnrollment[0];

  it.each([
    ['33 of 100', 33, undefined],
    ['a failed theory part', 96, { TH: 26, PR: 70 }],
  ])('gives %s NG with no points and no pass', (_case, raw, parts) => {
    const row = paper(raw, parts);
    expect(row).toMatchObject({ result: 'fail', termGpa: 0 });
    expect(row.courseScores[0]).toMatchObject({ grade: 'NG', gpa: 0, pass: false, isPassing: false });
  });

  it('gives 35 a D', () => {
    expect(paper(35).courseScores[0]).toMatchObject({ grade: 'D', gpa: 1.6, pass: true });
  });

  it('leaves a school with its own saved scale as it was', () => {
    expect(paper(96, { TH: 26, PR: 70 }, NEB_POLICY.letterGrades).courseScores[0]).toMatchObject({ grade: 'A+', pass: false });
  });
});
