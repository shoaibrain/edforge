/**
 * Shift Resolver Service — single-date classification for pilot greenlight C2.2.
 *
 * Reads the CalendarDate row for a `(schoolId, date)` pair and reduces it to
 * a 5-way classification matching the fixture's `shiftProfileForDate` helper
 * in `@edforge/pilot-fixtures`:
 *
 *   regular  | exam_day | holiday | weekend | vacation
 *
 * This is intentionally a *read-only* derivation — it does NOT write events,
 * does NOT generate calendar dates, does NOT consult bell-schedule shifts
 * beyond identifying which `BellSchedule` row (if any) applies for the day.
 * The fixture-side helper compares against this output for parity.
 *
 * Precedence (must match `packages/pilot-fixtures/src/loader.ts:shiftProfileForDate`):
 *   1. `isWeekend === true`               → 'weekend'
 *   2. event eventType === 'break'        → 'vacation'  (school-specific vacation block)
 *   3. `isHoliday === true`               → 'holiday'   (national/religious holiday)
 *   4. event eventType === 'exam_window'  → 'exam_day'
 *   5. otherwise                          → 'regular'
 *
 * Edge cases:
 *   - Day with BOTH exam_window AND holiday: holiday wins (per fixture).
 *   - Day with no CalendarDate row: calendar rows exist only for days that
 *     differ from the school week (holidays, breaks, exams, overrides), so a
 *     date inside one of the school's academic years is classified from the
 *     school week, as the academics calendar ledger does (`classifyDays`).
 *     Only a date outside every academic year is a 404
 *     (DATE_OUTSIDE_SCHOOL_YEAR).
 */

