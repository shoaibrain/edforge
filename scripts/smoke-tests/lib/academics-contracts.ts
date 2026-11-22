/**
 * Request bodies for the Academics and Identity routes the QA scripts and
 * the older regression suites call, each built through the shared-types Zod
 * schema the controller validates with (`schema.parse`), so a body that no
 * longer meets the contract fails here, in `npm run test:scripts`, instead
 * of as a 400 in production. Plus the pure fixtures the suites need: an
 * EMIS school code, an academic-year window that cannot overlap, grade codes
 * taken from the school's `enabledGradeLevels`, the result-card oracle and
 * the grade-overview recomputation.
 */
import {
  admissionSchema,
  assessmentRefSchema,
  batchEnrollStudentsInSectionSchema,
  bulkExamScoreSchema,
  bulkFinalizeParamsSchema,
  bulkRecordGradeSchema,
  bulkUnfinalizeParamsSchema,
  changeGlobalRoleSchema,
  closeSectionSchema,
  createAcademicYearSchema,
  createBellScheduleSchema,
  createCalendarSchema,
  createCourseSchema,
  createExamCourseSchema,
  createExamSchema,
  createGradingPolicySchema,
  createSectionAttendanceSchema,
  createSectionSchema,
  createSiblingDismissalSchema,
  examStatusTransitionSchema,
  iemisSchoolCodeSchema,
  isPrePrimary,
  letterBandFor,
  markNoShowSchema,
  moveStudentBetweenSectionsSchema,
  numericBands,
  reEnrollStudentSchema,
  reopenSectionSchema,
  roundPercent,
  saveImportMappingSchema,
  setLocalSubjectReplacementSchema,
  transferStudentSchema,
  updateAssessmentSchema,
  updateCalendarSchema,
  updateGradingPolicySchema,
  withdrawStudentSchema,
  type RoundingRule,
} from '@aibrains/shared-types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let emisSequence = 0;

/** A 10-digit IEMIS school code (PABSON requires one at school create, unique per tenant), unique per seed. */
export function emisSchoolCodeFor(seed: number = Date.now() + emisSequence++): string {
  const digits = String(Math.abs(Math.trunc(seed))).slice(-9).padStart(9, '0');
  return iemisSchoolCodeSchema.parse(`9${digits}`);
}

const DAY_MS = 86_400_000;
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** The shared-types BS converter covers dates up to about BS 2090; a window past it would break the BS display of the year. */
export const LATEST_WINDOW_END = '2034-03-01';

/**
 * A `days`-long window that overlaps none of the school's academic years:
 * the day after the latest year ends (or `notBefore`, if later). Two years
 * whose ranges overlap are refused (AY_DATE_RANGE_OVERLAP).
 */
export function nonOverlappingWindow(
  existing: ReadonlyArray<{ startDate?: string; endDate?: string }>,
  days: number,
  notBefore: string,
): { startDate: string; endDate: string } {
  const latest = existing.map((y) => y.endDate).filter((d): d is string => !!d).sort().pop();
  const after = latest ? addDays(latest.slice(0, 10), 1) : notBefore;
  const startDate = after > notBefore ? after : notBefore;
  const endDate = addDays(startDate, days - 1);
  if (endDate > LATEST_WINDOW_END) throw new Error(`No free academic-year window before ${LATEST_WINDOW_END}`);
  for (const y of existing) {
    if (y.startDate && y.endDate && startDate <= y.endDate.slice(0, 10) && y.startDate.slice(0, 10) <= endDate) {
      throw new Error('The window overlaps an existing academic year');
    }
  }
  return { startDate, endDate };
}

/**
 * A grade code exactly as the school enables it (a course with `06` is
 * refused against a school's `6`): the first enabled grade that is not
 * pre-primary, unless `wanted` is one of the school's codes.
 */
export function schoolGrade(enabledGradeLevels: readonly string[] | undefined, wanted?: string): string {
  const enabled = enabledGradeLevels ?? [];
  if (!enabled.length) throw new Error('The school has no enabledGradeLevels');
  if (wanted !== undefined) {
    if (!enabled.includes(wanted)) throw new Error('The requested grade is not one of the school\'s enabledGradeLevels');
    return wanted;
  }
  return enabled.find((g) => !isPrePrimary(g)) ?? enabled[0];
}

