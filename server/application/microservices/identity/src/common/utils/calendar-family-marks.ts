/**
 * "Families see it" (`familiesSee: false`) lives on the event inside the day's
 * list, and most writers replace that list whole, often from a screen that does
 * not know the field. Every such writer passes the stored list through here so
 * a hidden event stays hidden. When in doubt it errs to hidden.
 */
import { BadRequestException } from '@nestjs/common';
import { academicFlagOn } from '@app/common-utils';
import type { CalendarEvent } from '../entities/calendar-date.entity';

export const hiddenFromFamilies = (e: { familiesSee?: boolean }): boolean => e.familiesSee === false;
export const hasHiddenEvent = (events?: ReadonlyArray<{ familiesSee?: boolean }>): boolean => !!events?.some(hiddenFromFamilies);

const titleOf = (e: CalendarEvent) => (e.description ?? '').trim().toLowerCase();
const markKey = (e: CalendarEvent) => `${e.eventType}\u0000${titleOf(e)}`;

/**
 * Which events of `after` are a hidden stored event that no longer matches by
 * type and title: the same title under another type, or, when the writer can
 * rename (`renames`), another title under the same type. A server writer laying
 * its own event over a day cannot rename, so an unrelated one stays shown.
 */
function replacesHidden(before: readonly CalendarEvent[], after: readonly CalendarEvent[], renames: boolean) {
  const known = new Set(before.map(markKey));
  const kept = new Set(after.map(markKey));
  const lost = before.filter((e) => hiddenFromFamilies(e) && !kept.has(markKey(e)));
  return (event: CalendarEvent): boolean => !known.has(markKey(event)) && event.eventType !== 'instructional_day'
    && lost.some((old) => (titleOf(old) !== '' && titleOf(old) === titleOf(event)) || (renames && old.eventType === event.eventType));
}

/** `after` as it should be stored: `familiesSee` present only when `false`. */
export function keepFamilyMarks(
  before: readonly CalendarEvent[] | undefined,
  after: readonly CalendarEvent[],
  { renames = true }: { renames?: boolean } = {},
): CalendarEvent[] {
  const stored = before ?? [];
  const hidden = new Set(stored.filter(hiddenFromFamilies).map(markKey));
  const inherits = replacesHidden(stored, after, renames);
  return after.map((event) => {
    const { familiesSee, ...rest } = event;
    const hide = familiesSee === false || (familiesSee === undefined && (hidden.has(markKey(event)) || inherits(event)));
    return hide ? { ...rest, familiesSee: false } : rest;
  });
}

/** Whether `after` hides something that is not hidden already. */
function newlyHides(before: readonly CalendarEvent[], after: readonly CalendarEvent[]): boolean {
  const hidden = new Set(before.filter(hiddenFromFamilies).map(markKey));
  const inherits = replacesHidden(before, after, true);
  return after.some((e) => hiddenFromFamilies(e) && !hidden.has(markKey(e)) && !inherits(e));
}

/**
 * The switch gates only new hiding: showing again, and sending back a mark
 * already stored, work with it off, so it never traps stored data.
 */
export async function assertMayHide(
  context: { tenantId: string },
  before: readonly CalendarEvent[] | undefined,
  after: readonly CalendarEvent[],
): Promise<void> {
  if (!newlyHides(before ?? [], after)) return;
  if (await academicFlagOn('acadCalendarFamilyVisibility', context.tenantId)) return;
  throw new BadRequestException({
    code: 'CALENDAR_FAMILIES_SEE_OFF', errorCode: 'CALENDAR_FAMILIES_SEE_OFF',
    message: 'Hiding an event from families is not switched on',
  });
}
