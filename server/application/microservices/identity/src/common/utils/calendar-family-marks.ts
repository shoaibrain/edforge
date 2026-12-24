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

const markKey = (e: CalendarEvent) => `${e.eventType}\u0000${(e.description ?? '').trim().toLowerCase()}`;

/** A hidden stored event with no same type and title in the new list: renamed, retyped or removed. */
function lostHidden(before: readonly CalendarEvent[], after: readonly CalendarEvent[]): boolean {
  const kept = new Set(after.map(markKey));
  return before.some((e) => hiddenFromFamilies(e) && !kept.has(markKey(e)));
}

/** `after` as it should be stored: `familiesSee` present only when `false`. */
export function keepFamilyMarks(before: readonly CalendarEvent[] | undefined, after: readonly CalendarEvent[]): CalendarEvent[] {
  const stored = before ?? [];
  const hidden = new Set(stored.filter(hiddenFromFamilies).map(markKey));
  const known = new Set(stored.map(markKey));
  const lost = lostHidden(stored, after);
  return after.map((event) => {
    const { familiesSee, ...rest } = event;
    const key = markKey(event);
    const hide = familiesSee === false
      || (familiesSee === undefined && (hidden.has(key) || (lost && !known.has(key) && event.eventType !== 'instructional_day')));
    return hide ? { ...rest, familiesSee: false } : rest;
  });
}

/** Whether `after` hides something that is not hidden already. */
function newlyHides(before: readonly CalendarEvent[], after: readonly CalendarEvent[]): boolean {
  const hidden = new Set(before.filter(hiddenFromFamilies).map(markKey));
  const known = new Set(before.map(markKey));
  const lost = lostHidden(before, after);
  return after.some((e) => hiddenFromFamilies(e) && !hidden.has(markKey(e)) && !(lost && !known.has(markKey(e))));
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