/** The school's codes for each wanted grade (`'06'` → `'6'` when the school uses `6`), keeping the school's spelling. */
export function schoolGradesFor(enabledGradeLevels: readonly string[], wanted: readonly string[]): string[] {
  const norm = (g: string) => g.trim().toUpperCase().replace(/^0+(?=\d)/, '');
  return wanted.map((w) => enabledGradeLevels.find((e) => norm(e) === norm(w))).filter((g): g is string => !!g);
}

/**
 * A grade with no active enrollment in the year, so the result batch of a
 * QA exam scoped to it writes cards for the QA students only.
 */
export function isolatedGrade(enabledGradeLevels: readonly string[], enrolledGrades: readonly (string | undefined)[]): string | undefined {
  const taken = new Set(enrolledGrades.filter((g): g is string => !!g));
  return enabledGradeLevels.find((g) => !isPrePrimary(g) && !taken.has(g));
}

export const qaLabel = (runId: string) => `W1QA-${runId}`;

// ---------------------------------------------------------------------------
// Academics bodies
// ---------------------------------------------------------------------------

export function courseBody(a: { schoolId: string; runId: string; grade: string; suffix?: string; academicYearId?: string }) {
  return createCourseSchema.parse({
    courseCode: `W1Q${a.runId}${a.suffix ?? ''}`.slice(0, 20),
    courseName: `${qaLabel(a.runId)} course${a.suffix ? ` ${a.suffix}` : ''}`,
    schoolId: a.schoolId,
    gradeLevels: [a.grade],
    credits: 1,
    courseType: 'required',
    typicalDuration: 'year',
    ...(a.academicYearId && { academicYearId: a.academicYearId }),
  });
}

export function sectionBody(a: { courseId: string; schoolId: string; academicYearId: string; teacherId: string; sectionNumber: string; maxEnrollment?: number }) {
  return createSectionSchema.parse({
    courseId: a.courseId,
    schoolId: a.schoolId,
    academicYearId: a.academicYearId,
    sectionNumber: a.sectionNumber,
    primaryTeacherId: a.teacherId,
    maxEnrollment: a.maxEnrollment ?? 40,
  });
}

export function admissionBody(a: { schoolId: string; grade: string; entryDate: string; runId: string; index: number; requestId: string }) {
  const letters = (n: number) => String.fromCharCode(65 + (n % 26)) + String.fromCharCode(65 + Math.floor(n / 26) % 26);
  return admissionSchema.parse({
    requestId: a.requestId,
    student: {
      firstName: `Qa${letters(a.index)}`,
      lastName: `W1qa${a.runId.toLowerCase()}`,
      dateOfBirth: '2012-01-15',
      gender: a.index % 2 ? 'female' : 'male',
      schoolId: a.schoolId,
      currentGradeLevel: a.grade,
    },
    enrollment: { gradeLevel: a.grade, enrollmentDate: a.entryDate },
    confirmNewStudent: true,
  });
}

export const batchEnrollBody = (studentIds: string[]) => batchEnrollStudentsInSectionSchema.parse({ studentIds });
export const moveBody = (toSectionId: string, runId: string) => moveStudentBetweenSectionsSchema.parse({ toSectionId, reason: qaLabel(runId) });
export const closeBody = (runId: string) => closeSectionSchema.parse({ reason: 'other', note: qaLabel(runId), endRemaining: true });
export const reopenBody = (runId: string) => reopenSectionSchema.parse({ note: qaLabel(runId) });

export const withdrawBody = (date: string, runId: string) => withdrawStudentSchema.parse({
  withdrawalDate: date, reason: qaLabel(runId), exitWithdrawTypeDescriptor: 'Other',
});
export const transferBody = (newSchoolId: string, date: string, runId: string) => transferStudentSchema.parse({
  newSchoolId, effectiveDate: date, transferReason: qaLabel(runId),
});
export const noShowBody = (runId: string) => markNoShowSchema.parse({ notes: qaLabel(runId) });
export const reEnrollBody = (grade: string, entryDate: string, runId: string) => reEnrollStudentSchema.parse({ gradeLevel: grade, entryDate, notes: qaLabel(runId) });

