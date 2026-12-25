/**
 * Term Aggregation — Lambda-local copy of the pure function from
 * `server/application/microservices/academics/src/results/term-aggregation.service.ts`.
 *
 * **DRY note:** this is a deliberate duplicate. The academics-service
 * version is decorated with @Injectable() for NestJS DI; this Lambda
 * version is plain TypeScript. Both must stay in sync; the function
 * logic is identical. Keeping in sync is cheap because:
 *   - The function is deterministic and pure (easy to spot drift in PR diff).
 *   - Any logic change touches both files in the same PR by convention.
 *   - Extracting to a workspace package would trigger the
 *     `edforge_workspace_only_packages_docker_trap` if academics ever
 *     needed it in a Docker build (workspace packages don't resolve in
 *     Docker; Lambdas via esbuild do).
 *
 * V1.5: revisit the workspace-package extraction if other Lambdas need
 * to call the function.
 *
 * Sync anchor: `aggregateTermResults` in academics src ~line 165.
 */

import { letterBandFor, notGradedFloor, numericBands, roundPercent, subjectPassed, type LetterGradeEntryDto, type RoundingRule } from '@aibrains/shared-types';

// ============================================================================
// Local types (decoupled from NestJS / academics service)
// ============================================================================

export interface AggExam {
  examId: string;
  schoolId: string;
  termId: string;
  academicYearId: string;
}

export interface AggExamComponent {
  code: string;
  label?: string;
  fullMarks: number;
  passMarks: number;
}

export interface AggExamCourse {
  examCourseId: string;
  courseId: string;
  academicSubject?: string;
  subjectArea?: string;
  courseName?: string;
  maxMarks: number;
  passingMarks?: number;
  creditHours?: number;
  /** P1.5b — Theory/Practical split; absent for single-component subjects. */
  components?: AggExamComponent[];
}

export interface AggExamScore {
  examCourseId: string;
  enrollmentId: string;
  rawScore: number;
  /** EXM-3 — the student does not sit the paper; it is left off the card. */
  notTaking?: boolean;
  /** P1.5b — per-component marks keyed by component code. */
  componentScores?: Record<string, number>;
  /** B10 — a deleted score (`false`) counts as absent; of two rows for one paper the newest wins. */
  isActive?: boolean;
  updatedAt?: string;
  version?: number;
}

export interface AggComponentScore {
  code: string;
  label?: string;
  fullMarks: number;
  passMarks: number;
  obtained: number;
  pass: boolean;
}

/**
 * Frozen student-identity snapshot denormalized onto the ResultCard at
 * generation time (RC-UX.1). Captured as of issuance so a published report
 * card reads as printed even after later section transfers / name corrections.
 */
export interface StudentIdentity {
  legalName: string;
  preferredName?: string;
  gradeLevel?: string;
  emisStudentId?: string;
  photoUrl?: string;
}

export interface AggEnrollment {
  enrollmentId: string;
  studentId: string;
  gradeLevel?: string;
  studentIdentity?: StudentIdentity;
}

export interface AggGradingPolicy {
  policyId: string;
  policyName?: string;
  minimumPassingGrade?: number;
  letterGrades: LetterGradeEntryDto[];
  roundingRule?: RoundingRule;
  /** P1.5a — 'division' aggregates by percentage band; default 'letter_gpa'. */
  schemeType?: 'letter_gpa' | 'division';
  divisions?: { label: string; minPercentage: number }[];
}

export interface AggregatedCourseScore {
  courseId: string;
  examCourseId: string;
  academicSubject?: string;
  subjectArea?: string;
  courseName?: string;
  rawScore: number;
  maxMarks: number;
  // P1.5c — subject superset
  passMarks?: number;
  pass?: boolean;
  components?: AggComponentScore[];
  highestInClass?: number | null;
  classAverage?: number | null;
  // P1b — Absent / Not-Graded (distinct non-failing state)
  notGraded?: boolean;
  grade: string;
  gpa: number;
  isPassing: boolean;
  isTerminalFail?: boolean;
}

