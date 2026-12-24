/**
 * A whole made-up school year (year.json, built by build_year.py) replayed through the
 * real result, promotion, gradebook and attendance code. Every figure is compared with
 * the answer build_year.py worked out on its own. See README.md.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { studentAttendanceMetrics } from '@aibrains/shared-types';
import { aggregateTermResults, buildPaperEligibility } from '../../../../../../lib/result-generation/lambda/shared/term-aggregation';
import { AttendanceService } from '../../attendance/attendance.service';
import { GradesService } from '../../grades/grades.service';
import { GradingPolicyService } from '../../grades/grading-policy.service';
import { PromotionBatchService } from '../../promotion/promotion-batch.service';
import { PromotionEvaluatorService } from '../../promotion/promotion-evaluator.service';
import { TermAggregationService } from '../../results/term-aggregation.service';
import { readFileSync } from 'fs';
import { join } from 'path';

const data = JSON.parse(readFileSync(join(__dirname, 'year.json'), 'utf8'));
const STATUS: Record<string, string> = { P: 'present', A: 'absent', L: 'late', H: 'half_day', E: 'excused' };
const quiet = { debug() {}, warn() {}, log() {}, error() {} };

/** The scale the product seeds for a new school of this kind. */
const seededPolicy = (archetype: string) => ({
  policyId: 'p', ...(GradingPolicyService.prototype as any).buildSeedFromArchetype.call(GradingPolicyService.prototype, archetype), roundingRule: 'nearest',
});

function cardsFor(school: any, exam: any, copy: 'batch' | 'service') {
  const enrollments = new Map<string, any>(exam.enrollments.map((e: any) => [e.enrollmentId, e]));
  const courses = new Map<string, any>(exam.papers.map((p: any) => [p.courseId, { courseId: p.courseId, gradeLevels: [p.courseId.split('-')[1]], requirement: 'compulsory' }]));
  const input: any = {
    exam: { examId: exam.examId, schoolId: school.archetype, termId: 't', academicYearId: 'ay' },
    examCourses: exam.papers, examScores: exam.scores, enrollments, gradingPolicy: seededPolicy(school.archetype),
    isTerminalExam: exam.examType === 'final', isEligible: buildPaperEligibility(exam.papers, courses, new Map(), enrollments),
  };
  const out = copy === 'batch' ? aggregateTermResults(input) : new TermAggregationService().aggregateTermResults(input);
  return new Map<string, any>(out.perEnrollment.map((r: any) => [r.enrollmentId, r] as [string, any]));
}

/** `id field` for every figure that differs from the expected year. */
function cardDifferences(school: any, copy: 'batch' | 'service', fields: string[]) {
  const wrong: string[] = [];
  for (const exam of school.exams) {
    const cards = cardsFor(school, exam, copy);
    expect([...cards.keys()].sort()).toEqual(Object.keys(exam.expected).sort());
    for (const [id, want] of Object.entries<any>(exam.expected)) {
      const got = cards.get(id);
      const actual: any = { total: got.totalScore, max: got.totalMaxMarks, percentage: got.percentage, letter: got.overallGrade, gpa: got.termGpa, result: got.result, division: got.division, rank: got.classRank };
      for (const f of fields) {
        if (!(f in want)) continue;
        const same = f === 'gpa' ? Math.abs(actual[f] - want[f]) < 1e-9 : actual[f] === want[f];
        if (!same) wrong.push(`${exam.examId} ${id} ${f}: got ${actual[f]}, expected ${want[f]}`);
      }
      if (!fields.includes('total')) continue;
      expect(got.courseScores.map((c: any) => c.examCourseId).sort()).toEqual(Object.keys(want.courses).sort());
      for (const c of got.courseScores) {
        const w = want.courses[c.examCourseId];
        const seen = [c.rawScore, c.grade, c.gpa, c.pass];
        const wanted = [w.raw, w.grade, w.gpa, w.pass];
        if (JSON.stringify(seen) !== JSON.stringify(wanted)) wrong.push(`${exam.examId} ${id} ${c.examCourseId}: got ${seen}, expected ${wanted}`);
      }
    }
  }
  return wrong;
}

const recordsOf = (school: any, id: string) => [...school.attendance.records[id]]
  .map((code: string, i: number) => ({ date: school.attendance.schoolDays[i], status: STATUS[code] }))
  .filter((r) => r.status);

/** The attendance figure the year-end suggestion reads. */
async function summaryRate(records: Array<{ date: string; status: string }>): Promise<number> {
  const self = Object.assign(Object.create(AttendanceService.prototype), {
    logger: quiet, studentReadable: async () => true, getStudentAttendance: async () => records,
    dynamoDBClient: { getClient: async () => ({}), queryGSI: async () => ({ items: [] }) },
    countingPolicy: async () => undefined, studentExpectedFields: async () => ({}),
  });
  return (await self.getStudentAttendanceSummary('s', 'school', 'ay', '2026-01-01', '2027-12-31', { tenantId: 't' })).attendanceRate;
}

