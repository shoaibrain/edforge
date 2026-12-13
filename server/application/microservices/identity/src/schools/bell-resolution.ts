import { isGradeInList, type ShiftBellDto, type ShiftBellPeriodDto, type PeriodType } from '@aibrains/shared-types';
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
export function pickEffectiveDefault(schedules: BellSchedule[], date: string, weekday: DayOfWeek, gradeLevel?: string): BellSchedule | undefined {
  const runs = schedules.filter((s) => bellScheduleInEffect(s, date) && periodsForWeekday(s.classPeriods ?? [], weekday).length > 0);
  if (gradeLevel) {
    const own = runs
      .filter((s) => s.dayType === 'regular' && isGradeInList(gradeLevel, s.gradeLevels ?? []))
      .sort(newestFirst)[0];
    if (own) return own;
  }
  const usable = runs.filter((s) => !s.gradeLevels?.length);
  const flagged = usable.find((s) => s.isDefault);
  if (flagged) return flagged;
  return usable
    .filter((s) => s.dayType === 'regular')
    .sort(newestFirst)[0];
}

const newestFirst = (a: BellSchedule, b: BellSchedule) =>
  (b.effectiveDate ?? '').localeCompare(a.effectiveDate ?? '') || a.bellScheduleName.localeCompare(b.bellScheduleName);

/**
 * #1638 B3/B5 — whether a bell times a grade: a bell with no grades is
 * school-wide and times every grade; one with grades times only those. With
 * no grade asked for, only a school-wide bell serves.
 */
export function bellServesGrade(s: Pick<BellSchedule, 'gradeLevels'>, gradeLevel?: string): boolean {
  if (!s.gradeLevels?.length) return true;
  return !!gradeLevel && isGradeInList(gradeLevel, s.gradeLevels);
}

const norm = (v: string) => v.trim().toLowerCase();

const BREAK_TYPES: ReadonlySet<string> = new Set(['lunch', 'recess', 'passing']);

/** A break never times a class period: sections do not meet in lunch, recess or passing time. */
export const isBreakBlock = (b: Pick<BellPeriod, 'periodType'>): boolean => BREAK_TYPES.has(b.periodType ?? 'instructional');

/**
 * Schedule model (R4B-11, decision A; #1638 B1): sections meet in standalone
 * ClassPeriods; a bell schedule's blocks re-time those periods on the days it
 * applies. A block maps to a ClassPeriod by, in order: its explicit
 * `classPeriodId`; the one free ClassPeriod with the same name (case- and
 * space-insensitive); the one free ClassPeriod with the same start and end.
 * Every block's name is matched before any block's time, so a block timed
 * like a class period cannot take one another block names.
 * `periodNumber` is never used: presets number from 1 and the periods page
 * from 0, both counting breaks, while `sortOrder` counts class periods only,
 * so a number match put classes in the wrong period (D1). A ClassPeriod is
 * mapped at most once. Only lunch, recess and passing are breaks: an assembly,
 * homeroom or advisory block takes a class period when its name or time
 * matches one. A break, or a block with no match, has
 * `classPeriodId: null`, and a ClassPeriod no block maps to does not meet that day.
 */
export function mapBellPeriods(blocks: BellPeriod[], classPeriods: ClassPeriodEntity[]): Array<BellPeriod & { mappedClassPeriodId: string | null }> {
  const byId = new Map(classPeriods.map((c) => [c.periodId, c]));
  const explicit = new Set(blocks.map((b) => (!isBreakBlock(b) ? b.classPeriodId : undefined)).filter((id): id is string => !!id && byId.has(id)));
  const claimed = new Set(explicit);
  const free = classPeriods.filter((c) => !explicit.has(c.periodId));
  const unique = (matches: ClassPeriodEntity[]) => {
    const open = matches.filter((c) => !claimed.has(c.periodId));
    return matches.length === 1 && open.length === 1 ? open[0] : undefined;
  };
  const claim = (hit: ClassPeriodEntity | undefined) => {
    if (hit) claimed.add(hit.periodId);
    return hit?.periodId;
  };
  const byName = blocks.map((b) => {
    if (isBreakBlock(b)) return null;
    if (b.classPeriodId && byId.has(b.classPeriodId)) return b.classPeriodId;
    return claim(unique(free.filter((c) => norm(c.classPeriodName) === norm(b.classPeriodName))));
  });
  return blocks.map((b, i) => ({
    ...b,
    mappedClassPeriodId: byName[i] !== undefined
      ? byName[i]
      : claim(unique(free.filter((c) => c.startTime === b.startTime && c.endTime === b.endTime))) ?? null,
  }));
}

/**
 * The blocks as they are stored (#1638 B1): every class block carries the
 * `classPeriodId` it maps to, so a later rename or renumber cannot move a
 * class. A block that maps to none keeps no id; a break never carries one.
 */
export function withResolvedClassPeriods<T extends BellPeriod>(blocks: T[], classPeriods: ClassPeriodEntity[]): T[] {
  const mapped = mapBellPeriods(blocks, classPeriods);
  return blocks.map((b, i) => {
    const out = { ...b };
    const id = mapped[i].mappedClassPeriodId;
    if (id) out.classPeriodId = id;
    else delete out.classPeriodId;
    return out;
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

const WEEKDAYS: readonly DayOfWeek[] = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export type CoverageBell = Pick<BellSchedule, 'gradeLevels' | 'classPeriods' | 'dayType' | 'effectiveDate' | 'endDate' | 'isActive'>;

/**
 * The school's grades left with no regular bell on some school day: a
 * school-wide bell times every grade, a shift bell times its own grades, and
 * a bell counts on a weekday only when it runs a block that day. `live` picks
 * the bells that count (in effect on a date, or not yet ended). A school with
 * no grades listed needs a school-wide bell; it is reported as `*`.
 */
export function uncoveredGrades(
  bells: readonly CoverageBell[],
  grades: readonly string[],
  schoolDays: readonly number[],
  live: (b: CoverageBell) => boolean,
): string[] {
  const regular = bells.filter((b) => (b.dayType ?? 'regular') === 'regular' && live(b));
  const missing = new Set<string>();
  for (const day of schoolDays) {
    const runs = regular.filter((b) => periodsForWeekday(b.classPeriods ?? [], WEEKDAYS[day]).length > 0);
    if (runs.some((b) => !b.gradeLevels?.length)) continue;
    if (grades.length === 0) missing.add('*');
    for (const g of grades) if (!runs.some((b) => isGradeInList(g, b.gradeLevels ?? []))) missing.add(g);
  }
  return [...missing];
}

/** A bell still counts for activation: active, and not ended before `today` (it may start later). */
export const notEnded = (today: string) => (b: CoverageBell): boolean => b.isActive !== false && !(b.endDate && b.endDate < today);