export const importMappingBody = (runId: string) => saveImportMappingSchema.parse({
  label: qaLabel(runId),
  columns: { firstName: 'First name', lastName: 'Last name', dateOfBirth: 'DOB', gradeLevel: 'Class' },
});

export const localSubjectBody = (replacedBy: { courseId: string } | { academicSubject: string } | null, expectedVersion: number) =>
  setLocalSubjectReplacementSchema.parse({ replacedBy, expectedVersion });

export const siblingDismissalBody = (studentIds: string[]) => createSiblingDismissalSchema.parse({ studentIds });

export const sectionAttendanceBody = (a: { studentId: string; sectionId: string; schoolId: string; date: string; academicYearId: string }) =>
  createSectionAttendanceSchema.parse({ ...a, status: 'absent' });

export function bulkGradesBody(a: {
  schoolId: string; sectionId: string; courseId: string; termId: string; academicYearId: string; teacherId: string;
  assignmentId: string; assignmentName: string; possiblePoints: number; marks: Array<{ studentId: string; earnedPoints: number }>;
}) {
  return bulkRecordGradeSchema.parse({
    schoolId: a.schoolId,
    sectionId: a.sectionId,
    courseId: a.courseId,
    termId: a.termId,
    academicYearId: a.academicYearId,
    teacherId: a.teacherId,
    assignment: { assignmentId: a.assignmentId, assignmentName: a.assignmentName, assignmentType: 'test', possiblePoints: a.possiblePoints, assessmentCategory: 'summative' },
    grades: a.marks.map((m) => ({ studentId: m.studentId, earnedPoints: m.earnedPoints })),
  });
}

export const assessmentRef = (a: { schoolId: string; sectionId: string; courseId: string; termId: string }) => assessmentRefSchema.parse(a);
export const updateAssessmentBody = (ref: { schoolId: string; sectionId: string; courseId: string; termId: string }, possiblePoints: number) =>
  updateAssessmentSchema.parse({ ...ref, possiblePoints });
export const finalizeBody = (a: { sectionId: string; termId: string; schoolId: string }) => bulkFinalizeParamsSchema.parse(a);
export const unfinalizeBody = (a: { sectionId: string; termId: string; schoolId: string }, runId: string) =>
  bulkUnfinalizeParamsSchema.parse({ ...a, reason: qaLabel(runId) });

// ---------------------------------------------------------------------------
// Grading policy, exams and result cards
// ---------------------------------------------------------------------------

/** The bands A2/A3 test: A 90–100, B 80–89 (the legacy integer gap at 89|90), C 40–79, E below. */
export const QA_LETTER_GRADES = [
  { letter: 'A', minPercentage: 90, maxPercentage: 100, gpaPoints: 4, isPassing: true },
  { letter: 'B', minPercentage: 80, maxPercentage: 89, gpaPoints: 3, isPassing: true },
  { letter: 'C', minPercentage: 40, maxPercentage: 79, gpaPoints: 2, isPassing: true },
  { letter: 'E', minPercentage: 0, maxPercentage: 39, gpaPoints: 0, isPassing: false },
];

/** A grading policy body as D.1.1 requires it: `gpaScale` and `letterGrades`, not the legacy `gradingScale`. */
export function gradingPolicyBody(a: {
  schoolId: string; policyName: string; roundingRule?: RoundingRule; isDefault?: boolean; minimumPassingGrade?: number;
  letterGrades?: typeof QA_LETTER_GRADES;
}) {
  return createGradingPolicySchema.parse({
    schoolId: a.schoolId,
    policyName: a.policyName,
    gpaScale: '4.0',
    letterGrades: a.letterGrades ?? QA_LETTER_GRADES,
    categoryWeights: [{ categoryId: 'w1qa-assessment', categoryName: 'Assessment', weight: 100 }],
    roundingRule: a.roundingRule ?? 'nearest',
    minimumPassingGrade: a.minimumPassingGrade ?? 40,
    ...(a.isDefault !== undefined && { isDefault: a.isDefault }),
  });
}

