/**
 * The card's "Position" (and highest and average beside each subject) compare a
 * student with their own grade, not with every grade that sat the exam. Tied
 * totals share a position and the next one is skipped (1, 1, 3).
 */
import { NEB_POLICY } from '@aibrains/shared-types';
import { aggregateTermResults as lambdaAggregate } from '../../../../../lib/result-generation/lambda/shared/term-aggregation';
import { TermAggregationService } from './term-aggregation.service';

const engines: Array<[string, (input: any) => any]> = [
  ['result batch', lambdaAggregate],
  ['academics service', (input) => new TermAggregationService().aggregateTermResults(input)],
];

const students: Array<[id: string, grade: string, score: number]> = [
  ['six-a', '6', 90],
  ['six-b', '6', 90],
  ['six-c', '6', 70],
  ['seven-a', '7', 80],
  ['seven-b', '7', 60],
];

describe.each(engines)('position is ranked within the grade (%s)', (_engine, aggregate) => {
  const rows = () => aggregate({
    exam: { examId: 'x', schoolId: 's', termId: 't', academicYearId: 'y' },
    examCourses: [{ examCourseId: 'm', courseId: 'm', maxMarks: 100, passingMarks: 35 }],
    examScores: students.map(([id, , rawScore]) => ({ examCourseId: 'm', enrollmentId: id, rawScore })),
    enrollments: new Map(students.map(([id, gradeLevel]) => [id, { enrollmentId: id, studentId: id, gradeLevel }])),
    gradingPolicy: { policyId: 'p', letterGrades: NEB_POLICY.letterGrades },
    isTerminalExam: false,
  }).perEnrollment as any[];

  it('ranks each grade on its own, ties sharing a position', () => {
    expect(Object.fromEntries(rows().map((r) => [r.enrollmentId, r.classRank]))).toEqual({
      'six-a': 1, 'six-b': 1, 'six-c': 3, 'seven-a': 1, 'seven-b': 2,
    });
  });

  it('gives the highest and average mark of the grade', () => {
    const seven = rows().find((r) => r.enrollmentId === 'seven-b').courseScores[0];
    expect(seven).toMatchObject({ highestInClass: 80, classAverage: 70 });
  });
});
