import type { ShiftBellDto, ShiftBellPeriodDto, PeriodType } from '@aibrains/shared-types';
import type { BellSchedule, ClassPeriod as BellPeriod, DayOfWeek } from '../common/entities/bell-schedule.entity';
import type { ClassPeriodEntity } from '../common/entities/class-period.entity';

/** A schedule is in effect on `date` from its effectiveDate through its endDate (open-ended when absent). */
export function bellScheduleInEffect(s: Pick<BellSchedule, 'effectiveDate' | 'endDate' | 'isActive'>, date: string): boolean {
  return s.isActive !== false && (!s.effectiveDate || s.effectiveDate <= date) && (!s.endDate || s.endDate >= date);
}

/** The schedule's blocks that run on `weekday`: a block with a `dayOfWeek` list runs only on those days. */
export function periodsForWeekday(periods: BellPeriod[], weekday: DayOfWeek): BellPeriod[] {
  return periods.filter((p) => !p.dayOfWeek || p.dayOfWeek.length === 0 || p.dayOfWeek.includes(weekday));
}

/**
 * The school's default bell for a date with none of its own: the default
 * schedule when it is in effect, else (around an effective-dated switch,
 * when the default flag already sits on the other schedule) the `regular`
 * schedule in effect that started most recently. Either must run at least
 * one block on that weekday.
 */
export function pickEffectiveDefault(schedules: BellSchedule[], date: string, weekday: DayOfWeek): BellSchedule | undefined {
  const usable = schedules.filter((s) => bellScheduleInEffect(s, date) && periodsForWeekday(s.classPeriods ?? [], weekday).length > 0);
  const flagged = usable.find((s) => s.isDefault);
  if (flagged) return flagged;
  return usable
    .filter((s) => s.dayType === 'regular')
    .sort((a, b) => (b.effectiveDate ?? '').localeCompare(a.effectiveDate ?? '') || a.bellScheduleName.localeCompare(b.bellScheduleName))[0];
}

const norm = (v: string) => v.trim().toLowerCase();

/**
 * Schedule model (R4B-11, decision A): sections meet in standalone ClassPeriods;
 * a bell schedule's blocks re-time those periods on the days it applies. A
 * block maps to a ClassPeriod by, in order: its explicit `classPeriodId`; the
 * one ClassPeriod whose `sortOrder` equals its `periodNumber`; the one
 * ClassPeriod with the same name (case- and space-insensitive). A ClassPeriod
 * is mapped at most once; a block with no match (lunch, or an ambiguous
 * number and name) has `classPeriodId: null`, and a ClassPeriod no block maps
 * to does not meet that day.
 */
export function mapBellPeriods(blocks: BellPeriod[], classPeriods: ClassPeriodEntity[]): Array<BellPeriod & { mappedClassPeriodId: string | null }> {
  const byId = new Map(classPeriods.map((c) => [c.periodId, c]));
  const claimed = new Set<string>();
  const unique = (matches: ClassPeriodEntity[]) => {
    const free = matches.filter((c) => !claimed.has(c.periodId));
    return matches.length === 1 && free.length === 1 ? free[0] : undefined;
  };
  const explicit = new Set(blocks.map((b) => b.classPeriodId).filter((id): id is string => !!id && byId.has(id)));
  explicit.forEach((id) => claimed.add(id));
  return blocks.map((b) => {
    if (b.classPeriodId && byId.has(b.classPeriodId)) return { ...b, mappedClassPeriodId: b.classPeriodId };
    const hit = unique(classPeriods.filter((c) => !explicit.has(c.periodId) && c.sortOrder === b.periodNumber))
      ?? unique(classPeriods.filter((c) => !explicit.has(c.periodId) && norm(c.classPeriodName) === norm(b.classPeriodName)));
    if (hit) claimed.add(hit.periodId);
    return { ...b, mappedClassPeriodId: hit?.periodId ?? null };
  });
}

function ordered(periods: Array<Omit<ShiftBellPeriodDto, 'order'>>): ShiftBellPeriodDto[] {
  return [...periods]
    .sort((a, b) => a.startTime.localeCompare(b.startTime) || a.endTime.localeCompare(b.endTime))
    .map((p, i) => ({ ...p, order: i + 1 }));
}

export function bellFromSchedule(
  schedule: BellSchedule,
  source: 'calendar_date' | 'effective_default',
  weekday: DayOfWeek,
  classPeriods: ClassPeriodEntity[],
): ShiftBellDto {
  const blocks = mapBellPeriods(periodsForWeekday(schedule.classPeriods ?? [], weekday), classPeriods);
  return {
    bellScheduleId: schedule.bellScheduleId,
    name: schedule.bellScheduleName,
    dayType: schedule.dayType,
    source,
    periods: ordered(blocks.map((b) => ({
      classPeriodId: b.mappedClassPeriodId,
      name: b.classPeriodName,
      startTime: b.startTime,
      endTime: b.endTime,
      periodType: (b.periodType ?? 'instructional') as PeriodType,
      isAcademic: b.isAcademic ?? true,
    }))),
  };
}

export function bellFromClassPeriods(classPeriods: ClassPeriodEntity[]): ShiftBellDto {
  return {
    bellScheduleId: null,
    name: null,
    dayType: null,
    source: 'class_periods',
    periods: ordered(classPeriods.map((c) => ({
      classPeriodId: c.periodId,
      name: c.classPeriodName,
      startTime: c.startTime,
      endTime: c.endTime,
      periodType: c.periodType as PeriodType,
      isAcademic: c.isAcademic,
    }))),
  };
}
