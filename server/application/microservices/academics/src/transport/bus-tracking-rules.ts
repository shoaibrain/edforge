/**
 * #1935 (C4.8) — live bus location from the driver's own phone: keys and
 * rules, with no framework imports.
 *
 * Privacy design (no GPS hardware; the driver's phone shares its location):
 * - A driver shares only after they say yes themselves, to a named consent
 *   text (`BUS_LOCATION_CONSENT_VERSION`). Nobody can say yes for them, and
 *   they can withdraw at any time; withdrawing ends their trips and deletes
 *   the position at once.
 * - A position is taken only between the driver starting and ending a trip on
 *   a route they drive. Outside a trip nothing is accepted.
 * - When the route's driver changes during a trip, the new driver's start
 *   takes the trip over (audited); the old phone's fixes then stop matching.
 * - Only the latest position of a trip is kept, on one row per route. There is
 *   no location history: each fix overwrites the last, and the audit records
 *   trips started and ended without coordinates.
 * - The row goes when the trip ends, and DynamoDB TTL removes it at the
 *   latest `TRIP_MAX_HOURS` after the trip started if the phone never ends it.
 *   Readers also treat an older trip as ended, since TTL deletes late.
 * - A guardian sees only the bus of their own child's assigned route, only
 *   while it is on a trip; school-scope staff see the school's buses.
 *   A teacher (classroom scope) sees the child's route and stops but never
 *   the live position: a class teacher has no task that needs where the bus
 *   (and so its driver) is right now, and fewer readers is less exposure.
 *   A guardian the school marked `contactRestricted` gets no bus view at all
 *   (no position, ride times, route or stops) and no alerts.
 *   The full design is in docs/decisions/child-location-privacy.md.
 *
 * Boarding (C4.7): the driver scans a rider's student ID card QR (the same
 * code as the gate scan, #1934) when the child gets on and off. A ride row
 * holds the trip, the child and two times, never a position. It does not mark
 * the roll call: the register is still taken at school. The child's guardian
 * and their teachers see the two times of the running trip (no position). Ride rows go after
 * `RIDE_RETENTION_DAYS`, long enough to answer a guardian's question about a
 * term's trips, short enough not to become a travel history.
 *
 * Alerts (C4.5): in-app notes to a child's linked guardians when the bus is
 * near their stop (`NEAR_STOP_METERS`, once per stop per trip), when the child
 * boards and when they get off. A guardian with a contact restriction gets
 * none. An alert names the route, the stop or the child, never coordinates.
 *
 * Rows in the tenant's partition of the academics table; no index:
 * - `TRANSPORT_LOC_CONSENT#{schoolId}#{staffId}`: the driver's current answer;
 * - `TRANSPORT_LIVE#{schoolId}#{routeId}`: the route's trip in progress and its latest fix;
 * - `TRANSPORT_RIDE#{schoolId}#{tripId}#{studentId}`: when a rider got on and off on a trip.
 * - `TRANSPORT_STOP_TIMES#{schoolId}#{routeId}#{direction}#{startedAt}#{tripId}`
 *   (#2436, acadTransportStopTimes): when the bus reached and left each stop
 *   on a trip, from the driver's phone or the first scan at a rider's stop.
 *   Stop ids and times only, never a position; it goes with the ride rows.
 *   The route's last trips in a direction are one query on the prefix, which
 *   is how stop times are learned (the median per stop), and how a trip
 *   nobody ended is closed: at the last stop's learned time plus
 *   `AUTO_CLOSE_MARGIN_MINUTES`, or that margin after the bus reaches that
 *   stop, never later than `TRIP_MAX_HOURS`.
 */

import type { LocationFix } from '@aibrains/shared-types';
import { guardianRecipients, type FamilyStudent } from '../messaging/family-recipients';

export const BusKeys = {
  consent: (schoolId: string, staffId: string) => `TRANSPORT_LOC_CONSENT#${schoolId}#${staffId}`,
  live: (schoolId: string, routeId: string) => `TRANSPORT_LIVE#${schoolId}#${routeId}`,
  livePrefix: (schoolId: string) => `TRANSPORT_LIVE#${schoolId}#`,
  ride: (schoolId: string, tripId: string, studentId: string) => `TRANSPORT_RIDE#${schoolId}#${tripId}#${studentId}`,
  ridePrefix: (schoolId: string, tripId: string) => `TRANSPORT_RIDE#${schoolId}#${tripId}#`,
  /** One per trip of a school day, kept after the live row is gone. */
  log: (schoolId: string, date: string, tripId: string) => `TRANSPORT_TRIP_LOG#${schoolId}#${date}#${tripId}`,
  logPrefix: (schoolId: string, date: string) => `TRANSPORT_TRIP_LOG#${schoolId}#${date}#`,
  lastCheck: (schoolId: string, routeId: string) => `TRANSPORT_LAST_CHECK#${schoolId}#${routeId}`,
  stopTimes: (schoolId: string, routeId: string, direction: string, startedAt: string, tripId: string) =>
    `TRANSPORT_STOP_TIMES#${schoolId}#${routeId}#${direction}#${startedAt}#${tripId}`,
  stopTimesPrefix: (schoolId: string, routeId: string, direction: string) => `TRANSPORT_STOP_TIMES#${schoolId}#${routeId}#${direction}#`,
};

