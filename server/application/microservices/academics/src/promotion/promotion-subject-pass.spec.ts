/**
 * A student whose result card says fail must never be suggested as promoted:
 * the card and the suggestion read pass/fail by the same rule.
 */
import { NEB_POLICY } from '@aibrains/shared-types';
import { aggregateTermResults as lambdaAggregate } from '../../../../../lib/result-generation/lambda/shared/term-aggregation';
import { TermAggregationService } from '../results/term-aggregation.service';
import { PromotionBatchService } from './promotion-batch.service';
import { PromotionEvaluatorService } from './promotion-evaluator.service';

const engines: Array<[string, (input: any) => any]> = [
  ['result batch', lambdaAggregate],
  ['academics service', (input) => new TermAggregationService().aggregateTermResults(input)],
];

function card(aggregate: (input: any) => any, schemeType: 'division' | 'letter_gpa', paper: object, score: object) {
  const [row] = aggregate({
    exam: { examId: 'x', schoolId: 's', termId: 't', academicYearId: 'y' },
    examCourses: [{ examCourseId: 'm', courseId: 'm', academicSubject: 'Mathematics', maxMarks: 100, ...paper }],
    examScores: [{ examCourseId: 'm', enrollmentId: 'a', ...score }],
    enrollments: new Map([['a', { enrollmentId: 'a', studentId: 'a' }]]),
    gradingPolicy: {
      policyId: 'p',
      letterGrades: NEB_POLICY.letterGrades,
      schemeType,
      divisions: [{ label: 'Pass', minPercentage: 0 }],
    },
    isTerminalExam: true,
  }).perEnrollment;
  return row;
}

async function suggestion(row: object): Promise<string> {
  const stored = JSON.parse(JSON.stringify({ ...row, cardId: 'c', isTerminalExam: true }));
  const enrollment = { enrollmentId: 'a', studentId: 'a', schoolId: 's', academicYearId: 'y', gradeLevel: '6', status: 'enrolled' };
  const ddb = {
    getClient: async () => ({}),
    queryGSI: async (_client: unknown, index: string) => ({ items: index === 'GSI1' ? [enrollment] : [stored] }),
  };
  const service = new PromotionBatchService(
    ddb as any,
    { publishPromotionBatchEvaluated: async () => undefined } as any,
    { getAcademicYears: async () => [{ yearId: 'y', startDate: '2026-04-14', endDate: '2027-03-31' }] } as any,
    { listPromotionRules: async () => [{ ruleId: 'r', passingThresholdPct: 35, minAttendancePct: 75, subjectsRequired: [] }] } as any,
    new PromotionEvaluatorService(),
    { getStudentAttendanceSummary: async () => ({ attendanceRate: 95 }) } as any,
  );
  const result = await service.evaluate('s', 'y', 'z', '6', {}, { tenantId: 't', userId: 'u', jwtToken: 'x' } as any);
  return result.results[0].suggestedDecision;
}

const split = {
  components: [
    { code: 'TH', label: 'Theory', fullMarks: 75, passMarks: 27 },
    { code: 'PR', label: 'Practical', fullMarks: 25, passMarks: 10 },
  ],
};

describe.each(engines)('promotion suggestion follows the card (%s)', (_engine, aggregate) => {
  it('does not promote a theory fail carried by a high practical', async () => {
    const row = card(aggregate, 'division', split, { rawScore: 44, componentScores: { TH: 20, PR: 24 } });
    expect(row.result).toBe('fail');
    await expect(suggestion(row)).resolves.not.toBe('promoted');
  });

  it('does not promote a mark under the pass mark that still earns a passing letter', async () => {
    const row = card(aggregate, 'division', { passingMarks: 40 }, { rawScore: 37 });
    expect(row.result).toBe('fail');
    await expect(suggestion(row)).resolves.not.toBe('promoted');
  });

  it('promotes a card that says pass, even where the letter band would not', async () => {
    const row = card(aggregate, 'division', { passingMarks: 30 }, { rawScore: 33 });
    expect(row.result).toBe('pass');
    await expect(suggestion(row)).resolves.toBe('promoted');
  });

  it('on a letter card, follows the letter the card shows', async () => {
    await expect(suggestion(card(aggregate, 'letter_gpa', { passingMarks: 30 }, { rawScore: 33 }))).resolves.not.toBe('promoted');
    await expect(suggestion(card(aggregate, 'letter_gpa', { passingMarks: 35 }, { rawScore: 60 }))).resolves.toBe('promoted');
  });
});
