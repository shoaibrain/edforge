import { createHash } from 'crypto';
import { z } from 'zod';
import type { BaseEntity } from '../common/entities/base.entity';
import type { CalendarDate, CalendarEvent } from '../common/entities/calendar-date.entity';
import { filterCalendarEventsForFamily, type FamilyViewerScope } from '../common/utils/calendar-audience';

/**
 * #2425 — place, responsible staff and expected headcount for one event of a
 * CalendarDate, kept in its own row so the day PATCH (which replaces the whole
 * `calendarEvents` array) can never drop them.
 */
export interface CalendarEventDetail extends BaseEntity {
  entityType: 'CALENDAREVENTDETAIL';
  schoolId: string;
  date: string;
  eventKey: string;
  location?: string;
  responsibleStaffIds?: string[];
  expectedHeadcount?: number;
  /** ext:EventKindDescriptor, set when the event came from "add one event". */
  kind?: CalendarAddKind;
  /** Notes for the staff it is for. Never sent to families or students. */
  notes?: string;
  /** The class a teacher's event is for, with its name when it was added. */
  sectionId?: string;
  className?: string;
  /** Who added the event through "add one event": only they may undo it. */
  addedBy?: string;
}

export interface CalendarEventSeen {
  tenantId: string;
  entityKey: string;
  entityType: 'CALENDAREVENTSEEN';
  schoolId: string;
  date: string;
  eventKey: string;
  userId: string;
  seenStamp: string;
  seenAt: string;
}

export const CalendarEventKeys = {
  dayPrefix: (schoolId: string, date: string): string => `CALEVENT#${schoolId}#${date}#`,
  detail: (schoolId: string, date: string, eventKey: string): string =>
    `CALEVENT#${schoolId}#${date}#DETAIL#${eventKey}`,
  seen: (schoolId: string, date: string, eventKey: string, userId: string): string =>
    `CALEVENT#${schoolId}#${date}#SEEN#${eventKey}#${userId}`,
};

export const EVENT_KEY_RE = /^[a-z_]+\.[0-9a-f]{10}\.\d{1,3}$/;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Events carry no id. The key is the event's type, a hash of its description
 * and its rank among same-type, same-description events that day, so it
 * survives a re-save of the day in any order.
 */
