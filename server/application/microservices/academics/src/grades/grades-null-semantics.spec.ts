/**
 * #1795 — nothing scored is no grade (null, not 0%) and a missing pass mark is
 * "not judged" (null), never a US-style 60. Overview averages are null on empty sets.
 */
jest.mock('@app/auth/token-vending-machine', () => ({ TokenVendingMachine: jest.fn() }), { virtual: true });
jest.mock('@app/auth', () => ({}), { virtual: true });
jest.mock('@app/logger', () => ({ LoggingService: jest.fn() }), { virtual: true });
import { GradesService } from './grades.service';
import { summarizeGradeOverview } from './grade-overview';
import { NEB_POLICY } from '@aibrains/shared-types';

type Assignment = {
  assignmentId: string;
  assignmentName: string;
  assignmentType: string;
  possiblePoints: number;
  earnedPoints?: number;
  isMissing?: boolean;
  isExcused?: boolean;
  categoryId?: string;
};

const assignment = (over: Partial<Assignment> = {}): Assignment => ({
  assignmentId: 'a1',
  assignmentName: 'A1',
  assignmentType: 'homework',
  possiblePoints: 100,
  categoryId: 'hw',
  ...over,
});

const policy = (over: Record<string, any> = {}) =>
  ({
    letterGrades: NEB_POLICY.letterGrades,
    minimumPassingGrade: 35,
    roundingRule: undefined,
    categoryWeights: [],
    ...over,
  }) as any;

const scale = {
  letterGrades: NEB_POLICY.letterGrades,
  minimumPassingGrade: 35,
  roundingRule: undefined,
} as any;

describe('grades null semantics', () => {
  const svc = Object.create(GradesService.prototype) as GradesService;

  it('returns null numeric grade and passing state for no assignments', () => {
    const result = svc.calculateGrade([], policy());

    expect(result.numericGrade).toBeNull();
    expect(result.isPassing).toBeNull();
  });

  it('returns null for only stub assignments', () => {
    const result = svc.calculateGrade(
      [assignment({ assignmentId: 'a1' }), assignment({ assignmentId: 'a2' })],
      policy(),
    );

    expect(result.numericGrade).toBeNull();
    expect(result.isPassing).toBeNull();
    expect(result.letterGrade).toBeUndefined();
  });

  it('returns null for only excused assignments', () => {
    const result = svc.calculateGrade(
      [assignment({ assignmentId: 'e1', isExcused: true })],
      policy(),
    );

    expect(result.numericGrade).toBeNull();
    expect(result.isPassing).toBeNull();
  });

  it('returns null when every weighted category contains only stubs', () => {
    const result = svc.calculateGrade(
      [
        assignment({ assignmentId: 'hw1', categoryId: 'hw' }),
        assignment({ assignmentId: 'ex1', categoryId: 'ex' }),
      ],
      policy({
        categoryWeights: [
          { categoryId: 'hw', categoryName: 'Homework', weight: 40 },
          { categoryId: 'ex', categoryName: 'Exam', weight: 60 },
        ],
      }),
    );

    expect(result.numericGrade).toBeNull();
    expect(result.isPassing).toBeNull();
  });

  it('judges simple grades against the policy pass mark', () => {
    const failing = svc.calculateGrade([assignment({ earnedPoints: 30 })], policy());
    const passing = svc.calculateGrade([assignment({ earnedPoints: 40 })], policy());

    expect(failing.numericGrade).toBe(30);
    expect(failing.isPassing).toBe(false);
    expect(passing.isPassing).toBe(true);
  });

  it('uses the school policy minimum passing grade instead of a US default', () => {
    const result = svc.calculateGrade(
      [assignment({ earnedPoints: 33 })],
      policy({ minimumPassingGrade: 32 }),
    );

    expect(result.numericGrade).toBe(33);
    expect(result.isPassing).toBe(true);
  });

  it('does not judge passing when no policy is provided', () => {
    const result = svc.calculateGrade([assignment({ earnedPoints: 55 })], null);

    expect(result.numericGrade).toBe(55);
    expect(result.isPassing).toBeNull();
    expect(result.letterGrade).toBeUndefined();
  });

  it('does not judge passing when the policy has no minimum passing grade', () => {
    const result = svc.calculateGrade(
      [assignment({ earnedPoints: 55 })],
      policy({ minimumPassingGrade: undefined }),
    );

    expect(result.numericGrade).toBe(55);
    expect(result.isPassing).toBeNull();
  });

  it('scores a missing assignment as zero rather than blank', () => {
    const result = svc.calculateGrade(
      [assignment({ assignmentId: 'm1', possiblePoints: 50, isMissing: true })],
      policy(),
    );

    expect(result.numericGrade).toBe(0);
    expect(result.isPassing).toBe(false);
  });

  it('returns null overview averages and completion rate for empty data', () => {
    const overview = summarizeGradeOverview([], [], scale);

    expect(overview.averageGrade).toBeNull();
    expect(overview.averageGpa).toBeNull();
    expect(overview.passRate).toBeNull();
    expect(overview.totalStudentsGraded).toBe(0);
    expect(overview.gradingProgress.completionRate).toBeNull();
    expect(overview.assessmentBreakdown.formative.avgScore).toBeNull();
  });

  it('keeps overview average and pass rate null when numeric grades are null', () => {
    const rows = [
      {
        studentId: 's1',
        courseId: 'c1',
        courseName: 'Course',
        sectionId: 'sec1',
        numericGrade: null,
        letterGrade: undefined,
        gpaPoints: null,
        assignments: [assignment({ assignmentId: 'a1' })],
      },
      {
        studentId: 's2',
        courseId: 'c1',
        courseName: 'Course',
        sectionId: 'sec1',
        numericGrade: null,
        letterGrade: undefined,
        gpaPoints: null,
        assignments: [assignment({ assignmentId: 'a2' })],
      },
    ] as any;

    const overview = summarizeGradeOverview(rows, [], scale);

    expect(overview.averageGrade).toBeNull();
    expect(overview.passRate).toBeNull();
  });

  it('summarizes a scored grade row in the overview', () => {
    const rows = [
      {
        studentId: 's1',
        courseId: 'c1',
        courseName: 'Course',
        sectionId: 'sec1',
        numericGrade: 80,
        letterGrade: 'B',
        gpaPoints: 3,
        assignments: [assignment({ earnedPoints: 80 })],
      },
    ] as any;

    const overview = summarizeGradeOverview(rows, [], scale);

    expect(overview.averageGrade).toBe(80);
    expect(overview.passRate).toBe(100);
  });
});