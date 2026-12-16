export type ExamSetupWarningCode =
  | 'EXAM_NAME_DUPLICATE'
  | 'EXAM_DATES_OVERLAP'
  | 'EXAM_FINAL_NOT_LAST_TERM';

export interface ExamSetupWarning {
  code: ExamSetupWarningCode;
  message: string;
}

export interface ExamSetupExam {
  examId: string;
  examName: string;
  startDate: string;
  endDate: string;
  gradeLevels?: string[];
}

export interface TermSpan {
  termId: string;
  name?: string;
  endDate?: string;
  isActive?: boolean;
}

const day = (value: string): string => value.slice(0, 10);

const normalName = (value: string): string => value.trim().replace(/\s+/g, ' ').toLowerCase();

/** An exam with no grade list counts as every grade. */
const sharesGrades = (a: string[] | undefined, b: string[] | undefined): boolean => {
  if (!a?.length || !b?.length) return true;
  return a.some((g) => b.includes(g));
};

export function examSetupWarnings(args: {
  exam: ExamSetupExam;
  others: ExamSetupExam[];
  examType: string;
  termId: string | undefined;
  terms: TermSpan[] | null;
}): ExamSetupWarning[] {
  const { exam, others, examType, termId, terms } = args;
  const warnings: ExamSetupWarning[] = [];
  const peers = others.filter((o) => o.examId !== exam.examId);

  const name = normalName(exam.examName);
  if (name && peers.some((o) => normalName(o.examName) === name)) {
    warnings.push({
      code: 'EXAM_NAME_DUPLICATE',
      message: `Another exam in this academic year is already named "${exam.examName.trim()}"`,
    });
  }

  const start = day(exam.startDate);
  const end = day(exam.endDate);
  const clash = peers.find(
    (o) => sharesGrades(exam.gradeLevels, o.gradeLevels) && start <= day(o.endDate) && day(o.startDate) <= end,
  );
  if (clash) {
    warnings.push({
      code: 'EXAM_DATES_OVERLAP',
      message: `Dates overlap "${clash.examName}" (${day(clash.startDate)} to ${day(clash.endDate)}) for the same grades`,
    });
  }

  if (examType === 'final' && termId && terms) {
    const dated = terms.filter((t) => t.isActive !== false && t.endDate);
    const current = dated.find((t) => t.termId === termId);
    if (current && dated.some((t) => t.termId !== termId && day(t.endDate!) > day(current.endDate!))) {
      warnings.push({
        code: 'EXAM_FINAL_NOT_LAST_TERM',
        message: `A Final exam is set in ${current.name ?? 'a term'}, which is not the last term of the year`,
      });
    }
  }

  return warnings;
}
