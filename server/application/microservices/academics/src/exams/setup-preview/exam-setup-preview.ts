import { isGradeInList } from '@aibrains/shared-types';
import type { ResolvedExamMarks } from './exam-setup-presets';

export interface PreviewCourse {
  courseId: string;
  courseCode: string;
  courseName: string;
  gradeLevels: string[];
  isActive?: boolean | string;
  archived?: boolean;
}

export interface PreviewSection {
  sectionId: string;
  courseId?: string;
  academicYearId: string;
  gradeLevel?: string;
  currentEnrollment?: number;
}

export type ExamSetupPreviewWarningCode =
  | 'EXAM_TYPE_NOT_IN_PATTERN'
  | 'GRADE_NOT_ENABLED'
  | 'GRADE_HAS_NO_COURSES'
  | 'COURSE_HAS_NO_CLASSES'
  | 'COURSE_NOT_IN_GRADES';

export interface ExamSetupPreviewWarning {
  code: ExamSetupPreviewWarningCode;
  message: string;
  meta?: Record<string, unknown>;
}

export interface ExamSetupPreviewPaper {
  courseId: string;
  courseCode: string;
  courseName: string;
  gradeLevels: string[];
  classCount: number;
  studentCount: number;
}

export interface ExamSetupPreview {
  examType: string;
  examTypeAllowed: boolean;
  gradeLevels: string[];
  marks: ResolvedExamMarks;
  papers: ExamSetupPreviewPaper[];
  byGrade: Array<{ grade: string; paperCount: number; classCount: number }>;
  /** classrooms: one per course class; markEntries: student × paper cells the teachers fill in. */
  totals: { papers: number; grades: number; classrooms: number; markEntries: number };
  summary: string;
  warnings: ExamSetupPreviewWarning[];
}

const live = (flag: unknown) => flag !== false && flag !== 'false';
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * #1865 — what an exam setup would create, without writing anything: one paper
 * per course taught in the exam's grades, sat by that course's classes of the
 * year. `sections` are the year's live classrooms (closed ones already left out).
 */
export function buildExamSetupPreview(input: {
  examType: string;
  pattern: readonly string[] | null;
  gradeLevels: string[];
  enabledGrades: string[] | undefined;
  courses: PreviewCourse[];
  sections: PreviewSection[];
  academicYearId: string;
  courseIds?: string[];
  marks: ResolvedExamMarks;
}): ExamSetupPreview {
  const { examType, pattern, gradeLevels, enabledGrades, courses, sections, academicYearId, courseIds, marks } = input;
  const warnings: ExamSetupPreviewWarning[] = [];
  const examTypeAllowed = !pattern || pattern.includes(examType);
  if (!examTypeAllowed) {
    warnings.push({
      code: 'EXAM_TYPE_NOT_IN_PATTERN',
      message: `This school's exam pattern has no ${examType.replace(/_/g, ' ')}; creating it will be refused.`,
      meta: { allowedExamTypes: pattern },
    });
  }
  const notEnabled = enabledGrades?.length ? gradeLevels.filter((g) => !isGradeInList(g, enabledGrades)) : [];
  if (notEnabled.length) {
    warnings.push({ code: 'GRADE_NOT_ENABLED', message: `The school does not run ${notEnabled.join(', ')}.`, meta: { gradeLevels: notEnabled } });
  }

  const inGrades = (grades: readonly string[]) => grades.filter((g) => isGradeInList(g, gradeLevels));
  const candidates = courses
    .filter((c) => live(c.isActive) && c.archived !== true && inGrades(c.gradeLevels ?? []).length > 0)
    .sort((a, b) => a.courseCode.localeCompare(b.courseCode));
  let chosen = candidates;
  if (courseIds?.length) {
    const wanted = new Set(courseIds);
    chosen = candidates.filter((c) => wanted.has(c.courseId));
    const missing = courseIds.filter((id) => !chosen.some((c) => c.courseId === id));
    if (missing.length) {
      warnings.push({
        code: 'COURSE_NOT_IN_GRADES',
        message: `${plural(missing.length, 'chosen course')} ${missing.length === 1 ? 'is' : 'are'} not taught in these grades, or archived.`,
        meta: { courseIds: missing },
      });
    }
  }

  const papers: ExamSetupPreviewPaper[] = chosen.map((c) => {
    const classes = sections.filter((s) => s.courseId === c.courseId && s.academicYearId === academicYearId
      && (!s.gradeLevel || isGradeInList(s.gradeLevel, gradeLevels)));
    return {
      courseId: c.courseId,
      courseCode: c.courseCode,
      courseName: c.courseName,
      gradeLevels: inGrades(c.gradeLevels),
      classCount: classes.length,
      studentCount: classes.reduce((n, s) => n + Math.max(0, s.currentEnrollment ?? 0), 0),
    };
  });

  const noClasses = papers.filter((p) => p.classCount === 0);
  if (noClasses.length) {
    warnings.push({
      code: 'COURSE_HAS_NO_CLASSES',
      message: `${plural(noClasses.length, 'course')} ${noClasses.length === 1 ? 'has' : 'have'} no class this year, so nobody would sit ${noClasses.length === 1 ? 'its paper' : 'their papers'}.`,
      meta: { courseIds: noClasses.map((p) => p.courseId) },
    });
  }

  const byGrade = gradeLevels.map((grade) => {
    const gradePapers = papers.filter((p) => isGradeInList(grade, p.gradeLevels));
    const classIds = new Set(sections.filter((s) => s.academicYearId === academicYearId && gradePapers.some((p) => p.courseId === s.courseId)
      && (!s.gradeLevel || isGradeInList(s.gradeLevel, [grade]))).map((s) => s.sectionId));
    return { grade, paperCount: gradePapers.length, classCount: classIds.size };
  });
  const empty = byGrade.filter((g) => g.paperCount === 0 && !notEnabled.includes(g.grade)).map((g) => g.grade);
  if (empty.length) {
    warnings.push({ code: 'GRADE_HAS_NO_COURSES', message: `No course is taught in ${empty.join(', ')}.`, meta: { gradeLevels: empty } });
  }

  const totals = {
    papers: papers.length,
    grades: byGrade.filter((g) => g.paperCount > 0).length,
    classrooms: papers.reduce((n, p) => n + p.classCount, 0),
    markEntries: papers.reduce((n, p) => n + p.studentCount, 0),
  };
  const split = marks.components?.length ? ` (${marks.components.map((c) => `${c.label} ${c.fullMarks}`).join(' + ')})` : '';
  const summary = `This creates ${plural(totals.papers, 'paper')} for ${plural(totals.grades, 'grade')}, sat in ${plural(totals.classrooms, 'classroom')}; `
    + `marks out of ${marks.maxMarks}${split}, pass mark ${marks.passingMarks}.`;

  return { examType, examTypeAllowed, gradeLevels, marks, papers, byGrade, totals, summary, warnings };
}