export interface AggregatedEnrollmentRow {
  enrollmentId: string;
  studentId: string;
  schoolId: string;
  examId: string;
  termId: string;
  academicYearId: string;
  courseScores: AggregatedCourseScore[];
  totalScore: number;
  totalMaxMarks: number;
  termGpa: number;
  overallGrade: string;
  percentage?: number;
  division?: string | null;
  result?: 'pass' | 'fail';
  /** P1.5d cohort stat — rank by totalScore (the card "Position"); null = unranked. */
  classRank?: number | null;
  isTerminalExam: boolean;
  studentIdentity?: StudentIdentity;
}

export interface TermAggregationInput {
  exam: AggExam;
  examCourses: AggExamCourse[];
  examScores: AggExamScore[];
  /** enrollmentId → Enrollment (R42: studentId resolution source) */
  enrollments: Map<string, AggEnrollment>;
  gradingPolicy: AggGradingPolicy;
  isTerminalExam: boolean;
  /** B23 — whether the enrollment sits the paper; absent means every paper. */
  isEligible?: (enrollmentId: string, examCourseId: string) => boolean;
}

export interface TermAggregationOutput {
  perEnrollment: AggregatedEnrollmentRow[];
}

// ============================================================================
// Pure helpers
// ============================================================================

/**
 * The school policy's band for a percentage (ACAD-1.B12): rounded once by the
 * policy's rule, then the best band whose floor it reaches. Below every floor
 * still earns the lowest band.
 */
export function deriveLetterForPercentage(
  percentage: number,
  letterGrades: LetterGradeEntryDto[],
  roundingRule?: RoundingRule,
): LetterGradeEntryDto {
  const bands = numericBands(letterGrades);
  if (bands.length === 0) {
    throw new Error('GradingPolicy numeric bands are empty');
  }
  return letterBandFor(percentage, { letterGrades: bands, roundingRule }) ?? bands[bands.length - 1];
}

/** The NG letter a policy without a terminal-fail band falls back to (B13). */
export const DEFAULT_NG_LETTER: LetterGradeEntryDto = {
  letter: 'NG',
  minPercentage: 0,
  maxPercentage: 0,
  gpaPoints: 0,
  isPassing: false,
  isTerminalFail: true,
};

/**
 * B13 — the letter an absent paper earns, independent of band order: the
 * policy's single `isTerminalFail` band; with several, the lowest (then by letter); with
 * none, NG at 0 GPA (never a passing or ordinary failing band).
 */
export function resolveNotGradedLetter(
  letterGrades: LetterGradeEntryDto[],
): LetterGradeEntryDto {
  const terminal = letterGrades.filter((l) => l.isTerminalFail);
  if (terminal.length === 0) return DEFAULT_NG_LETTER;
  return [...terminal].sort((x, y) => x.minPercentage - y.minPercentage || x.letter.localeCompare(y.letter))[0];
}

/** Live scores by enrollment then paper; duplicates resolve to the newest row (B10). */
function indexScoresByEnrollment(
  scores: AggExamScore[],
): Map<string, Map<string, AggExamScore>> {
  const out = new Map<string, Map<string, AggExamScore>>();
  for (const s of scores) {
    if (s.isActive === false) continue;
    let inner = out.get(s.enrollmentId);
    if (!inner) {
      inner = new Map();
      out.set(s.enrollmentId, inner);
    }
    const held = inner.get(s.examCourseId);
    if (!held || isNewer(s, held)) inner.set(s.examCourseId, s);
  }
  return out;
}

function isNewer(a: AggExamScore, b: AggExamScore): boolean {
  const byTime = (a.updatedAt ?? '').localeCompare(b.updatedAt ?? '');
  return byTime > 0 || (byTime === 0 && (a.version ?? 0) > (b.version ?? 0));
}