import { forwardRef, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { CalendarDateService } from './calendar-date.service';
import { RequestContext } from '../common/entities';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { queryEveryPage } from '../common/services/query-pages';
import { BellSchedule, BellScheduleKeyBuilder, DayOfWeek } from '../common/entities/bell-schedule.entity';
import { ClassPeriodEntity, ClassPeriodKeyBuilder } from '../common/entities/class-period.entity';
import { getDayOfWeek, isWeekend } from '../common/entities/calendar-date.entity';
import { resolveSchoolDayNames } from '../common/utils/school-week';
import { AcademicYearsService } from '../academic-years/academic-years.service';
import { bellFromClassPeriods, bellFromSchedule, bellScheduleInEffect, bellServesGrade, pickEffectiveDefault } from './bell-resolution';
import type { CalendarDateResponseDto, ShiftBellDto, ShiftClassification } from '@aibrains/shared-types';

export type { ShiftClassification };

export interface ShiftProfileResponse {
  date: string;
  classification: ShiftClassification;
  isInstructionalDay: boolean;
  dayOfWeek: string;
  bellScheduleId?: string;
  bellScheduleName?: string;
  reason: string;
}

export interface ShiftProfileWithBell extends ShiftProfileResponse {
  bell: ShiftBellDto | null;
  gradeLevel?: string;
  gradeBells?: Array<{ gradeLevels: string[]; bell: ShiftBellDto }>;
}

type BellChoice = { schedule: BellSchedule; source: 'calendar_date' | 'effective_default' } | null;

/**
 * #1638 B3/B5 — the schedule that times `gradeLevel` on the date: the date's
 * own bell when it serves the grade, else the grade's bell in effect, else the
 * school-wide default. Null leaves the ClassPeriods' own times.
 */
export function chooseBell(schedules: BellSchedule[], cd: Pick<CalendarDateResponseDto, 'date' | 'bellScheduleId'>, weekday: DayOfWeek, gradeLevel?: string): BellChoice {
  const own = cd.bellScheduleId ? schedules.find((s) => s.bellScheduleId === cd.bellScheduleId) : undefined;
  if (own && own.isActive !== false && bellServesGrade(own, gradeLevel)) return { schedule: own, source: 'calendar_date' };
  const fallback = pickEffectiveDefault(schedules.filter((s) => bellScheduleInEffect(s, cd.date)), cd.date, weekday, gradeLevel);
  return fallback ? { schedule: fallback, source: 'effective_default' } : null;
}

/**
 * Pure classifier — no I/O. Exported for spec coverage.
 *
 * Takes the CalendarDate response from `CalendarDateService.getCalendarDate`
 * and emits the 5-way classification + a short reason string the caller can
 * surface in UI or log output.
 */
export function classifyShiftFromCalendarDate(
  cd: CalendarDateResponseDto,
): ShiftProfileResponse {
  const events = cd.calendarEvents ?? [];
  const hasBreakEvent = events.some((e) => e.eventType === 'break');
  const hasExamEvent = events.some((e) => e.eventType === 'exam_window');

  let classification: ShiftClassification;
  let reason: string;

  if (cd.isWeekend) {
    classification = 'weekend';
    reason = `${cd.dayOfWeek} is not in this school's instructional week`;
  } else if (hasBreakEvent) {
    classification = 'vacation';
    const breakEvent = events.find((e) => e.eventType === 'break');
    reason = breakEvent?.description ?? 'school break';
  } else if (cd.isHoliday) {
    classification = 'holiday';
    const holidayEvent = events.find((e) => e.eventType === 'holiday');
    reason = holidayEvent?.description ?? 'holiday';
  } else if (hasExamEvent) {
    classification = 'exam_day';
    const examEvent = events.find((e) => e.eventType === 'exam_window');
    reason = examEvent?.description ?? 'exam window';
  } else {
    classification = 'regular';
    reason = 'regular instructional day';
  }

  return {
    date: cd.date,
    classification,
    isInstructionalDay: cd.isInstructionalDay,
    dayOfWeek: cd.dayOfWeek,
    bellScheduleId: cd.bellScheduleId,
    bellScheduleName: cd.bellScheduleName,
    reason,
  };
}

type SchoolYearSpan = { yearId: string; startDate: string; endDate: string };

const inYear = (y: SchoolYearSpan, date: string) => date >= y.startDate.slice(0, 10) && date <= y.endDate.slice(0, 10);

const nextDay = (date: string): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

/** A date with no CalendarDate row, as the school week classifies it; undefined outside every academic year. */
export function weekDayRow(schoolId: string, date: string, years: readonly SchoolYearSpan[], week: Parameters<typeof isWeekend>[1]): CalendarDateResponseDto | undefined {
  const year = years.find((y) => inYear(y, date));
  if (!year) return undefined;
  const weekend = isWeekend(date, week);
  return {
    date,
    schoolId,
    academicYearId: year.yearId,
    dayOfWeek: getDayOfWeek(date),
    isWeekend: weekend,
    isHoliday: false,
    isInstructionalDay: !weekend,
    calendarEvents: [],
  } as unknown as CalendarDateResponseDto;
}

const hasClasses = (cd: CalendarDateResponseDto, classification: ShiftClassification) =>
  !(classification === 'weekend' || classification === 'holiday' || classification === 'vacation') && (cd.isInstructionalDay || !!cd.bellScheduleId);

/**
 * R4B-11 — the date's own bell (CalendarDate.bellScheduleId), else the
 * school's default in effect that day, else the ClassPeriods' own times; for
 * a grade (#1638 B3/B5), the grade's bell comes before the default (see
 * `chooseBell`). Without a grade, `gradeBells` lists the grades whose bell
 * differs from the school-wide one. Blocks a schedule excludes for the
 * weekday are dropped. Null on a day with no classes.
 */
export function bellsForDay(
  cd: CalendarDateResponseDto,
  classification: ShiftClassification,
  classPeriods: ClassPeriodEntity[],
  schedules: BellSchedule[],
  gradeLevel?: string,
): { bell: ShiftBellDto | null; gradeBells: Array<{ gradeLevels: string[]; bell: ShiftBellDto }> } {
  if (!hasClasses(cd, classification)) return { bell: null, gradeBells: [] };
  const weekday = (cd.dayOfWeek || getDayOfWeek(cd.date)) as DayOfWeek;
  const bellOf = (choice: BellChoice) =>
    choice ? bellFromSchedule(choice.schedule, choice.source, weekday, classPeriods) : bellFromClassPeriods(classPeriods);

  const main = chooseBell(schedules, cd, weekday, gradeLevel);
  if (gradeLevel) return { bell: bellOf(main), gradeBells: [] };

  const byBell = new Map<string, { gradeLevels: string[]; choice: NonNullable<BellChoice> }>();
  const grades = new Set(schedules.filter((s) => bellScheduleInEffect(s, cd.date)).flatMap((s) => s.gradeLevels ?? []));
  for (const grade of grades) {
    const choice = chooseBell(schedules, cd, weekday, grade);
    if (!choice || choice.schedule.bellScheduleId === main?.schedule.bellScheduleId) continue;
    const entry = byBell.get(choice.schedule.bellScheduleId) ?? { gradeLevels: [], choice };
    entry.gradeLevels.push(grade);
    byBell.set(choice.schedule.bellScheduleId, entry);
  }
  return {
    bell: bellOf(main),
    gradeBells: [...byBell.values()].map((e) => ({ gradeLevels: e.gradeLevels, bell: bellOf(e.choice) })),
  };
}

@Injectable()
export class ShiftResolverService {
  constructor(
    private readonly calendarDateService: CalendarDateService,
    private readonly dynamoDBClient: DynamoDBClientService,
    @Optional() @Inject(forwardRef(() => AcademicYearsService))
    private readonly academicYearsService?: AcademicYearsService,
  ) {}

  /**
   * Resolve the shift profile for a single school+date, with the bell that
   * times its classes.
   *
   * Throws NotFoundException (from CalendarDateService.getCalendarDate) when
   * no row exists for the date — caller's responsibility to interpret as
   * "calendar not yet generated for this date".
   */
  async resolve(
    schoolId: string,
    date: string,
    context: RequestContext,
    gradeLevel?: string,
  ): Promise<ShiftProfileWithBell> {
    const cd = await this.calendarDateService.getCalendarDate(schoolId, date, context)
      .catch((err) => {
        if (err instanceof NotFoundException) return this.weekDay(schoolId, date, context);
        throw err;
      });
    const profile = classifyShiftFromCalendarDate(cd);
    const { bell, gradeBells } = await this.resolveBell(schoolId, cd, profile.classification, context, gradeLevel);
    return { ...profile, bell, ...(gradeLevel ? { gradeLevel } : { gradeBells }) };
  }

  /** The date's bells (`bellsForDay`), reading the class periods and bells only on a day with classes. */
  private async resolveBell(
    schoolId: string,
    cd: CalendarDateResponseDto,
    classification: ShiftClassification,
    context: RequestContext,
    gradeLevel?: string,
  ): Promise<{ bell: ShiftBellDto | null; gradeBells: Array<{ gradeLevels: string[]; bell: ShiftBellDto }> }> {
    if (!hasClasses(cd, classification)) return { bell: null, gradeBells: [] };
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [classPeriods, schedules] = await Promise.all([
      this.classPeriods(client, schoolId, context),
      this.bellSchedules(client, schoolId, context),
    ]);
    return bellsForDay(cd, classification, classPeriods, schedules, gradeLevel);
  }

  /**
   * FE#1254 — the profile of each date in [from, to] that falls inside one of
   * the school's academic years, as `resolve` gives it, from one read of each
   * source: the range's calendar rows, the years, the school week, the class
   * periods and the bells. The caller bounds the range.
   */
  async resolveRange(schoolId: string, from: string, to: string, context: RequestContext): Promise<{ from: string; to: string; items: ShiftProfileWithBell[] }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [rows, years, week, classPeriods, schedules] = await Promise.all([
      this.calendarDateService.listCalendarDates(schoolId, { from, to, limit: 400 }, context),
      this.academicYears(schoolId, context),
      resolveSchoolDayNames(this.dynamoDBClient, client, context.tenantId, schoolId),
      this.classPeriods(client, schoolId, context),
      this.bellSchedules(client, schoolId, context),
    ]);
    const byDate = new Map(rows.items.map((r) => [r.date, r]));
    const items: ShiftProfileWithBell[] = [];
    for (let date = from; date <= to; date = nextDay(date)) {
      const cd = byDate.get(date) ?? weekDayRow(schoolId, date, years, week);
      if (!cd) continue;
      const profile = classifyShiftFromCalendarDate(cd);
      items.push({ ...profile, ...bellsForDay(cd, profile.classification, classPeriods, schedules) });
    }
    return { from, to, items };
  }

  private async academicYears(schoolId: string, context: RequestContext): Promise<SchoolYearSpan[]> {
    return this.academicYearsService ? (await this.academicYearsService.listAcademicYears(schoolId, context, 100)).items : [];
  }

  /** The date as the school week classifies it, for a date with no CalendarDate row inside one of the school's years. */
  private async weekDay(schoolId: string, date: string, context: RequestContext): Promise<CalendarDateResponseDto> {
    const years = await this.academicYears(schoolId, context);
    if (!years.some((y) => inYear(y, date))) {
      throw new NotFoundException({
        code: 'DATE_OUTSIDE_SCHOOL_YEAR',
        message: `${date} is not in any academic year of this school.`,
        meta: { date },
      });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const week = await resolveSchoolDayNames(this.dynamoDBClient, client, context.tenantId, schoolId);
    return weekDayRow(schoolId, date, years, week) as CalendarDateResponseDto;
  }

  private async classPeriods(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<ClassPeriodEntity[]> {
    const rows = await queryEveryPage<ClassPeriodEntity>(
      this.dynamoDBClient, client, context.tenantId, ClassPeriodKeyBuilder.classPeriodsPrefix(schoolId),
      'entityType = :entityType', { ':entityType': 'CLASSPERIOD' },
    );
    return rows.sort((a, b) => a.sortOrder - b.sortOrder);
  }

  private bellSchedules(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<BellSchedule[]> {
    return queryEveryPage<BellSchedule>(
      this.dynamoDBClient, client, context.tenantId, BellScheduleKeyBuilder.bellSchedulesPrefix(schoolId),
      'entityType = :entityType', { ':entityType': 'BELLSCHEDULE' },
    );
  }
}
