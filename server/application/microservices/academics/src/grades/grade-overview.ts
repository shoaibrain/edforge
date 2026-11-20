import type { AssignmentGrade, Grade } from '../common/entities/grade.entity';
import type { CourseSection } from '../common/entities/course.entity';
import { letterBandFor, roundPercent } from '@aibrains/shared-types';
import { hasScoredAssignment, type EffectiveGradeScale } from './grading-policy-math';

interface CourseResult {
  courseId: string;
  courseName: string;
  numericGrade: number;
  letterGrade: string | null;
  isPassing: boolean;
}

export interface GradeOverviewResponse {
  totalStudentsGraded: number;
  averageGpa: number;
  averageGrade: number;
  passRate: number;
  atRiskCount: number;
  gradeDistribution: { range: string; count: number }[];
  coursePerformance: {
    courseId: string;
    courseName: string;
    sectionCount: number;
    studentCount: number;
    avgGrade: number;
    avgGpa: number;
    passRate: number;
  }[];
  atRiskStudents: {
    studentId: string;
    studentName: string;
    courseId: string;
    courseName: string;
    numericGrade: number;
    letterGrade: string | null;
    courses: CourseResult[];
  }[];
  totalSections: number;
  sectionsWithGrades: number;
  assessmentBreakdown: {
    formative: { count: number; avgScore: number };
    summative: { count: number; avgScore: number };
    unclassified: { count: number; avgScore: number };
  };
  gradingProgress: {
    totalAssignmentEntries: number;
    gradedEntries: number;
    ungradedStubs: number;
    completionRate: number;
  };
  categoryPerformance: {
    categoryId: string;
    categoryName: string;
    assignmentCount: number;
    avgScore: number;
  }[];
}

interface Totals {
  sum: number;
  count: number;
}

interface StudentResult {
  score: Totals;
  gpa: Totals;
  /** False when every course is pre-primary: shown with marks, never passed or failed. */
  judged: boolean;
  lowestFailure?: Omit<GradeOverviewResponse['atRiskStudents'][number], 'courses'>;
  terminalLetter?: string;
  studentName?: string;
}

const emptyTotals = (): Totals => ({ sum: 0, count: 0 });
const emptyStudent = (judged = false): StudentResult => ({ score: emptyTotals(), gpa: emptyTotals(), judged });
const average = ({ sum, count }: Totals): number => count > 0 ? sum / count : 0;
const rate = (n: number, total: number): number => total > 0 ? n * 100 / total : 0;
const roundedAverage = (totals: Totals): number => roundPercent(average(totals));

function add(totals: Totals, value: number): void {
  totals.sum += value;
  totals.count++;
}

function addResult(target: StudentResult, source: StudentResult): void {
  add(target.score, average(source.score));
  if (source.gpa.count > 0) add(target.gpa, average(source.gpa));
  target.judged ||= source.judged;
  target.terminalLetter ??= source.terminalLetter;
  if (source.lowestFailure && (
    !target.lowestFailure || source.lowestFailure.numericGrade < target.lowestFailure.numericGrade
  )) {
    target.lowestFailure = source.lowestFailure;
  }
}

function summarizeStudents(results: Iterable<StudentResult>) {
  const scores = emptyTotals();
  const gpas = emptyTotals();
  let passing = 0;
  let judged = 0;
  for (const result of results) {
    add(scores, average(result.score));
    if (result.gpa.count > 0) add(gpas, average(result.gpa));
    if (!result.judged) continue;
    judged++;
    if (!result.lowestFailure) passing++;
  }
  return { averageGrade: average(scores), averageGpa: average(gpas), passRate: rate(passing, judged) };
}

