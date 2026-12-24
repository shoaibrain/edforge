/**
 * BS dates for the pilot scripts, from the calendar @aibrains/shared-types has
 * today. @edforge/pilot-fixtures is locked to an older copy with other month
 * lengths: its date functions reject real days (2083/06/31) and, after them,
 * are a day out. So these use the fixture's data, not its date functions.
 */
import { bsToGregorian, gregorianToBs } from '@aibrains/shared-types';
import {
  eventsOnDate,
  WEEKDAY_TOKENS,
  type DayClassification,
  type PilotFixture,
  type WeekdayToken,
} from '@edforge/pilot-fixtures';

export interface BsDay {
  /** YYYY/MM/DD */
  bsDate: string;
  adDate: string;
  weekday: WeekdayToken;
}

export type NonInstructionalKind = 'holiday' | 'weekend' | 'vacation';

const pad = (n: number) => String(n).padStart(2, '0');

function adOf(bsDate: string): string {
  const [year, month, day] = bsDate.split('/').map(Number);
  return bsToGregorian(year, month, day);
}

/** Every day from `startBsDate` to `endBsDate`, both included. */
export function bsDaysBetween(startBsDate: string, endBsDate: string): BsDay[] {
  const end = adOf(endBsDate);
  const days: BsDay[] = [];
  for (let noon = Date.parse(`${adOf(startBsDate)}T12:00:00Z`); ; noon += 86_400_000) {
    const date = new Date(noon);
    const adDate = date.toISOString().slice(0, 10);
    if (adDate > end) return days;
    const bs = gregorianToBs(adDate);
    days.push({ bsDate: `${bs.year}/${pad(bs.month)}/${pad(bs.day)}`, adDate, weekday: WEEKDAY_TOKENS[date.getUTCDay()] });
  }
}

/** The AD date and weekday of one BS date. */
export function bsDayOf(bsDate: string): BsDay {
  return bsDaysBetween(bsDate, bsDate)[0];
}

/** The holiday or break the fixture lists on a BS date, whatever its weekday; null if none. */
export function holidayKind(
  fixture: Pick<PilotFixture, 'holidaysConsolidated'>,
  bsDate: string,
): 'holiday' | 'vacation' | null {
  // Zero-padded BS dates compare as text.
  const block = fixture.holidaysConsolidated.blocks.find((b) => bsDate >= b.startBsDate && bsDate <= b.endBsDate);
  if (block) return block.category === 'school_specific' ? 'vacation' : 'holiday';
  return fixture.holidaysConsolidated.singleDayHolidays.some((h) => h.bsDate === bsDate) ? 'holiday' : null;
}

/** For a day with no classes, which kind, in the loader's order (`shiftProfileForDate`); null on any other day. */
export function nonInstructionalKind(
  fixture: Pick<PilotFixture, 'metadata' | 'holidaysConsolidated'>,
  day: BsDay,
): NonInstructionalKind | null {
  if (!fixture.metadata.schoolDays.includes(day.weekday)) return 'weekend';
  return holidayKind(fixture, day.bsDate);
}

/** A BS date's classification, by the rules of the loader's `shiftProfileForDate`. */
export function classificationOn(fixture: PilotFixture, bsDate: string): DayClassification {
  const off = nonInstructionalKind(fixture, bsDayOf(bsDate));
  if (off) return off;
  return eventsOnDate(fixture, bsDate).some((e) => e.eventType === 'exam_window') ? 'exam_day' : 'regular';
}

/** School days from `startBsDate` to `endBsDate`, both included. Exam days count. */
export function instructionalDayCount(fixture: PilotFixture, startBsDate: string, endBsDate: string): number {
  return bsDaysBetween(startBsDate, endBsDate).filter((day) => nonInstructionalKind(fixture, day) === null).length;
}
