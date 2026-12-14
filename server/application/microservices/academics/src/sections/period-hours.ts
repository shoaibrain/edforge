import { isGradeInList } from '@aibrains/shared-types';

export interface ShiftBellHours {
  bellScheduleName?: string;
  dayType?: string;
  effectiveDate?: string;
  startTime?: string;
  endTime?: string;
  gradeLevels?: string[];
  endDate?: string;
  isActive?: boolean;
  classPeriods?: Array<{ classPeriodId?: string }>;
}

/**
 * A shift bell (grades plus its own start and end) times its own day, so a
 * class period that sits inside a live shift bell's hours, or that one of its
 * blocks times, is a real class time even when it falls outside the
 * school-wide hours (morning 5:45 and day 11:45 shifts, #1038).
 */
export function periodFitsShiftBell(
  period: { periodId?: string; startTime: string; endTime: string },
  bells: ShiftBellHours[],
  today: string,
): boolean {
  return bells.some((b) => {
    if (b.isActive === false || (b.endDate && b.endDate < today)) return false;
    if (!b.gradeLevels?.length || !b.startTime || !b.endTime) return false;
    if (period.periodId && b.classPeriods?.some((p) => p.classPeriodId === period.periodId)) return true;
    return period.startTime >= b.startTime && period.endTime <= b.endTime;
  });
}

/**
 * #1763 — the live grade bell a classroom follows (the first of its grades
 * that has one, as the timetable does), and the periods outside it. A grade
 * with no bell of its own follows the school-wide bell, which is not checked
 * here: its blocks are not always tied to class periods.
 */
export function periodsOutsideGradeBell(
  periodIds: readonly string[],
  grades: readonly string[],
  bells: ShiftBellHours[],
  today: string,
): { bellName?: string; periodIds: string[] } | null {
  const live = bells.filter((b) => b.isActive !== false && (b.dayType ?? 'regular') === 'regular'
    && (!b.effectiveDate || b.effectiveDate <= today) && (!b.endDate || b.endDate >= today) && b.gradeLevels?.length);
  for (const grade of grades) {
    const own = live.find((b) => isGradeInList(grade, b.gradeLevels ?? []));
    if (!own) continue;
    const timed = new Set((own.classPeriods ?? []).map((p) => p.classPeriodId).filter((id): id is string => !!id));
    if (timed.size === 0) return null;
    const outside = periodIds.filter((id) => !timed.has(id));
    return outside.length > 0 ? { bellName: own.bellScheduleName, periodIds: outside } : null;
  }
  return null;
}