export const gradingPolicyPatch = (patch: { isDefault?: boolean; isActive?: boolean }) => updateGradingPolicySchema.parse(patch);

/** An exam body: `gradeLevels` (the school's own codes) is required since ELS.1. */
export function examBody(a: { schoolId: string; academicYearId: string; termId: string; examType: string; gradeLevels: string[]; name: string; date: string }) {
  return createExamSchema.parse({
    examName: a.name,
    schoolId: a.schoolId,
    academicYearId: a.academicYearId,
    termId: a.termId,
    examType: a.examType,
    gradeLevels: a.gradeLevels,
    startDate: a.date,
    endDate: a.date,
  });
}

export const examCourseBody = (a: { schoolId: string; courseId: string; maxMarks?: number; passingMarks?: number }) =>
  createExamCourseSchema.parse({ schoolId: a.schoolId, courseId: a.courseId, maxMarks: a.maxMarks ?? 100, passingMarks: a.passingMarks ?? 40 });

export const examTransitionBody = (targetStatus: 'draft' | 'scheduled' | 'in_progress' | 'closed' | 'published') =>
  examStatusTransitionSchema.parse({ targetStatus });

/** Scores name the exam course they belong to (`examCourseId`) and the year's enrollment, not the student. */
export const bulkScoresBody = (correlationId: string, scores: Array<{ examCourseId: string; enrollmentId: string; rawScore: number }>) =>
  bulkExamScoreSchema.parse({ correlationId, scores });

/** The QA marks out of 100: between legacy bands (89.5), just below a floor (79.99), and one that only `up` lifts to A (89.991). */
export const QA_RAW_SCORES = [89.5, 79.99, 89.991] as const;
/** Above maxMarks: refused at entry (SCORE_EXCEEDS_MAX), so the >100 letter case is covered by unit tests only. */
export const QA_OVER_MAX_SCORE = 101;

export interface CardExpectation {
  letter: string;
  percentage: number;
}

/**
 * The oracle for a one-subject card: the shared-types arithmetic the result
 * batch is documented to use (ACAD-1.B12) — round once by the policy's rule,
 * take the best band whose floor it reaches, the lowest band below every floor.
 */
export function expectedCard(rawScore: number, maxMarks: number, policy: { letterGrades: typeof QA_LETTER_GRADES; roundingRule: RoundingRule }): CardExpectation {
  const percent = maxMarks > 0 ? (rawScore / maxMarks) * 100 : 0;
  const bands = numericBands(policy.letterGrades);
  const band = letterBandFor(percent, { letterGrades: bands, roundingRule: policy.roundingRule }) ?? bands[bands.length - 1];
  return { letter: band.letter, percentage: roundPercent(percent, policy.roundingRule) };
}

export type CardVerdict = 'match' | 'rounding-rule-ignored' | 'mismatch';

/** Whether a card follows the policy, or follows the `nearest` rule instead (the rule was not applied). */
export function judgeCard(card: { letter?: string; percentage?: number }, expected: CardExpectation, asNearest: CardExpectation): CardVerdict {
  const same = (e: CardExpectation) => card.letter === e.letter && typeof card.percentage === 'number' && Math.abs(card.percentage - e.percentage) < 1e-9;
  if (same(expected)) return 'match';
  if (same(asNearest)) return 'rounding-rule-ignored';
  return 'mismatch';
}

// ---------------------------------------------------------------------------
// Grade overview, recomputed for one course
// ---------------------------------------------------------------------------

export interface OverviewGrade {
  studentId: string;
  courseId: string;
  sectionId?: string;
  numericGrade?: number | null;
  gpaPoints?: number | null;
  letterGrade?: string | null;
}

export interface CoursePerformance {
  sectionCount: number;
  studentCount: number;
  avgGrade: number;
  avgGpa: number;
  passRate: number;
}

/**
 * One course's `coursePerformance` row as `grade-overview.ts` computes it:
 * each grade rounded once by the policy's rule, averaged per student, then
 * across students; a student passes at or above the pass mark unless a
 * terminal-fail letter was stored.
 */
