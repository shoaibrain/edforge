/**
 * A school changes its school week from a date.
 *
 * Every reader takes a day's CalendarDate row first and the configured week
 * only when there is none. So every day of a running or past year gets a row
 * (before the date as it was held, from the date under the new week) and the
 * ordinary rows from the date move to the new week; holidays, closures and
 * rows that already differed from the old week stay. The configured week can
 * then go on reading as the old one until the date, however far off it is.
 *
 * Safe to run again: it only adds missing rows and only moves rows that
 * still follow one of the weeks being replaced.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { queryEveryPage } from '../common/services/query-pages';
import type { RequestContext } from '../common/entities/base.entity';
import {
  CalendarDate,
  CalendarDateKeyBuilder,
  CalendarEvent,
  createCalendarDateEntity,
  getDayOfWeek,
} from '../common/entities/calendar-date.entity';
import { AcademicSessionKeyBuilder, type AcademicSession } from '../common/entities/academic-session.entity';
import type { AcademicYear } from '../common/entities/academic-year.entity';

/** How far ahead a change may start. */
export const WEEK_CHANGE_MAX_DAYS_AHEAD = 366;
/** A pending change older than this did not finish and may be taken over. */
export const WEEK_CHANGE_STALE_MS = 60_000;

export interface PendingWeekChange {
  from: string;
  schoolDays: number[];
  startedAt: string;
}

export interface WeekChange {
  schoolId: string;
  from: string;
  /** The week in force until now, plus the target of a change that stopped halfway. */
  previous: ReadonlyArray<readonly number[]>;
  next: readonly number[];
}

const WRITE_CONCURRENCY = 25;

export const addDays = (date: string, days: number): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

const weekday = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay();

export const sameWeek = (a: readonly number[], b: readonly number[]): boolean =>
  [...new Set(a)].sort().join() === [...new Set(b)].sort().join();

const isWeekendMark = (e: CalendarEvent) => e.eventType === 'non_instructional_day' && e.description === 'Weekend';

/** Events that say nothing about whether the school is open. */
const OPEN_EVENTS = new Set<string>(['instructional_day', 'exam_window', 'monthly_test', 'school_program']);

/** An ordinary day of `week`: open exactly when the week says so, with nothing that closes it. */
function followsWeek(row: CalendarDate, week: ReadonlySet<number>): boolean {
  const open = week.has(weekday(row.date));
  if (row.isHoliday || row.isInstructionalDay !== open || Boolean(row.isWeekend) === open) return false;
  return (row.calendarEvents ?? []).every((e) => OPEN_EVENTS.has(e.eventType) || (!open && isWeekendMark(e)));
}

const weekEvent = (open: boolean): CalendarEvent =>
  open
    ? { eventType: 'instructional_day', isAllDay: true }
    : { eventType: 'non_instructional_day', description: 'Weekend', isAllDay: true };

async function inChunks<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += WRITE_CONCURRENCY) {
    await Promise.all(items.slice(i, i + WRITE_CONCURRENCY).map(work));
  }
}

const unlessRaced = async (write: Promise<unknown>): Promise<void> => {
  try {
    await write;
  } catch (err) {
    // Someone wrote this day in between: their row stands.
    if ((err as { name?: string })?.name !== 'ConditionalCheckFailedException') throw err;
  }
};

