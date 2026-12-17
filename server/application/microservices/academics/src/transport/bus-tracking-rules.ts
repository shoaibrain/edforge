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
 *
 * Rows in the tenant's partition of the academics table; no index:
 * - `TRANSPORT_LOC_CONSENT#{schoolId}#{staffId}`: the driver's current answer;
 * - `TRANSPORT_LIVE#{schoolId}#{routeId}`: the route's trip in progress and its latest fix.
 */

export const BusKeys = {
  consent: (schoolId: string, staffId: string) => `TRANSPORT_LOC_CONSENT#${schoolId}#${staffId}`,
  live: (schoolId: string, routeId: string) => `TRANSPORT_LIVE#${schoolId}#${routeId}`,
  livePrefix: (schoolId: string) => `TRANSPORT_LIVE#${schoolId}#`,
};

/** The consent text the driver accepted; a new text needs a new yes. */
export const BUS_LOCATION_CONSENT_VERSION = 'bus-location-v1';

/** A trip longer than this is over, whether or not the phone ended it. */
export const TRIP_MAX_HOURS = 4;

/** A fix older than this when it arrives is dropped: it is no use to a parent waiting at the stop. */
export const FIX_MAX_AGE_SECONDS = 600;

/** A fix this far in the phone's future is refused (a wrong clock). */
export const FIX_MAX_AHEAD_SECONDS = 60;

/** Readers mark the position stale when the newest fix is older than this. */
export const STALE_AFTER_SECONDS = 120;

export interface LocationFix {
  latitude: number;
  longitude: number;
  accuracyM?: number;
  headingDeg?: number;
  speedKmh?: number;
  recordedAt: string;
}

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