/** Stop times are learned from this many of the route's latest trips in a direction. */
export const STOP_TIMES_TRIPS = 20;

/** Fewer learned trips than this and a route has no learned times: no lateness, no early close. */
export const STOP_TIMES_MIN_TRIPS = 3;

/** A trip nobody ended closes this long after its last stop. */
export const AUTO_CLOSE_MARGIN_MINUTES = 30;

export interface TripStopTimes {
  tripId: string;
  startedAt: string;
  reached?: Record<string, string>;
  left?: Record<string, string>;
}

export interface LearnedStopTime {
  stopId: string;
  medianMinutesFromStart: number;
  /** How much the stop varies: the interquartile range (75th minus 25th percentile) of minutes from start, rounded to whole minutes. */
  spreadMinutes: number;
  trips: number;
}

/** The q-quantile of sorted values, interpolated between neighbours. */
function quantile(sorted: readonly number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Minutes from the trip's start to the bus at the stop: when it reached it, or left it when only that was sent. */
export function minutesAtStop(trip: TripStopTimes, stopId: string): number | undefined {
  const at = trip.reached?.[stopId] ?? trip.left?.[stopId];
  return at === undefined ? undefined : (Date.parse(at) - Date.parse(trip.startedAt)) / 60000;
}

/** The median minutes from start per stop over the given trips, rounded to a tenth. */
export function learnStopTimes(trips: readonly TripStopTimes[]): LearnedStopTime[] {
  const byStop = new Map<string, number[]>();
  for (const trip of trips) {
    for (const stopId of new Set([...Object.keys(trip.reached ?? {}), ...Object.keys(trip.left ?? {})])) {
      const minutes = minutesAtStop(trip, stopId);
      if (minutes !== undefined && minutes >= 0) byStop.set(stopId, [...(byStop.get(stopId) ?? []), minutes]);
    }
  }
  return [...byStop].map(([stopId, minutes]) => {
    const sorted = [...minutes].sort((a, b) => a - b);
    return {
      stopId,
      medianMinutesFromStart: Math.round(quantile(sorted, 0.5) * 10) / 10,
      spreadMinutes: Math.round(quantile(sorted, 0.75) - quantile(sorted, 0.25)),
      trips: minutes.length,
    };
  })
    .sort((a, b) => a.medianMinutesFromStart - b.medianMinutesFromStart);
}

/** The route's last stop in the direction: the learned stop furthest from the start, once enough trips are learned. */
export function finalStop(learned: readonly LearnedStopTime[]): LearnedStopTime | undefined {
  const known = learned.filter((s) => s.trips >= STOP_TIMES_MIN_TRIPS);
  return known.length ? known[known.length - 1] : undefined;
}

/** When a trip nobody ends is closed: never after `TRIP_MAX_HOURS`; earlier once the last stop is learned or reached. */
export function closeByFor(startedAt: string, learned: readonly LearnedStopTime[], finalReachedAt?: string): string {
  const cap = Date.parse(startedAt) + TRIP_MAX_HOURS * 3600 * 1000;
  const margin = AUTO_CLOSE_MARGIN_MINUTES * 60000;
  const last = finalStop(learned);
  const candidates = [cap];
  if (last) candidates.push(Date.parse(startedAt) + last.medianMinutesFromStart * 60000 + margin);
  if (finalReachedAt) candidates.push(Date.parse(finalReachedAt) + margin);
  return new Date(Math.min(...candidates)).toISOString();
}

/** Minutes behind the usual pace at the last stop the bus reached; undefined without learned times for it. */
export function lateMinutes(trip: TripStopTimes, learned: readonly LearnedStopTime[]): number | undefined {
  const reached = Object.entries(trip.reached ?? {}).sort((a, b) => a[1].localeCompare(b[1]));
  const latest = reached[reached.length - 1];
  if (!latest) return undefined;
  const usual = learned.find((s) => s.stopId === latest[0] && s.trips >= STOP_TIMES_MIN_TRIPS);
  if (!usual) return undefined;
  return Math.round((Date.parse(latest[1]) - Date.parse(trip.startedAt)) / 60000 - usual.medianMinutesFromStart) || 0;
}

/** The route's stops in the order a trip in `direction` passes them: as drawn to school, reversed from school. */
export function stopsInTripOrder<T>(stops: readonly T[], direction: 'to_school' | 'from_school'): T[] {
  return direction === 'from_school' ? [...stops].reverse() : [...stops];
}

/** When the bus is due at the stop: the trip's start plus the stop's learned median, once three trips are learned. */
export function expectedAt(startedAt: string, learned: readonly LearnedStopTime[], stopId: string): string | null {
  const usual = learned.find((s) => s.stopId === stopId && s.trips >= STOP_TIMES_MIN_TRIPS);
  return usual ? new Date(Date.parse(startedAt) + Math.round(usual.medianMinutesFromStart * 60000)).toISOString() : null;
}

const EARTH_RADIUS_M = 6_371_000;

/** Great-circle metres between two points, rounded to the metre. */
export function haversineMetres(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLon = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h))));
}

