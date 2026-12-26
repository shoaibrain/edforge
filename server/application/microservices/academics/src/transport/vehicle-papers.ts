/**
 * #2438 — which of a vehicle's papers have lapsed. A kind counts only when a
 * dated paper of it is on file: the newest expiry wins, so a renewal clears the
 * old one, and a school that has uploaded nothing is not stopped.
 */
import { VEHICLE_PAPER_GATE_KINDS } from '@aibrains/shared-types';
import type { RecordDocumentEntity } from '../record-documents/record-documents.service';

export type GateKind = (typeof VEHICLE_PAPER_GATE_KINDS)[number];

export interface PaperOverride {
  tenantId: string;
  entityKey: string;
  entityType: 'TRANSPORT_PAPER_OVERRIDE';
  schoolId: string;
  vehicleId: string;
  kind: GateKind;
  until: string;
  reason: string;
  trip?: { routeId: string; direction: string };
  updatedAt: string;
  updatedBy: string;
}

export const paperOverrideKey = (schoolId: string, vehicleId: string, kind: string, trip?: { routeId: string; direction: string }) =>
  `TRANSPORT_PAPER_OVERRIDE#${schoolId}#${vehicleId}#${kind}${trip ? `#${trip.routeId}#${trip.direction}` : ''}`;
export const paperOverridePrefix = (schoolId: string, vehicleId: string) => `TRANSPORT_PAPER_OVERRIDE#${schoolId}#${vehicleId}#`;

export function lapsedPapers(
  schoolId: string, documents: RecordDocumentEntity[], overrides: PaperOverride[], today: string,
  starting?: { routeId: string; direction: string },
): Array<{ kind: GateKind; expiredOn: string }> {
  return VEHICLE_PAPER_GATE_KINDS.flatMap((kind) => {
    const newest = documents
      .filter((d) => d.schoolId === schoolId && d.documentType === kind && d.isActive !== false
        && (d.status === 'ready' || d.status === 'scanning') && !!d.expiresOn)
      .map((d) => d.expiresOn!)
      .sort()
      .pop();
    if (!newest || newest >= today || overrides.some((o) => o.kind === kind && (o.trip
      ? o.until === today && o.trip.routeId === starting?.routeId && o.trip.direction === starting?.direction
      : o.until >= today))) return [];
    return [{ kind, expiredOn: newest }];
  });
}
