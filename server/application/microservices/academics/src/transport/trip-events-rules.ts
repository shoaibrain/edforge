/**
 * #2435 — trip events, the stand-in bus and the help phone: keys and rules,
 * with no framework imports. Behind `acadTransportTripEvents`.
 *
 * - A delay or a help call is written on the running trip's row
 *   (`TRANSPORT_LIVE#…`), so it goes when the trip does; each one is audited.
 * - The crew a family sees is snapshotted on the trip row when it starts: the
 *   driver's first name and the bus's plate and colour, never a full name,
 *   phone or email.
 * - The help phone goes back only to the driver, never to families.
 *
 * Rows in the tenant's partition of the academics table; no index:
 * - `TRANSPORT_STANDIN#{schoolId}#{routeId}#{date}#{direction}`: the vehicle
 *   (and driver) replacing the route's own for one school day and direction;
 * - `TRANSPORT_SETTINGS#{schoolId}`: the school's transport help phone.
 */

export const TripEventKeys = {
  standIn: (schoolId: string, routeId: string, date: string, direction: string) => `TRANSPORT_STANDIN#${schoolId}#${routeId}#${date}#${direction}`,
  standInPrefix: (schoolId: string) => `TRANSPORT_STANDIN#${schoolId}#`,
  settings: (schoolId: string) => `TRANSPORT_SETTINGS#${schoolId}`,
};

/** A stand-in row is removed this many days after the end of its date. */
export const STANDIN_RETENTION_DAYS = 2;

export function standInExpiry(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00.000Z`) / 1000) + (1 + STANDIN_RETENTION_DAYS) * 86400;
}

/** The first word of a display name; nothing when there is none. */
export function firstNameOf(displayName: string | null | undefined): string | undefined {
  const first = displayName?.trim().split(/\s+/)[0];
  return first ? first.slice(0, 40) : undefined;
}