/** A ride row is removed this many days after its trip started. */
export const RIDE_RETENTION_DAYS = 90;

export function rideExpiry(tripStartedAt: string): number {
  return Math.floor(Date.parse(tripStartedAt) / 1000) + RIDE_RETENTION_DAYS * 86400;
}

/**
 * A boarding scan's time is usable when it falls inside the trip and is not
 * from a clock running ahead; a phone that was offline sends its queue late,
 * so there is no maximum age while the trip runs.
 */
export function scanTimeUsable(at: string, tripStartedAt: string, now: Date): boolean {
  const ms = Date.parse(at);
  return Number.isFinite(ms) && ms >= Date.parse(tripStartedAt) - FIX_MAX_AHEAD_SECONDS * 1000 && ms <= now.getTime() + FIX_MAX_AHEAD_SECONDS * 1000;
}

/** A trip longer than this is over, whether or not the phone ended it. */
export const TRIP_MAX_HOURS = 4;

/** A fix older than this when it arrives is dropped: it is no use to a parent waiting at the stop. */
export const FIX_MAX_AGE_SECONDS = 600;

/** A fix this far in the phone's future is refused (a wrong clock). */
export const FIX_MAX_AHEAD_SECONDS = 60;

/** Readers mark the position stale when the newest fix is older than this. */
export const STALE_AFTER_SECONDS = 120;


/**
 * The newest fix of a batch worth keeping, or undefined: a fix from before the
 * trip started, too old, or from a clock running ahead is dropped.
 */
export function newestUsableFix(fixes: readonly LocationFix[], tripStartedAt: string, now: Date): LocationFix | undefined {
  const nowMs = now.getTime();
  const startMs = Date.parse(tripStartedAt);
  let best: LocationFix | undefined;
  let bestMs = -Infinity;
  for (const fix of fixes) {
    const at = Date.parse(fix.recordedAt);
    if (!Number.isFinite(at)) continue;
    if (at < startMs || at < nowMs - FIX_MAX_AGE_SECONDS * 1000 || at > nowMs + FIX_MAX_AHEAD_SECONDS * 1000) continue;
    if (at > bestMs) {
      best = fix;
      bestMs = at;
    }
  }
  return best;
}

/** The epoch second DynamoDB TTL removes a trip's row at. */
export function tripExpiry(startedAt: string): number {
  return Math.floor(Date.parse(startedAt) / 1000) + TRIP_MAX_HOURS * 3600;
}

/** A trip past its maximum length is over even while its row still exists. */
export function tripOver(startedAt: string, now: Date): boolean {
  return now.getTime() >= Date.parse(startedAt) + TRIP_MAX_HOURS * 3600 * 1000;
}

/** A trip past its maximum length, or past the time it closes by (#2436), is over even while its row still exists. */
export function tripDone(trip: { startedAt: string; closeBy?: string }, now: Date): boolean {
  return tripOver(trip.startedAt, now) || (!!trip.closeBy && now.getTime() >= Date.parse(trip.closeBy));
}

export function fixStale(recordedAt: string | undefined, now: Date): boolean {
  return !recordedAt || now.getTime() - Date.parse(recordedAt) > STALE_AFTER_SECONDS * 1000;
}

/** The bus is "near" a stop within this distance of it. */
export const NEAR_STOP_METERS = 500;

/** Great-circle distance in metres. */
export function distanceMeters(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

/** The stops with coordinates within `NEAR_STOP_METERS` of the fix. */
export function stopsNear<S extends { stopId: string; latitude?: number; longitude?: number }>(stops: readonly S[], fix: LocationFix): S[] {
  return stops.filter((s) => s.latitude !== undefined && s.longitude !== undefined
    && distanceMeters(fix, { latitude: s.latitude, longitude: s.longitude }) <= NEAR_STOP_METERS);
}

/**
 * Party keys of the guardians who get a child's bus alerts, by the family-message
 * rule without its school match: in a school group one bus carries children of
 * several schools, so a rider is checked at their own school, not the route's.
 */
export function alertGuardians(student: FamilyStudent): string[] {
  return guardianRecipients(student);
}
