export type ExamScheduleWarningCode =
  | 'PAPER_OVERLAP'
  | 'PAPER_NOT_SCHOOL_DAY'
  | 'PAPER_OUTSIDE_SHIFT_HOURS';

export interface ExamScheduleWarning {
  code: ExamScheduleWarningCode;
  message: string;
}

export interface PaperSitting {
  sittingDate?: string | null;
  startTime?: string | null;
  endTime?: string | null;
}

export interface OtherPaper extends PaperSitting {
  examCourseId: string;
  courseName?: string;
  /** Grades the paper's course covers within the exam; unknown (undefined or empty) counts as everyone. */
  gradeLevels?: string[];
}

export interface ShiftBellPeriodLike {
  startTime: string | null;
  endTime: string | null;
}

export interface ShiftBellLike {
  periods: ShiftBellPeriodLike[];
}

export interface ShiftDayLike {
  isInstructionalDay: boolean | null;
  classification?: string | null;
  bell: ShiftBellLike | null;
  gradeBells: Array<{ gradeLevels: string[]; bell: ShiftBellLike }>;
}

function isSet(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value !== '';
}

function isTime(value: string | null | undefined): value is string {
  return isSet(value);
}

export function overlapWarnings(
  sitting: PaperSitting,
  others: OtherPaper[],
  selfId?: string,
  sittingGrades: string[] = [],
): ExamScheduleWarning[] {
  const warnings: ExamScheduleWarning[] = [];
  const date = sitting.sittingDate;
  const sittingStart = sitting.startTime;
  const sittingEnd = sitting.endTime;

  if (!isSet(date) || !isTime(sittingStart) || !isTime(sittingEnd)) {
    return warnings;
  }

  for (const other of others) {
    if (selfId != null && other.examCourseId === selfId) {
      continue;
    }

    if (!isSet(other.sittingDate) || other.sittingDate !== date) {
      continue;
    }

    // #1925: papers for different grades share no students, so same-time is normal.
    const otherGrades = other.gradeLevels ?? [];
    if (sittingGrades.length > 0 && otherGrades.length > 0 && !otherGrades.some((g) => sittingGrades.includes(g))) {
      continue;
    }

    if (!isTime(other.startTime) || !isTime(other.endTime)) {
      continue;
    }

    if (sittingStart < other.endTime && other.startTime < sittingEnd) {
      warnings.push({
        code: 'PAPER_OVERLAP',
        message: `Overlaps ${other.courseName ?? 'another paper'} on ${date} (${other.startTime}-${other.endTime})`,
      });
    }
  }

  return warnings;
}

export function notSchoolDayWarning(
  sittingDate: string | null | undefined,
  day: ShiftDayLike | null,
): ExamScheduleWarning | null {
  if (!isSet(sittingDate) || day === null || day === undefined) {
    return null;
  }

  // An exam window marks its own days instructional, so a Saturday exam day reads true; the classification still says weekend.
  const closed = day.classification === 'weekend' || day.classification === 'holiday' || day.classification === 'vacation';
  if (day.isInstructionalDay !== false && !closed) {
    return null;
  }

  return {
    code: 'PAPER_NOT_SCHOOL_DAY',
    message: `${sittingDate} is not a school day on the school calendar`,
  };
}

export function shiftHoursWarning(
  sitting: PaperSitting,
  examGrades: string[],
  day: ShiftDayLike | null,
): ExamScheduleWarning | null {
  if (!day) {
    return null;
  }

  const gradeSet = new Set(examGrades);
  const gradeBells = day.gradeBells ?? [];
  const matchingGradeBells = gradeBells.filter((entry) =>
    entry.gradeLevels.some((grade) => gradeSet.has(grade)),
  );

  const periods =
    matchingGradeBells.length > 0
      ? matchingGradeBells.flatMap((entry) => entry.bell?.periods ?? [])
      : day.bell?.periods ?? [];

  if (periods.length === 0) {
    return null;
  }

  const starts = periods
    .map((period) => period.startTime)
    .filter((time): time is string => isTime(time));
  const ends = periods
    .map((period) => period.endTime)
    .filter((time): time is string => isTime(time));

  if (starts.length === 0 || ends.length === 0) {
    return null;
  }

  const open = starts.reduce((earliest, time) =>
    time < earliest ? time : earliest,
  );
  const close = ends.reduce((latest, time) =>
    time > latest ? time : latest,
  );

  const start = sitting.startTime;
  const end = sitting.endTime;

  if (!isTime(start) && !isTime(end)) {
    return null;
  }

  const startsEarly = isTime(start) && start < open;
  const endsLate = isTime(end) && end > close;

  if (!startsEarly && !endsLate) {
    return null;
  }

  return {
    code: 'PAPER_OUTSIDE_SHIFT_HOURS',
    message: `${start ?? "?"}-${end ?? "?"} is outside the school hours ${open}-${close} on ${sitting.sittingDate}`,
  };
}

export function paperScheduleWarnings(args: {
  sitting: PaperSitting;
  examGrades: string[];
  others: OtherPaper[];
  selfId?: string;
  day: ShiftDayLike | null;
}): ExamScheduleWarning[] {
  const warnings: ExamScheduleWarning[] = [];

  warnings.push(...overlapWarnings(args.sitting, args.others, args.selfId, args.examGrades));

  const notSchoolDay = notSchoolDayWarning(args.sitting.sittingDate, args.day);
  if (notSchoolDay) {
    warnings.push(notSchoolDay);
  }

  const shiftHours = shiftHoursWarning(
    args.sitting,
    args.examGrades,
    args.day,
  );
  if (shiftHours) {
    warnings.push(shiftHours);
  }

  return warnings;
}