export interface EligibilityCourse {
  courseId: string;
  gradeLevels?: string[];
  /** compulsory | optional | school_added (shared-types `deriveCourseRequirement`); only optional needs a roster. */
  requirement?: string;
}

export interface EligibilityEnrollment {
  enrollmentId: string;
  studentId: string;
  gradeLevel?: string;
}

/**
 * B23 / D3 — which enrollments sit each paper. A paper whose course is
 * optional, or keeps per-course sections with members, goes to the students
 * on those sections' rosters; any other course (compulsory or school-added,
 * without a roster) goes to every enrollment in its `gradeLevels` (all of
 * them when the course names none), so a school without per-course rosters
 * never gets an empty paper. An unknown course keeps the paper for everyone.
 */
export function buildPaperEligibility(
  examCourses: Array<Pick<AggExamCourse, 'examCourseId' | 'courseId'>>,
  courses: Map<string, EligibilityCourse>,
  rosterByCourse: Map<string, Set<string>>,
  enrollments: Map<string, EligibilityEnrollment>,
): (enrollmentId: string, examCourseId: string) => boolean {
  const rules = new Map<string, (e: EligibilityEnrollment) => boolean>();
  for (const ec of examCourses) {
    const course = courses.get(ec.courseId);
    if (!course) continue;
    const roster = rosterByCourse.get(ec.courseId);
    if (course.requirement === 'optional' || (roster && roster.size > 0)) {
      rules.set(ec.examCourseId, (e) => !!roster?.has(e.studentId));
    } else if (course.gradeLevels && course.gradeLevels.length > 0) {
      const grades = new Set(course.gradeLevels);
      rules.set(ec.examCourseId, (e) => !!e.gradeLevel && grades.has(e.gradeLevel));
    }
  }
  return (enrollmentId, examCourseId) => {
    const rule = rules.get(examCourseId);
    if (!rule) return true;
    const enrollment = enrollments.get(enrollmentId);
    return !!enrollment && rule(enrollment);
  };
}

function computeWeightedTermGpa(
  courseScores: AggregatedCourseScore[],
  examCourseById: Map<string, AggExamCourse>,
): number {
  let weightedSum = 0;
  let totalWeight = 0;
  for (const cs of courseScores) {
    const ec = examCourseById.get(cs.examCourseId);
    const weight = ec?.creditHours ?? 1;
    weightedSum += cs.gpa * weight;
    totalWeight += weight;
  }
  if (totalWeight === 0) return 0;
  return weightedSum / totalWeight;
}

/**
 * Resolve the Division band for an aggregate percentage. Bands are evaluated
 * high→low; the first whose `minPercentage` the student meets wins. Returns
 * null when below the lowest band (caller treats that as no division).
 */
export function deriveDivision(
  percentage: number,
  divisions: { label: string; minPercentage: number }[],
): string | null {
  const sorted = [...divisions].sort((a, b) => b.minPercentage - a.minPercentage);
  for (const band of sorted) {
    if (percentage >= band.minPercentage) return band.label;
  }
  return null;
}

/**
 * Build one aggregated course-score row (P1.5b/c, P1b). Mirrors the academics
 * service `buildCourseScore`; keep both in sync. Handles missing-score Absent,
 * the component breakdown + per-component pass, subject pass, and the superset
 * columns. `highestInClass` is null (cohort compute is V1.5, §4.8).
 */