export async function applyWeekChange(
  db: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  change: WeekChange,
  context: RequestContext,
): Promise<{ daysWritten: number; daysMoved: number }> {
  const { schoolId, from, next } = change;
  const { tenantId, userId } = context;
  const nextWeek = new Set(next);
  const oldWeeks = change.previous.map((w) => new Set(w));
  const current = oldWeeks[0];
  const now = new Date().toISOString();

  const [years, rows] = await Promise.all([
    queryEveryPage<AcademicYear>(db, client, tenantId, `SCHOOL#${schoolId}#YEAR#`, 'entityType = :et', { ':et': 'ACADEMIC_YEAR' }),
    queryEveryPage<CalendarDate>(db, client, tenantId, CalendarDateKeyBuilder.calendarDatesPrefix(schoolId), 'entityType = :et', { ':et': 'CALENDARDATE' }, 500, true),
  ]);
  const byDate = new Map(rows.map((r) => [r.date, r]));

  // 1. A row for every day: as held before the date, the new week from it. A
  // year still being planned, with no calendar yet, is left for its own setup.
  const missing: CalendarDate[] = [];
  for (const year of years) {
    if ((year as { isActive?: boolean }).isActive === false) continue;
    if (year.status === 'planning' && !rows.some((r) => r.academicYearId === year.yearId)) continue;
    for (let date = year.startDate.slice(0, 10); date <= year.endDate.slice(0, 10); date = addDays(date, 1)) {
      if (byDate.has(date)) continue;
      const past = date < from;
      const open = (past ? current : nextWeek).has(weekday(date));
      // Past days are the school's record; later ones stay the generator's.
      const by = past ? userId : 'SYSTEM';
      const row = createCalendarDateEntity(tenantId, schoolId, {
        date,
        academicYearId: year.yearId,
        calendarEvents: [weekEvent(open)],
        isInstructionalDay: open,
        isHoliday: false,
        isWeekend: !open,
        dayOfWeek: getDayOfWeek(date),
        createdAt: now,
        createdBy: by,
        updatedAt: now,
        updatedBy: by,
        version: 1,
      });
      byDate.set(date, row);
      missing.push(row);
    }
  }
  await inChunks(missing, (row) => unlessRaced(db.putItem(client, row, 'attribute_not_exists(entityKey)')));

  // Past generator rows are taken out of the generator's hands, so a later
  // regenerate under the new week cannot rewrite them.
  const pastSystem = rows.filter((r) => r.date < from && r.createdBy === 'SYSTEM' && r.updatedBy === 'SYSTEM');
  await inChunks(pastSystem, async (r) => {
    await db.updateItem(client, tenantId, r.entityKey, 'SET updatedBy = :by', { ':by': userId }, 'attribute_exists(entityKey)');
  });

  // 2. Ordinary days from the change.
  const moving = rows.filter((r) => {
    if (r.date < from) return false;
    const open = nextWeek.has(weekday(r.date));
    return r.isInstructionalDay !== open && oldWeeks.some((w) => followsWeek(r, w));
  });
  await inChunks(moving, async (r) => {
    const open = nextWeek.has(weekday(r.date));
    const events = [
      weekEvent(open),
      ...(r.calendarEvents ?? []).filter((e) => e.eventType !== 'instructional_day' && !isWeekendMark(e)),
    ];
    const versioned = typeof r.version === 'number';
    await unlessRaced(db.updateItem(
      client,
      tenantId,
      r.entityKey,
      `SET calendarEvents = :events, isInstructionalDay = :open, isWeekend = :closed, updatedAt = :now, #version = :nextVersion${open ? '' : ' REMOVE bellScheduleId'}`,
      { ':events': events, ':open': open, ':closed': !open, ':now': now, ':nextVersion': (r.version ?? 0) + 1, ...(versioned && { ':version': r.version }) },
      versioned ? '#version = :version' : 'attribute_not_exists(#version)',
      { '#version': 'version' },
    ));
    r.isInstructionalDay = open;
  });

  // 3. Term day counts (Ed-Fi Session.totalInstructionalDays).
  const sessions = await queryEveryPage<AcademicSession>(
    db, client, tenantId, AcademicSessionKeyBuilder.academicSessionsPrefix(schoolId), 'entityType = :et', { ':et': 'ACADEMIC_SESSION' },
  );
  const counted = new Set<string>();
  for (const session of [...sessions].sort((a, b) => a.beginDate.localeCompare(b.beginDate))) {
    let days = 0;
    for (let date = session.beginDate.slice(0, 10); date <= session.endDate.slice(0, 10); date = addDays(date, 1)) {
      const open = byDate.get(date)?.isInstructionalDay ?? nextWeek.has(weekday(date));
      if (open && !counted.has(date)) {
        counted.add(date);
        days++;
      }
    }
    if ((session as { isActive?: boolean }).isActive === false || session.endDate.slice(0, 10) < from) continue;
    await db.updateItem(
      client,
      tenantId,
      session.entityKey,
      'SET totalInstructionalDays = :days, updatedAt = :now',
      { ':days': days, ':now': now },
      'attribute_exists(entityKey)',
    );
  }

  return { daysWritten: missing.length, daysMoved: moving.length };
}
