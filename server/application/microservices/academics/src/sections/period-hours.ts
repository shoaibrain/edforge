export interface ShiftBellHours {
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