async function yearEndSuggestions(school: any) {
  const final = school.exams[school.exams.length - 1];
  const cards = cardsFor(school, final, 'batch');
  const out = new Map<string, any>();
  for (const grade of school.grades) {
    const cohort = final.enrollments.filter((e: any) => e.gradeLevel === grade).map((e: any) => ({ ...e, status: 'enrolled' }));
    const ddb = {
      getClient: async () => ({}),
      queryGSI: async (...a: any[]) => ({ items: a[1] === 'GSI1' ? cohort : [{ ...cards.get(a[2].split('#')[1]), cardId: 'c' }] }),
    };
    const rates = new Map<string, number>();
    for (const e of cohort) rates.set(e.studentId, await summaryRate(recordsOf(school, e.studentId)));
    const service = new PromotionBatchService(ddb as never, { publishPromotionBatchEvaluated: async () => {} } as never,
      { getAcademicYears: async () => [{ yearId: 'ay', startDate: '2026-01-01', endDate: '2027-12-31' }], getSchool: async () => ({ enabledGradeLevels: [...school.grades, '12'] }) } as never,
      { listPromotionRules: async () => [{ ruleId: 'r', passingThresholdPct: 35, minAttendancePct: school.attendMin, subjectsRequired: [] }] } as never,
      new PromotionEvaluatorService(), { getStudentAttendanceSummary: async (id: string) => ({ attendanceRate: rates.get(id) }) } as never);
    const res = await service.evaluate('school', 'ay', 'next', grade, {}, { tenantId: 't' } as never);
    for (const r of res.results) out.set(r.enrollmentId, r);
  }
  return out;
}

describe.each<any>(data.schools)("$archetype school year", (school: any) => {
  it.each(['batch', 'service'] as const)('marks, grades, totals, GPA and pass or fail on every card (%s copy)', (copy) => {
    expect(cardDifferences(school, copy, ['total', 'max', 'percentage', 'letter', 'gpa', 'result', 'division'])).toEqual([]);
  });

  it('position on the card is the position within the grade', () => {
    expect(cardDifferences(school, 'batch', ['rank'])).toEqual([]);
  });

  it('year-end suggestion agrees with the final card and the attendance minimum', async () => {
    const got = await yearEndSuggestions(school);
    const wrong = Object.entries<any>(school.yearEnd)
      .filter(([id, w]) => got.get(id).suggestedDecision !== w.decision)
      .map(([id, w]) => `${id} (${w.story}): suggested ${got.get(id).suggestedDecision}, expected ${w.decision}`);
    expect(wrong).toEqual([]);
  });

  it('monthly and yearly attendance totals', () => {
    for (const [id, want] of Object.entries<any>(school.attendance.expected)) {
      const records = recordsOf(school, id);
      const days: string[] = school.attendance.schoolDays.filter((_: string, i: number) => school.attendance.records[id][i] !== ' ');
      const spans: Array<[string, any]> = [['', want.year], ...Object.entries<any>(want.months)];
      for (const [month, w] of spans) {
        const m = studentAttendanceMetrics(days.filter((d) => d.startsWith(month)), records.filter((r) => r.date.startsWith(month)));
        expect([id, month, m.expectedDays, m.recordedDays, m.attendedDays, m.absentDays, m.excusedDays, m.markedRate, m.expectedRate])
          .toEqual([id, month, w.schoolDays, w.recorded, w.attended, w.absent, w.excused, w.markedRate, w.expectedRate]);
      }
    }
  });

  it('the student attendance percentage matches the same counting rules as the monthly report', async () => {
    const wrong: string[] = [];
    for (const [id, want] of Object.entries<any>(school.attendance.expected)) {
      const rate = await summaryRate(recordsOf(school, id));
      if (Math.abs(rate - want.year.markedRate) > 0.051) wrong.push(`${id}: ${rate} vs ${want.year.markedRate}`);
    }
    expect(wrong).toEqual([]);
  });
});

describe('coursework grades: weights, dropped lowest, missing, excused and extra credit', () => {
  it('every gradebook figure', () => {
    const wrong: string[] = [];
    for (const c of data.gradebook) {
      const policy = {
        letterGrades: c.bands.map(([letter, min, gpaPoints, isPassing]: any[]) => ({ letter, minPercentage: min, maxPercentage: 100, gpaPoints, isPassing })),
        roundingRule: 'nearest', minimumPassingGrade: c.passMark,
        categoryWeights: c.categories.map(([categoryId, weight]: any[]) => ({ categoryId, categoryName: categoryId, weight })),
        dropLowestScores: Object.entries(c.drop).map(([categoryId, count]) => ({ categoryId, count })),
      };
      const got = (GradesService.prototype as any).calculateGrade.call(GradesService.prototype, c.entries, policy);
      const seen = got.numericGrade === null ? null : { percentage: got.numericGrade, letter: got.letterGrade, passed: got.isPassing };
      // Within 0.01: the code rounds each category before weighting.
      const same = seen === null || c.expected === null ? seen === c.expected
        : Math.abs(seen.percentage - c.expected.percentage) <= 0.0101 && seen.letter === c.expected.letter && seen.passed === c.expected.passed;
      if (!same) wrong.push(`${c.id}: got ${JSON.stringify(seen)}, expected ${JSON.stringify(c.expected)}`);
    }
    expect(wrong).toEqual([]);
  });
});
