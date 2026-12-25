/**
 * #2432 — a family's change to a child's bus plan: "not riding" on some trips.
 * Behind `acadTransportPlanChanges` (and `acadTransport`).
 *
 * Rows in the tenant's partition of the academics table; no index:
 * - `TRANSPORT_PLAN#{schoolId}#{studentId}#{changeId}`: the change, its trips and who said it;
 * - `TRANSPORT_PLAN_ROUTE#{schoolId}#{routeId}#{date}#{studentId}#{changeId}`: one pointer per
 *   date, so the route's riders for a day are one query.
 * Both are removed a day after the change's last date.
 */

import { createHash } from 'crypto';
import type { BusTripDirection, NotRidingEntryDto } from '@aibrains/shared-types';
import { tripOver } from './bus-tracking-rules';

export const PlanKeys = {
  change: (schoolId: string, studentId: string, changeId: string) => `TRANSPORT_PLAN#${schoolId}#${studentId}#${changeId}`,
  changePrefix: (schoolId: string, studentId: string) => `TRANSPORT_PLAN#${schoolId}#${studentId}#`,
  routeDay: (schoolId: string, routeId: string, date: string, studentId: string, changeId: string) => `TRANSPORT_PLAN_ROUTE#${schoolId}#${routeId}#${date}#${studentId}#${changeId}`,
  routeDayPrefix: (schoolId: string, routeId: string, date: string) => `TRANSPORT_PLAN_ROUTE#${schoolId}#${routeId}#${date}#`,
};

export interface PlanAuthor { name: string; relation: string }

export interface PlanChange {
  tenantId: string;
  entityKey: string;
  entityType: 'TRANSPORT_PLAN';
  schoolId: string;
  studentId: string;
  routeId: string;
  changeId: string;
  kind: 'notRiding' | 'otherCollector';
  collectorId?: string;
  directions: BusTripDirection[];
  dates: string[];
  by: PlanAuthor;
  createdBy: string;
  createdAt: string;
  ttl: number;
}

export interface PlanRouteDay {
  /** Absent on rows written before `otherCollector`: not riding. */
  kind?: PlanChange['kind'];
  collectorId?: string;
  tenantId: string;
  entityKey: string;
  entityType: 'TRANSPORT_PLAN_ROUTE';
  schoolId: string;
  routeId: string;
  studentId: string;
  changeId: string;
  date: string;
  directions: BusTripDirection[];
  by: PlanAuthor;
  ttl: number;
}

/**
 * The change's id comes from the caller and their `mutationId`, so a retry
 * lands on the same row and another caller's id cannot collide with it.
 */
export function planChangeId(schoolId: string, studentId: string, userId: string, mutationId: string): string {
  const h = createHash('sha256').update(`${schoolId}|${studentId}|${userId}|${mutationId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function addIsoDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Removed the day after the last date has passed everywhere. */
export function planExpiry(dates: string[]): number {
  const last = [...dates].sort().at(-1) as string;
  return Math.floor(Date.parse(`${addIsoDays(last, 2)}T00:00:00Z`) / 1000);
}

/**
 * A trip has started for `date` and `direction` when the route's live trip
 * runs in that direction and started that day in the school's time zone.
 * The live row is deleted when a trip ends, so an ended trip is not seen here.
 */
export function tripStarted(
  live: { direction: BusTripDirection; startedAt: string } | null,
  date: string,
  directions: BusTripDirection[],
  startedOn: (iso: string) => string,
  now: Date,
): boolean {
  return !!live && !tripOver(live.startedAt, now) && directions.includes(live.direction) && startedOn(live.startedAt) === date;
}

export function notRidingEntries(change: Pick<PlanChange, 'changeId' | 'directions' | 'dates' | 'by'>, from: string): NotRidingEntryDto[] {
  return change.dates.filter((d) => d >= from)
    .flatMap((date) => change.directions.map((direction) => ({ changeId: change.changeId, direction, date, by: change.by })));
}

export function byDateThenDirection(a: NotRidingEntryDto, b: NotRidingEntryDto): number {
  return a.date.localeCompare(b.date) || (a.direction === b.direction ? 0 : a.direction === 'to_school' ? -1 : 1);
}
