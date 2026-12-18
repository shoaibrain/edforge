/**
 * #1935 (C4.2, slice 1) — transport keys and rules, with no framework imports.
 *
 * Rows sit in the tenant's own partition of the academics table; no index:
 * - `TRANSPORT_VEHICLE#{schoolId}#{vehicleId}`: a bus or van, its seats and usual driver;
 * - `TRANSPORT_REG#{schoolId}#{registration}`: keeps a registration number unique per school;
 * - `TRANSPORT_ROUTE#{schoolId}#{routeId}`: a route, its ordered stops, vehicle, driver, the
 *   finance fee structure that charges it, and `riderCount` (raised under the vehicle's seats);
 * - `TRANSPORT_ASSIGN#{schoolId}#{studentId}`: the student's current route and stops;
 * - `TRANSPORT_RIDER#{schoolId}#{routeId}#{studentId}`: the route's roster, one row per rider.
 */

import type { RouteStop } from '@aibrains/shared-types';

export const TransportKeys = {
  vehicle: (schoolId: string, vehicleId: string) => `TRANSPORT_VEHICLE#${schoolId}#${vehicleId}`,
  vehiclePrefix: (schoolId: string) => `TRANSPORT_VEHICLE#${schoolId}#`,
  registration: (schoolId: string, registration: string) => `TRANSPORT_REG#${schoolId}#${registration}`,
  route: (schoolId: string, routeId: string) => `TRANSPORT_ROUTE#${schoolId}#${routeId}`,
  routePrefix: (schoolId: string) => `TRANSPORT_ROUTE#${schoolId}#`,
  assignment: (schoolId: string, studentId: string) => `TRANSPORT_ASSIGN#${schoolId}#${studentId}`,
  rider: (schoolId: string, routeId: string, studentId: string) => `TRANSPORT_RIDER#${schoolId}#${routeId}#${studentId}`,
  riderPrefix: (schoolId: string, routeId: string) => `TRANSPORT_RIDER#${schoolId}#${routeId}#`,
  feePeriod: (schoolId: string, studentId: string, periodId: string) => `TRANSPORT_FEE#${schoolId}#${studentId}#${periodId}`,
  feePrefix: (schoolId: string, studentId: string) => `TRANSPORT_FEE#${schoolId}#${studentId}#`,
};

/** A registration number as printed: upper-cased, inner spaces and dashes collapsed to one space. */
export function normaliseRegistration(raw: string): string {
  const reg = (raw ?? '').trim().toUpperCase().replace(/[\s-]+/g, ' ');
  if (!/^[\p{L}\p{M}\p{N} ]{2,20}$/u.test(reg)) throw new Error('A registration number is 2 to 20 letters, digits and spaces');
  return reg;
}

/** Stops keep their given order; ids are unique and names are unique on the route (case-insensitive). */
export function checkStops(stops: RouteStop[]): string | null {
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const s of stops) {
    if (ids.has(s.stopId)) return `stop id ${s.stopId} appears twice`;
    const name = s.name.trim().toLowerCase();
    if (names.has(name)) return `stop "${s.name}" appears twice`;
    if ((s.latitude === undefined) !== (s.longitude === undefined)) return `stop "${s.name}" needs both latitude and longitude, or neither`;
    ids.add(s.stopId);
    names.add(name);
  }
  return null;
}

/** True when the transaction was cancelled by the condition on item `index`. */
/** Any item's condition failed: something read before the write changed meanwhile. */
export function anyConditionFailed(error: unknown): boolean {
  const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return e?.name === 'TransactionCanceledException' && !!e.CancellationReasons?.some((r) => r.Code === 'ConditionalCheckFailed');
}

export function failedAt(error: unknown, index: number): boolean {
  const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return e?.name === 'TransactionCanceledException' && e.CancellationReasons?.[index]?.Code === 'ConditionalCheckFailed';
}