function buildCourseScore(
  ec: AggExamCourse,
  score: AggExamScore | undefined,
  letterGrades: LetterGradeEntryDto[],
  ngEntry: LetterGradeEntryDto,
  roundingRule?: RoundingRule,
): AggregatedCourseScore {
  const subjectIdentity = {
    courseId: ec.courseId,
    examCourseId: ec.examCourseId,
    academicSubject: ec.academicSubject,
    subjectArea: ec.subjectArea,
    courseName: ec.courseName,
    maxMarks: ec.maxMarks,
    passMarks: ec.passingMarks,
    highestInClass: null,
    classAverage: null,
  };

  if (score === undefined) {
    return {
      ...subjectIdentity,
      rawScore: 0,
      notGraded: true,
      pass: false,
      grade: ngEntry.letter,
      gpa: ngEntry.gpaPoints,
      isPassing: ngEntry.isPassing,
      isTerminalFail: ngEntry.isTerminalFail,
    };
  }

  const components = ec.components?.map((c) => {
    const obtained = score.componentScores?.[c.code] ?? 0;
    return {
      code: c.code,
      label: c.label,
      fullMarks: c.fullMarks,
      passMarks: c.passMarks,
      obtained,
      pass: obtained >= c.passMarks,
    };
  });

  const subjectPass = components && components.length > 0
    ? components.every((c) => c.pass)
    : score.rawScore >= (ec.passingMarks ?? 0);

  const percentage = ec.maxMarks > 0 ? (score.rawScore / ec.maxMarks) * 100 : 0;
  // Where NG has a range (`notGradedFloor`), a failed part is NG too, and an
  // NG paper never counts as passed, whatever its pass mark says.
  const ng = notGradedFloor(letterGrades);
  const banded = deriveLetterForPercentage(percentage, letterGrades, roundingRule);
  const notGraded = !!ng && (banded.letter === ng.letter || (!!components?.length && !subjectPass));
  const letter = notGraded ? ng : banded;

  return {
    ...subjectIdentity,
    rawScore: score.rawScore,
    components,
    pass: subjectPass && !notGraded,
    grade: letter.letter,
    gpa: letter.gpaPoints,
    isPassing: letter.isPassing,
    isTerminalFail: letter.isTerminalFail,
  };
}

/** A student is compared with their own grade only, never with every grade that sat the exam. */
function applyCohortStatsByGrade(
  rows: AggregatedEnrollmentRow[],
  enrollments: Map<string, { gradeLevel?: string }>,
): void {
  const grades = new Map<string | undefined, AggregatedEnrollmentRow[]>();
  for (const row of rows) {
    const grade = enrollments.get(row.enrollmentId)?.gradeLevel;
    const cohort = grades.get(grade);
    if (cohort) cohort.push(row);
    else grades.set(grade, [row]);
  }
  grades.forEach(applyCohortStats);
}

/**
 * P1.5d — cohort post-aggregation pass (mirrors the academics service copy; keep
 * in sync). Mutates rows in place: `courseScores[].highestInClass` (H.M., top
 * obtained per subject across graded rows), `classAverage` (the mean obtained
 * mark per subject across graded rows, one decimal) + `classRank` (the card "Position",
 * by totalScore desc, competition ranking; fully-absent rows left null).
 */
function applyCohortStats(rows: AggregatedEnrollmentRow[]): void {
  const highest = new Map<string, number>();
  const totals = new Map<string, { sum: number; count: number }>();
  for (const row of rows) {
    for (const cs of row.courseScores) {
      if (cs.notGraded) continue;
      const cur = highest.get(cs.examCourseId);
      if (cur === undefined || cs.rawScore > cur) highest.set(cs.examCourseId, cs.rawScore);
      const t = totals.get(cs.examCourseId) ?? { sum: 0, count: 0 };
      t.sum += cs.rawScore;
      t.count++;
      totals.set(cs.examCourseId, t);
    }
  }
  for (const row of rows) {
    for (const cs of row.courseScores) {
      cs.highestInClass = highest.get(cs.examCourseId) ?? null;
      const t = totals.get(cs.examCourseId);
      cs.classAverage = t ? Math.round((t.sum / t.count) * 10) / 10 : null;
    }
  }
  const rankable = rows.filter((r) => r.courseScores.some((cs) => !cs.notGraded));
  const sorted = [...rankable].sort((a, b) => b.totalScore - a.totalScore);
  let rank = 0;
  let prev: number | null = null;
  let seen = 0;
  for (const row of sorted) {
    seen++;
    if (prev === null || row.totalScore !== prev) {
      rank = seen;
      prev = row.totalScore;
    }
    row.classRank = rank;
  }
}

