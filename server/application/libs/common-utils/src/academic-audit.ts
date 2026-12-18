import { createHash, randomUUID } from 'crypto';

/**
 * ACAD-1.B13 (#1266, ADR-07) — the academic audit row, written in the same
 * DynamoDB transaction as the change it records. The field names follow the
 * school audit log (`changedBy`, `changedByName`, `changes`, `reason`) with
 * the people audit's `before` / `after` snapshots, limited to changed fields.
 */
export interface AcademicAuditActor {
  tenantId: string;
  userId: string;
  name?: string;
}

export interface AcademicAuditEvent {
  schoolId: string;
  action: string;
  target: { type: string; id: string };
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  reason?: string;
  /** The logical mutation; a retry with the same id cannot record it twice. */
  mutationId?: string;
  /** Epoch seconds: DynamoDB TTL removes the row then. Absent: kept, as every other audit row. */
  ttl?: number;
}

export interface AcademicAuditChange {
  field: string;
  oldValue: unknown;
  newValue: unknown;
}

export interface AcademicAuditRow {
  tenantId: string;
  entityKey: string;
  entityType: 'ACADEMIC_AUDIT';
  auditId: string;
  schoolId: string;
  action: string;
  target: { type: string; id: string };
  changedBy: string;
  changedByName?: string;
  changedAt: string;
  changes: AcademicAuditChange[];
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  reason?: string;
  ttl?: number;
}

export function academicAuditKey(schoolId: string, auditId: string): string {
  return `AUDIT#ACAD#${schoolId}#${auditId}`;
}

function auditIdFor(tenantId: string, mutationId: string | undefined): string {
  if (!mutationId) return randomUUID();
  return createHash('sha256').update(`${tenantId}\u0000${mutationId}`).digest('hex').slice(0, 32);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function auditChanges(before: Record<string, unknown> = {}, after: Record<string, unknown> = {}): AcademicAuditChange[] {
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return fields
    .filter(field => !same(before[field], after[field]))
    .map(field => ({ field, oldValue: before[field] ?? null, newValue: after[field] ?? null }));
}

function pick(snapshot: Record<string, unknown> | undefined, fields: string[]) {
  if (!snapshot) return undefined;
  return Object.fromEntries(fields.filter(f => f in snapshot).map(f => [f, snapshot[f]]));
}

export function academicAuditRow(actor: AcademicAuditActor, event: AcademicAuditEvent, now = new Date()): AcademicAuditRow {
  const changes = auditChanges(event.before, event.after);
  const changed = changes.map(c => c.field);
  const auditId = auditIdFor(actor.tenantId, event.mutationId);
  const before = event.before && event.after ? pick(event.before, changed) : event.before;
  const after = event.before && event.after ? pick(event.after, changed) : event.after;
  return {
    tenantId: actor.tenantId,
    entityKey: academicAuditKey(event.schoolId, auditId),
    entityType: 'ACADEMIC_AUDIT',
    auditId,
    schoolId: event.schoolId,
    action: event.action,
    target: event.target,
    changedBy: actor.userId,
    ...(actor.name && { changedByName: actor.name }),
    changedAt: now.toISOString(),
    changes,
    ...(before && { before }),
    ...(after && { after }),
    ...(event.reason && { reason: event.reason }),
    ...(event.ttl && { ttl: event.ttl }),
  };
}

/** The audit row as a TransactWrite item; it never overwrites an earlier row. */
export function auditPut(tableName: string, row: object) {
  return { Put: { TableName: tableName, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } };
}

/** True when a cancelled transaction failed only because its audit row already exists. */
export function auditAlreadyRecorded(error: unknown, auditIndex: number): boolean {
  const cancelled = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return cancelled?.name === 'TransactionCanceledException'
    && cancelled.CancellationReasons?.[auditIndex]?.Code === 'ConditionalCheckFailed';
}