export function summarizeGradeOverview(
  grades: readonly Grade[],
  sections: readonly CourseSection[],
  policy: EffectiveGradeScale,
  unjudgedCourseIds: ReadonlySet<string> = new Set(),
): GradeOverviewResponse {
  const bands = [...policy.letterGrades].sort((a, b) => b.minPercentage - a.minPercentage);
  const terminalLetters = new Set(bands.filter(band => band.isTerminalFail).map(band => band.letter));
  const findBand = (score: number) => letterBandFor(score, policy);
  const distribution = bands.map(band => ({
    range: band.isTerminalFail ? band.letter : `${band.letter} (${band.minPercentage}-${band.maxPercentage})`,
    count: 0,
  }));
  const buckets = new Map(bands.map((band, index) => [band.letter, distribution[index]]));
  const courseNames = new Map<string, string>();
  for (const section of sections) {
    if (section.courseName && !courseNames.has(section.courseId)) courseNames.set(section.courseId, section.courseName);
  }
  const courseMap = new Map<string, { name: string; sections: Set<string>; students: Map<string, StudentResult> }>();
  const gradedSections = new Set<string>();
  const assessment = { formative: emptyTotals(), summative: emptyTotals(), unclassified: emptyTotals() };
  const categories = new Map<string, { name: string; totals: Totals }>();
  let gradedEntries = 0;
  let ungradedStubs = 0;

  function collectAssignment(assignment: AssignmentGrade): void {
    if (assignment.isExcused) return;
    if (!hasScoredAssignment(assignment)) {
      ungradedStubs++;
      return;
    }
    gradedEntries++;
    const percentage = assignment.isMissing || !assignment.possiblePoints
      ? 0
      : ((assignment.earnedPoints ?? 0) / assignment.possiblePoints) * 100;
    add(assessment[assignment.assessmentCategory ?? 'unclassified'], percentage);
    const id = assignment.categoryId || 'uncategorized';
    let category = categories.get(id);
    if (!category) {
      category = { name: assignment.assignmentType || id, totals: emptyTotals() };
      categories.set(id, category);
    }
    add(category.totals, percentage);
  }

  for (const grade of grades) {
    for (const assignment of grade.assignments ?? []) collectAssignment(assignment);
    const numeric = grade.numericGrade;
    if (numeric == null || !Number.isFinite(numeric)) continue;
    // Older numeric-only rows omit assignments. An explicit list can contain placeholders.
    if (grade.assignments && !grade.assignments.some(hasScoredAssignment)) continue;

    const score = roundPercent(numeric, policy.roundingRule);
    const terminal = grade.letterGrade && terminalLetters.has(grade.letterGrade) ? grade.letterGrade : undefined;
    const courseName = grade.courseName || courseNames.get(grade.courseId) || grade.courseId;
    let course = courseMap.get(grade.courseId);
    if (!course) {
      course = { name: courseName, sections: new Set(), students: new Map() };
      courseMap.set(grade.courseId, course);
    }
    if (grade.sectionId) {
      course.sections.add(grade.sectionId);
      gradedSections.add(grade.sectionId);
    }

    let result = course.students.get(grade.studentId);
    if (!result) {
      result = emptyStudent(!unjudgedCourseIds.has(grade.courseId));
      course.students.set(grade.studentId, result);
    }
    add(result.score, score);
    if (grade.gpaPoints != null && Number.isFinite(grade.gpaPoints)) add(result.gpa, grade.gpaPoints);
    result.terminalLetter ??= terminal;
    result.studentName ||= grade.studentName;
  }

  const students = new Map<string, StudentResult & { courses: CourseResult[] }>();
  const coursePerformance: GradeOverviewResponse['coursePerformance'] = [];
  for (const [courseId, course] of courseMap) {
    // A course is passed or failed on the student's average across its terms and sections.
    for (const [studentId, result] of course.students) {
      const score = roundPercent(average(result.score), policy.roundingRule);
      if (result.judged && (result.terminalLetter || score < policy.minimumPassingGrade)) {
        result.lowestFailure = {
          studentId,
          studentName: result.studentName || studentId.slice(0, 8),
          courseId,
          courseName: course.name,
          numericGrade: score,
          letterGrade: result.terminalLetter || findBand(score)?.letter || null,
        };
      }
    }
    const summary = summarizeStudents(course.students.values());
    coursePerformance.push({
      courseId,
      courseName: course.name,
      sectionCount: course.sections.size,
      studentCount: course.students.size,
      avgGrade: summary.averageGrade,
      avgGpa: summary.averageGpa,
      passRate: summary.passRate,
    });
    for (const [studentId, result] of course.students) {
      let student = students.get(studentId);
      if (!student) {
        student = { ...emptyStudent(), courses: [] };
        students.set(studentId, student);
      }
      addResult(student, result);
      const score = roundPercent(average(result.score), policy.roundingRule);
      student.courses.push({
        courseId,
        courseName: course.name,
        numericGrade: score,
        letterGrade: result.terminalLetter ?? findBand(score)?.letter ?? null,
        isPassing: !result.lowestFailure,
      });
    }
  }

  const atRiskStudents: GradeOverviewResponse['atRiskStudents'] = [];
  for (const student of students.values()) {
    const score = roundPercent(average(student.score), policy.roundingRule);
    const letter = student.terminalLetter ?? findBand(score)?.letter;
    const bucket = letter && buckets.get(letter);
    if (bucket) bucket.count++;
    if (student.lowestFailure) atRiskStudents.push({ ...student.lowestFailure, courses: student.courses });
  }

  const assessmentSummary = (totals: Totals) => ({ count: totals.count, avgScore: roundedAverage(totals) });
  const totalAssignmentEntries = gradedEntries + ungradedStubs;
  return {
    ...summarizeStudents(students.values()),
    totalStudentsGraded: students.size,
    atRiskCount: atRiskStudents.length,
    gradeDistribution: distribution,
    coursePerformance: coursePerformance.sort((a, b) => b.avgGrade - a.avgGrade),
    atRiskStudents: atRiskStudents.sort((a, b) => a.numericGrade - b.numericGrade),
    totalSections: sections.length,
    sectionsWithGrades: gradedSections.size,
    assessmentBreakdown: {
      formative: assessmentSummary(assessment.formative),
      summative: assessmentSummary(assessment.summative),
      unclassified: assessmentSummary(assessment.unclassified),
    },
    gradingProgress: {
      totalAssignmentEntries,
      gradedEntries,
      ungradedStubs,
      completionRate: roundPercent(rate(gradedEntries, totalAssignmentEntries)),
    },
    categoryPerformance: Array.from(categories, ([categoryId, { name, totals }]) => ({
      categoryId,
      categoryName: name,
      assignmentCount: totals.count,
      avgScore: roundedAverage(totals),
    })).sort((a, b) => b.avgScore - a.avgScore),
  };
}
