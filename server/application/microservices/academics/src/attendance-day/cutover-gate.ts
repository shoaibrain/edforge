/**
 * ATT-S1.05 (#1661) — the tenant's attendance cutover gate.
 *
 * `acadDayState` set to `on`/`enforce` takes effect for a tenant only once the
 * parity run (`scripts/operations/attendance-day-state-parity.ts
 * --record-gate`) has found no unexplained drift and written this record.
 * Until then the roll call stays on the legacy path and the service logs why,
 * so enforcement cannot start before the gate. Deleting the record (or the
 * flag) returns the tenant to the legacy path.
 */
import { Logger } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

export const CUTOVER_GATE_KEY = 'ATTEND_CUTOVER';

export interface CutoverGateRecord {
  tenantId: string;
  entityKey: typeof CUTOVER_GATE_KEY;
  entityType: 'ATTEND_CUTOVER';
  parityAt: string;
  policy: string;
  studentDays: number;
  legacyBuckets: Record<string, number>;
}

interface GateReader {
  getItem<T>(client: DynamoDBDocumentClient, tenantId: string, entityKey: string, consistentRead?: boolean): Promise<T | null>;
}

/** A passed gate is re-read every 5 minutes, a missing one every 30 s, so recording it takes effect quickly. */
export const GATE_OPEN_TTL_MS = 5 * 60 * 1000;
export const GATE_CLOSED_TTL_MS = 30 * 1000;

export class CutoverGate {
  private readonly logger = new Logger(CutoverGate.name);
  private readonly cache = new Map<string, { open: boolean; at: number }>();
  private readonly warned = new Set<string>();

  constructor(private readonly ddb: GateReader, private readonly now: () => number = Date.now) {}

  async isOpen(client: DynamoDBDocumentClient, tenantId: string): Promise<boolean> {
    const hit = this.cache.get(tenantId);
    if (hit && this.now() - hit.at < (hit.open ? GATE_OPEN_TTL_MS : GATE_CLOSED_TTL_MS)) return hit.open;
    const record = await this.ddb.getItem<CutoverGateRecord>(client, tenantId, CUTOVER_GATE_KEY, true);
    const open = !!record?.parityAt;
    this.cache.set(tenantId, { open, at: this.now() });
    if (!open && !this.warned.has(tenantId)) {
      this.warned.add(tenantId);
      this.logger.error(`acadDayState is on for tenant ${tenantId} but its cutover gate is not recorded; roll call stays on the legacy path until the parity run passes (#1661)`);
    }
    if (open) this.warned.delete(tenantId);
    return open;
  }
}