export function eventKeysFor(events: readonly CalendarEvent[]): string[] {
  const seen = new Map<string, number>();
  return events.map((ev) => {
    const base = `${ev.eventType}.${sha256(ev.description ?? '').slice(0, 10)}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return `${base}.${n}`;
  });
}

export function changeStamp(event: CalendarEvent, detail?: Pick<CalendarEventDetail, 'location' | 'responsibleStaffIds' | 'expectedHeadcount'> | null): string {
  const parts = {
    t: event.eventType,
    d: event.description ?? null,
    a: event.isAllDay,
    s: event.startTime ?? null,
    e: event.endTime ?? null,
    au: event.audience ?? null,
    g: event.gradeLevelScope ? [...event.gradeLevelScope].sort() : null,
    c: event.category ?? null,
    // Added only when hidden, so stamps already seen stay as they were.
    ...(event.familiesSee === false && { f: false }),
    l: detail?.location ?? null,
    r: detail?.responsibleStaffIds ? [...detail.responsibleStaffIds].sort() : null,
    h: detail?.expectedHeadcount ?? null,
  };
  return sha256(JSON.stringify(parts)).slice(0, 16);
}

export const putCalendarEventDetailSchema = z
  .object({
    location: z.string().trim().min(1).max(120).optional(),
    responsibleStaffIds: z.array(z.string().min(1).max(64)).max(20).optional(),
    expectedHeadcount: z.number().int().min(0).max(100_000).optional(),
  })
  .strict();
export type PutCalendarEventDetailDto = z.infer<typeof putCalendarEventDetailSchema>;

/** The kinds "add one event" takes (ext:EventKindDescriptor). No school stays on the whole-day write. */
export const CALENDAR_ADD_KINDS = ['school', 'club', 'drill', 'deadline', 'staff_meeting', 'fees', 'academic', 'health'] as const;
export type CalendarAddKind = (typeof CALENDAR_ADD_KINDS)[number];

/** How each kind is stored as an Ed-Fi calendar event. */
export const ADD_KIND_EVENT_TYPE: Record<CalendarAddKind, CalendarEvent['eventType']> = {
  school: 'school_program',
  club: 'school_program',
  drill: 'other',
  deadline: 'other',
  staff_meeting: 'other',
  fees: 'other',
  academic: 'school_program',
  health: 'other',
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export const addCalendarEventSchema = z
  .object({
    kind: z.enum(CALENDAR_ADD_KINDS),
    title: z.string().trim().min(1).max(120),
    date: z.string(),
    isAllDay: z.boolean(),
    startTime: z.string().regex(HHMM).optional(),
    endTime: z.string().regex(HHMM).optional(),
    location: z.string().trim().min(1).max(120).optional(),
    notes: z.string().trim().min(1).max(1000).optional(),
    audience: z.enum(['whole_school', 'staff']),
    familiesSee: z.boolean().optional(),
    /** The class a teacher's event is for (#2682). */
    sectionId: z.string().min(1).max(64).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.isAllDay && (v.startTime || v.endTime)) ctx.addIssue({ code: 'custom', path: ['startTime'], message: 'An all-day event has no times' });
    if (!v.isAllDay && (!v.startTime || !v.endTime)) ctx.addIssue({ code: 'custom', path: ['startTime'], message: 'A timed event needs a start and an end' });
    if (v.startTime && v.endTime && v.endTime <= v.startTime) ctx.addIssue({ code: 'custom', path: ['endTime'], message: 'It ends before it starts' });
    if (v.kind === 'staff_meeting' && v.audience !== 'staff') ctx.addIssue({ code: 'custom', path: ['audience'], message: 'A staff meeting is for staff only' });
    if (v.audience === 'staff' && v.familiesSee) ctx.addIssue({ code: 'custom', path: ['familiesSee'], message: 'An event for staff is not shown to families' });
    if (v.kind === 'fees' && v.audience !== 'whole_school') ctx.addIssue({ code: 'custom', path: ['audience'], message: 'A fee date is for the whole school' });
  });
export type AddCalendarEventDto = z.infer<typeof addCalendarEventSchema>;

export interface CalendarEventItemDto {
  eventKey: string;
  eventType: CalendarEvent['eventType'];
  description?: string;
  isAllDay: boolean;
  startTime?: string;
  endTime?: string;
  audience?: CalendarEvent['audience'];
  category?: CalendarEvent['category'];
  /** Present, as `false`, only on an event hidden from families. */
  familiesSee?: boolean;
  gradeLevelScope?: string[];
  blockId?: string;
  blockName?: string;
  location?: string;
  responsibleStaffIds?: string[];
  expectedHeadcount?: number;
  changeStamp: string;
  changedAt?: string;
  seenByMe: boolean;
  unseenCount?: number;
  unseenStaffIds?: string[];
  /** Responsible staff whose record could not be read just now: neither seen nor unseen. */
  unknownCount?: number;
  unknownStaffIds?: string[];
  /** The responsible staff with their names; `name` is absent when the record could not be read. */
  responsibleStaff?: Array<{ staffId: string; name?: string }>;
  /** Staff answer only: the kind and notes of an event added through "add one event". */
  kind?: CalendarAddKind;
  notes?: string;
  sectionId?: string;
  className?: string;
  /** True when this caller added the event, so may undo it. */
  addedByMe?: boolean;
}

export type CalendarRangeEventItemDto = CalendarEventItemDto & { date: string };

export interface CalendarRangeEventsDto {
  schoolId: string;
  from: string;
  to: string;
  items: CalendarRangeEventItemDto[];
}

/**
 * What a parent or student gets: the place of an event they already see on
 * the calendar, nothing else (no staff, headcount or seen state).
 */
export interface CalendarFamilyEventPlaceDto {
  eventKey: string;
  date: string;
  eventType: CalendarEvent['eventType'];
  isAllDay: boolean;
  startTime?: string;
  endTime?: string;
  location: string;
}

export interface CalendarFamilyDayPlacesDto {
  schoolId: string;
  date: string;
  view: 'family';
  items: CalendarFamilyEventPlaceDto[];
}

export interface CalendarFamilyRangePlacesDto {
  schoolId: string;
  from: string;
  to: string;
  view: 'family';
  items: CalendarFamilyEventPlaceDto[];
}

/**
 * Event types whose place a family never gets, even when the event is shown
 * to them: meetings may be one family's or one student's. Staff-only types are
 * already hidden by the calendar's own family filter.
 */
export const FAMILY_PLACE_WITHHELD_TYPES: ReadonlySet<CalendarEvent['eventType']> = new Set(['conference_day']);

/**
 * The places of one day's events for a family viewer. Keys are computed over
 * every event of the day, so they match the staff answer. Only events the
 * calendar's family filter shows, outside the withheld types, with a place.
 */
export function familyPlaces(
  date: string,
  events: readonly CalendarEvent[],
  details: ReadonlyMap<string, Pick<CalendarEventDetail, 'location'>>,
  scope: FamilyViewerScope,
): CalendarFamilyEventPlaceDto[] {
  const keys = eventKeysFor(events);
  const shown = new Set(filterCalendarEventsForFamily(events, scope));
  const out: CalendarFamilyEventPlaceDto[] = [];
  events.forEach((ev, i) => {
    const location = details.get(keys[i])?.location;
    if (!location || !shown.has(ev) || FAMILY_PLACE_WITHHELD_TYPES.has(ev.eventType)) return;
    out.push({
      eventKey: keys[i],
      date,
      eventType: ev.eventType,
      isAllDay: ev.isAllDay,
      ...(ev.startTime && { startTime: ev.startTime }),
      ...(ev.endTime && { endTime: ev.endTime }),
      location,
    });
  });
  return out;
}

export interface CalendarDayEventsDto {
  schoolId: string;
  date: string;
  items: CalendarEventItemDto[];
}

export interface ViewerFacts {
  userId: string;
  leader: boolean;
}

/**
 * One event as Today shows it. `staffUsers` maps each responsible staff id to
 * its signed-in user id (absent when the staff member has no sign-in).
 * Unseen counts go to the staff concerned and leaders only. Staff in
 * `unreadStaff` (record not readable after retries) are reported as unknown,
 * never as unseen, so the page never states something we don't know.
 */
export function toEventItem(
  day: Pick<CalendarDate, 'blockId' | 'blockName'>,
  event: CalendarEvent,
  eventKey: string,
  detail: CalendarEventDetail | undefined,
  seen: ReadonlyMap<string, string>,
  staffUsers: ReadonlyMap<string, string>,
  viewer: ViewerFacts,
  unreadStaff: ReadonlySet<string> = new Set(),
  staffNames: ReadonlyMap<string, string> = new Map(),
): CalendarEventItemDto {
  const stamp = changeStamp(event, detail);
  const staff = detail?.responsibleStaffIds ?? [];
  const concerned = staff.some((id) => staffUsers.get(id) === viewer.userId);
  const unknown = staff.filter((id) => unreadStaff.has(id));
  const unseen = staff.filter((id) => {
    if (unreadStaff.has(id)) return false;
    const user = staffUsers.get(id);
    return !user || seen.get(user) !== stamp;
  });
  return {
    eventKey,
    eventType: event.eventType,
    ...(event.description !== undefined && { description: event.description }),
    isAllDay: event.isAllDay,
    ...(event.startTime && { startTime: event.startTime }),
    ...(event.endTime && { endTime: event.endTime }),
    ...(event.audience && { audience: event.audience }),
    ...(event.category && { category: event.category }),
    ...(event.familiesSee === false && { familiesSee: false }),
    ...(event.gradeLevelScope && { gradeLevelScope: event.gradeLevelScope }),
    ...(day.blockId && { blockId: day.blockId }),
    ...(day.blockName && { blockName: day.blockName }),
    ...(detail?.location && { location: detail.location }),
    ...(staff.length > 0 && { responsibleStaffIds: staff }),
    ...(staff.length > 0 && {
      responsibleStaff: staff.map((id) => {
        const name = staffNames.get(id);
        return name ? { staffId: id, name } : { staffId: id };
      }),
    }),
    ...(detail?.expectedHeadcount !== undefined && { expectedHeadcount: detail.expectedHeadcount }),
    ...(detail?.kind && { kind: detail.kind }),
    ...(detail?.notes && { notes: detail.notes }),
    ...(detail?.sectionId && { sectionId: detail.sectionId, className: detail.className }),
    ...(detail?.addedBy && { addedByMe: detail.addedBy === viewer.userId }),
    changeStamp: stamp,
    ...(detail?.updatedAt && { changedAt: detail.updatedAt }),
    seenByMe: seen.get(viewer.userId) === stamp,
    ...(staff.length > 0 && (concerned || viewer.leader) && {
      unseenCount: unseen.length,
      unseenStaffIds: unseen,
      ...(unknown.length > 0 && { unknownCount: unknown.length, unknownStaffIds: unknown }),
    }),
  };
}
