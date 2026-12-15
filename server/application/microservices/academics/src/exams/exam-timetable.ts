export interface TimetablePaperInput {
  examCourseId: string;
  courseId: string;
  courseName?: string;
  courseCode?: string;
  sittingDate?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  /** The grades that sit this paper: the course's grades within the exam's grades. */
  gradeLevels: string[];
}

export interface TimetablePaper {
  examCourseId: string;
  courseId: string;
  courseName?: string;
  courseCode?: string;
  startTime: string | null;
  endTime: string | null;
  gradeLevels: string[];
}

export interface TimetableAdvice {
  code: 'PAPER_OVERLAP' | 'GRADE_HEAVY_DAY';
  date: string;
  gradeLevels: string[];
  examCourseIds: string[];
  message: string;
}

export interface ExamTimetableDto {
  examId: string;
  startDate: string;
  endDate: string;
  gradeLevels: string[];
  days: Array<{ date: string; papers: TimetablePaper[] }>;
  unscheduled: TimetablePaper[];
  /** Exam grades with no dated paper at all. */
  gradesWithoutSitting: string[];
  /** Advice only: the school owns its calendar. */
  advice: TimetableAdvice[];
}

/** A grade sitting this many papers on one day is flagged as a heavy day. */
export const HEAVY_DAY_PAPERS = 3;

const name = (p: TimetablePaper) => p.courseName ?? p.courseCode ?? 'a paper';

export function buildExamTimetable(
  exam: { examId: string; startDate: string; endDate: string; gradeLevels?: string[] },
  papers: TimetablePaperInput[],
): ExamTimetableDto {
  const byDay = new Map<string, TimetablePaper[]>();
  const unscheduled: TimetablePaper[] = [];
  for (const p of papers) {
    const row: TimetablePaper = {
      examCourseId: p.examCourseId,
      courseId: p.courseId,
      ...(p.courseName !== undefined && { courseName: p.courseName }),
      ...(p.courseCode !== undefined && { courseCode: p.courseCode }),
      startTime: p.startTime || null,
      endTime: p.endTime || null,
      gradeLevels: p.gradeLevels,
    };
    if (!p.sittingDate) {
      unscheduled.push(row);
      continue;
    }
    byDay.set(p.sittingDate, [...(byDay.get(p.sittingDate) ?? []), row]);
  }

  const days = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, rows]) => ({
      date,
      papers: rows.sort((a, b) => (a.startTime ?? '99:99').localeCompare(b.startTime ?? '99:99') || name(a).localeCompare(name(b))),
    }));

  const advice: TimetableAdvice[] = [];
  for (const { date, papers: rows } of days) {
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const a = rows[i]!;
        const b = rows[j]!;
        if (!a.startTime || !a.endTime || !b.startTime || !b.endTime) continue;
        if (!(a.startTime < b.endTime && b.startTime < a.endTime)) continue;
        const shared = a.gradeLevels.filter((g) => b.gradeLevels.includes(g));
        if (shared.length === 0) continue;
        advice.push({
          code: 'PAPER_OVERLAP',
          date,
          gradeLevels: shared,
          examCourseIds: [a.examCourseId, b.examCourseId],
          message: `${name(a)} (${a.startTime}-${a.endTime}) and ${name(b)} (${b.startTime}-${b.endTime}) overlap for grade ${shared.join(', ')} on ${date}`,
        });
      }
    }
    const perGrade = new Map<string, TimetablePaper[]>();
    for (const r of rows) for (const g of r.gradeLevels) perGrade.set(g, [...(perGrade.get(g) ?? []), r]);
    for (const [grade, list] of perGrade) {
      if (list.length >= HEAVY_DAY_PAPERS) {
        advice.push({
          code: 'GRADE_HEAVY_DAY',
          date,
          gradeLevels: [grade],
          examCourseIds: list.map((r) => r.examCourseId),
          message: `Grade ${grade} sits ${list.length} papers on ${date}`,
        });
      }
    }
  }

  const sat = new Set(days.flatMap((d) => d.papers.flatMap((p) => p.gradeLevels)));
  const gradesWithoutSitting = (exam.gradeLevels ?? []).filter((g) => !sat.has(g));

  return {
    examId: exam.examId,
    startDate: exam.startDate,
    endDate: exam.endDate,
    gradeLevels: exam.gradeLevels ?? [],
    days,
    unscheduled,
    gradesWithoutSitting,
    advice,
  };
}