export function recomputeCoursePerformance(
  grades: readonly OverviewGrade[],
  courseId: string,
  policy: { minimumPassingGrade: number; roundingRule?: RoundingRule; letterGrades?: ReadonlyArray<{ letter: string; isTerminalFail?: boolean }> },
): CoursePerformance {
  const terminal = new Set((policy.letterGrades ?? []).filter((b) => b.isTerminalFail).map((b) => b.letter));
  const students = new Map<string, { scores: number[]; gpas: number[]; terminal: boolean }>();
  const sections = new Set<string>();
  for (const g of grades) {
    if (g.courseId !== courseId || g.numericGrade == null || !Number.isFinite(g.numericGrade)) continue;
    if (g.sectionId) sections.add(g.sectionId);
    const s = students.get(g.studentId) ?? { scores: [], gpas: [], terminal: false };
    s.scores.push(roundPercent(g.numericGrade, policy.roundingRule));
    if (g.gpaPoints != null && Number.isFinite(g.gpaPoints)) s.gpas.push(g.gpaPoints);
    if (g.letterGrade && terminal.has(g.letterGrade)) s.terminal = true;
    students.set(g.studentId, s);
  }
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  let passing = 0;
  const scoreMeans: number[] = [];
  const gpaMeans: number[] = [];
  for (const s of students.values()) {
    const score = roundPercent(mean(s.scores), policy.roundingRule);
    scoreMeans.push(mean(s.scores));
    if (s.gpas.length) gpaMeans.push(mean(s.gpas));
    if (!s.terminal && score >= policy.minimumPassingGrade) passing++;
  }
  return {
    sectionCount: sections.size,
    studentCount: students.size,
    avgGrade: mean(scoreMeans),
    avgGpa: mean(gpaMeans),
    passRate: students.size ? (passing * 100) / students.size : 0,
  };
}

export function samePerformance(a: CoursePerformance, b: Partial<CoursePerformance> | undefined, epsilon = 0.01): boolean {
  if (!b) return false;
  const near = (x: number, y: number | undefined) => typeof y === 'number' && Math.abs(x - y) <= epsilon;
  return a.sectionCount === b.sectionCount && a.studentCount === b.studentCount
    && near(a.avgGrade, b.avgGrade) && near(a.avgGpa, b.avgGpa) && near(a.passRate, b.passRate);
}

// ---------------------------------------------------------------------------
// Identity bodies
// ---------------------------------------------------------------------------

export const academicYearBody = (name: string, window: { startDate: string; endDate: string }) =>
  createAcademicYearSchema.parse({ name: name.slice(0, 20), startDate: window.startDate, endDate: window.endDate, setAsCurrent: false });

export const calendarBody = (academicYearId: string, calendarCode: string) =>
  createCalendarSchema.parse({ academicYearId, calendarCode, calendarTypeDescriptor: 'student', isDefault: false });

export const calendarDefaultPatch = () => updateCalendarSchema.parse({ isDefault: true });

export const bellScheduleBody = (name: string, effectiveDate: string) => createBellScheduleSchema.parse({
  bellScheduleName: name.slice(0, 60),
  effectiveDate,
  isDefault: false,
  classPeriods: [{ classPeriodName: 'Period 1', periodNumber: 1, startTime: '10:00', endTime: '10:45', durationMinutes: 45 }],
});

/** `PATCH /users/:id/global-role` takes `{ globalRole }` (the field was `newRole` before). */
export const globalRoleBody = (globalRole: 'TenantAdmin' | 'TenantUser') => changeGlobalRoleSchema.parse({ globalRole });

/** Courses an exam scoped to `examGrades` can hold: at least one grade code in common, spelled as the school spells it (ELS.2). */
export function coursesForExamGrades<T extends { courseId: string; gradeLevels?: string[]; isActive?: boolean }>(courses: readonly T[], examGrades: readonly string[]): T[] {
  const grades = new Set(examGrades);
  return courses.filter((c) => c.isActive !== false && (c.gradeLevels ?? []).some((g) => grades.has(g)));
}
