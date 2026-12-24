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
 */

import type { LocationFix } from '@aibrains/shared-types';
import { guardianRecipients, type FamilyStudent } from '../messaging/family-recipients';

export const BusKeys = {
  consent: (schoolId: string, staffId: string) => `TRANSPORT_LOC_CONSENT#${schoolId}#${staffId}`,
  live: (schoolId: string, routeId: string) => `TRANSPORT_LIVE#${schoolId}#${routeId}`,
  livePrefix: (schoolId: string) => `TRANSPORT_LIVE#${schoolId}#`,
  ride: (schoolId: string, tripId: string, studentId: string) => `TRANSPORT_RIDE#${schoolId}#${tripId}#${studentId}`,
  ridePrefix: (schoolId: string, tripId: string) => `TRANSPORT_RIDE#${schoolId}#${tripId}#`,
};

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