// ============================================================================
// Main aggregation — pure function
// ============================================================================

export function aggregateTermResults(input: TermAggregationInput): TermAggregationOutput {
  const { exam, examCourses, examScores, enrollments, gradingPolicy, isTerminalExam } = input;

  if (gradingPolicy.letterGrades.length === 0) {
    throw new Error(
      `GradingPolicy ${gradingPolicy.policyId} has no letterGrades; cannot aggregate`,
    );
  }

  const examCourseById = new Map<string, AggExamCourse>(
    examCourses.map((ec) => [ec.examCourseId, ec]),
  );
  const scoresByEnrollment = indexScoresByEnrollment(examScores);
  const ngEntry = resolveNotGradedLetter(gradingPolicy.letterGrades);

  const perEnrollment: AggregatedEnrollmentRow[] = [];

  for (const [enrollmentId, enrollment] of enrollments.entries()) {
    const enrollmentScores = scoresByEnrollment.get(enrollmentId);
    // EXM-3 — a paper the student does not take is left off, like one they are not eligible for.
    const papers = examCourses.filter((ec) =>
      (!input.isEligible || input.isEligible(enrollmentId, ec.examCourseId))
      && !enrollmentScores?.get(ec.examCourseId)?.notTaking);
    if (papers.length === 0 && examCourses.length > 0) continue;

    const courseScores: AggregatedCourseScore[] = [];
    let totalScore = 0;
    let totalMaxMarks = 0;

    for (const ec of papers) {
      const score = enrollmentScores?.get(ec.examCourseId);
      const cs = buildCourseScore(ec, score, gradingPolicy.letterGrades, ngEntry, gradingPolicy.roundingRule);
      courseScores.push(cs);
      totalMaxMarks += ec.maxMarks;
      if (!cs.notGraded) totalScore += cs.rawScore;
    }

    const termGpa = computeWeightedTermGpa(courseScores, examCourseById);
    const overallPercentage = totalMaxMarks > 0 ? (totalScore / totalMaxMarks) * 100 : 0;
    const overallLetter = deriveLetterForPercentage(
      overallPercentage,
      gradingPolicy.letterGrades,
      gradingPolicy.roundingRule,
    );

    // P1.5a/b — division scheme: pass requires every subject to pass (each
    // component ≥ its passMarks when split; ungraded counts as fail). The
    // per-subject `pass` flag from buildCourseScore already encodes this.
    let division: string | null | undefined;
    let result: 'pass' | 'fail' | undefined;
    if (gradingPolicy.schemeType === 'division') {
      const allPassed = courseScores.every((cs) => subjectPassed(cs, 'division'));
      result = allPassed ? 'pass' : 'fail';
      division = allPassed
        ? deriveDivision(overallPercentage, gradingPolicy.divisions ?? [])
        : null;
    }

    perEnrollment.push({
      enrollmentId,
      studentId: enrollment.studentId,                 // R42: from Enrollment, not ExamScore
      schoolId: exam.schoolId,
      examId: exam.examId,
      termId: exam.termId,
      academicYearId: exam.academicYearId,
      courseScores,
      totalScore,
      totalMaxMarks,
      termGpa,
      overallGrade: overallLetter.letter,
      percentage: roundPercent(overallPercentage, gradingPolicy.roundingRule),
      division,
      result,
      isTerminalExam,
      studentIdentity: enrollment.studentIdentity,
    });
  }

  applyCohortStatsByGrade(perEnrollment, enrollments);

  return { perEnrollment };
}
