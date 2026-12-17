/**
 * #1981 — the school offboarding record and its rules, as pure functions.
 *
 * Order, never skipped: soft state (the school goes read-only, nothing is
 * deleted and it can be cancelled) → export (an archive of everything the
 * school holds) → retention window (the export stays downloadable and the
 * data stays in place) → deletion (the existing deprovisioner) → a deletion
 * receipt kept on this record.
 *
 * The record is `{tenantId}/OFFBOARDING` in the platform table, in the
 * tenant's own partition so the services' plan check (libs/auth plan-gate)
 * can read it with the tenant-scoped grant they already hold.
 */

export const OFFBOARDING_SK = 'OFFBOARDING';

/** `requested`: read-only, export pending or failed. `exported`: read-only, archive ready, retention running. */
export type OffboardingState = 'requested' | 'exported' | 'cancelled' | 'deleted';

/** States in which the school is read-only and deletion is pending. */
export const ACTIVE_OFFBOARDING_STATES: readonly OffboardingState[] = ['requested', 'exported'];

export const DEFAULT_RETENTION_DAYS = 30;
export const MIN_RETENTION_DAYS = 1;
export const MAX_RETENTION_DAYS = 365;

export interface OffboardingExport {
  exportId: string;
  bucket: string;
  archiveKey: string;
  manifestKey: string;
  sha256: string;
  bytes: number;
  rows: number;
  documents: number;
  createdAt: string;
}

export interface DeletionReceipt {
  deletedAt: string;
  usersDeleted: number;
  itemsDeleted: Record<string, number>;
}

export interface OffboardingRecord {
  pk: string;
  sk: typeof OFFBOARDING_SK;
  state: OffboardingState;
  tenantName?: string;
  tenantTag?: string;
  requestedAt: string;
  requestedBy: string;
  reason?: string;
  retentionDays: number;
  /** Set when an export finishes: the export time plus the retention window. Deletion is refused before it. */
  deleteNotBefore?: string;
  export?: OffboardingExport;
  cancelledAt?: string;
  deletion?: DeletionReceipt;
  version: number;
  updatedAt: string;
}

export function isActiveOffboarding(state: unknown): boolean {
  return typeof state === 'string' && (ACTIVE_OFFBOARDING_STATES as readonly string[]).includes(state);
}

export function parseRetentionDays(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_RETENTION_DAYS;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < MIN_RETENTION_DAYS || n > MAX_RETENTION_DAYS) {
    throw new Error(`retentionDays must be a whole number from ${MIN_RETENTION_DAYS} to ${MAX_RETENTION_DAYS}`);
  }
  return n;
}

export function addDaysIso(iso: string, days: number): string {
  return new Date(new Date(iso).getTime() + days * 86_400_000).toISOString();
}

/** Plain text for the audit fields; never more than 200 characters. */
export function auditText(raw: unknown, fallback: string): string {
  const s = typeof raw === 'string' ? [...raw].map((c) => (c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f ? ' ' : c)).join('').trim() : '';
  return (s || fallback).slice(0, 200);
}

/**
 * Starting offboarding on a production tenant (or one with no tag, treated as
 * production, the deprovisioner's D7.4 rule) needs the operator to confirm
 * production and to type the school's exact name, so a tenant id pasted from
 * the wrong row cannot start it. Returns the refusal, or null.
 */
export function startRefusal(
  metadata: { tenantTag?: string; tenantName?: string } | undefined,
  confirmProduction: unknown,
  confirmTenantName: unknown,
): string | null {
  if (!metadata) return 'no identity METADATA row for this tenant; nothing to offboard';
  const internal = !!metadata.tenantTag && metadata.tenantTag !== 'production';
  if (internal) return null;
  if (confirmProduction !== true) return 'tenant is production (or untagged); pass confirmProduction';
  if (!metadata.tenantName) return 'tenant has no name on its METADATA row; cannot confirm it';
  if (typeof confirmTenantName !== 'string' || confirmTenantName.trim() !== metadata.tenantName.trim()) {
    return 'confirmTenantName does not match the school name on the tenant';
  }
  return null;
}

/** Which earlier record a new start may replace. */
export function canStartOver(existing: Pick<OffboardingRecord, 'state'> | undefined): boolean {
  return !existing || existing.state === 'cancelled';
}

/**
 * The deprovisioner's offboarding gate. A tenant with an offboarding record
 * must have finished its export and its retention window; a production
 * tenant (or one with no tag) must have such a record. Internal tenants with
 * no record delete as before (AdminWeb's delete). Returns the refusal, or null.
 */
export function deletionRefusal(
  record: Pick<OffboardingRecord, 'state' | 'deleteNotBefore' | 'export'> | undefined,
  tenantTag: string | undefined,
  now: Date,
): string | null {
  const production = !tenantTag || tenantTag === 'production';
  if (!record || record.state === 'cancelled') {
    return production
      ? 'production tenant has no offboarding in progress; start it and export first (scripts/tenant/offboarding.ts start)'
      : null;
  }
  if (record.state === 'deleted') return null;
  if (record.state !== 'exported' || !record.export || !record.deleteNotBefore) {
    return 'offboarding export has not finished; run the export before deleting';
  }
  if (now.getTime() < new Date(record.deleteNotBefore).getTime()) {
    return `retention window runs until ${record.deleteNotBefore}; deletion is refused before then`;
  }
  return null;
}

/** The plain-text deletion receipt the operator sends the school. Counts only; no personal data. */
export function receiptText(record: Pick<OffboardingRecord, 'tenantName' | 'requestedAt' | 'export' | 'deletion'>, tenantId: string): string {
  const d = record.deletion;
  const lines = [
    `EdForge deletion receipt`,
    `School: ${record.tenantName ?? '(unnamed)'}`,
    `Account reference: ${tenantId}`,
    `Offboarding requested: ${record.requestedAt}`,
  ];
  if (record.export) {
    lines.push(`Data export: ${record.export.createdAt}, ${record.export.rows} records and ${record.export.documents} documents, SHA-256 ${record.export.sha256}`);
  }
  if (d) {
    const items = Object.values(d.itemsDeleted).reduce((a, b) => a + b, 0);
    lines.push(`Deleted: ${d.deletedAt}`, `Sign-in accounts removed: ${d.usersDeleted}`, `Stored records and files removed: ${items}`);
  } else {
    lines.push('Deletion: not yet done');
  }
  return lines.join('\n');
}

/**
 * #1981 sibling — the school's own "download all my data" copy. One row,
 * `{tenantId}/DATA_EXPORT` in the platform table, written only by the export
 * function; identity reads it with the tenant-scoped platform read grant.
 */
export const DATA_EXPORT_SK = 'DATA_EXPORT';
/** One school-started export per this many hours; enforced by a conditional write, not a read. */
export const DATA_EXPORT_COOLDOWN_HOURS = 24;
/**
 * A `building` row older than this is a run the function timeout (15 min)
 * killed: a new request may take it over instead of waiting out the 24 hours.
 */
export const DATA_EXPORT_STALE_MINUTES = 20;
/** Identity's marker for one request, in the identity table's tenant partition; the export starts only when it exists. */
export const DATA_EXPORT_REQUEST_PREFIX = 'DATA_EXPORT_REQUEST#';
/** The pdfs bucket's tag rule removes a copy after 7 days; the link is refused after this. */
export const DATA_EXPORT_KEEP_DAYS = 7;

export type DataExportState = 'building' | 'ready' | 'failed';

export interface DataExportRecord {
  pk: string;
  sk: typeof DATA_EXPORT_SK;
  state: DataExportState;
  requestId: string;
  requestedBy: string;
  startedAt: string;
  readyAt?: string;
  expiresAt?: string;
  archiveKey?: string;
  sha256?: string;
  bytes?: number;
  rows?: number;
  documents?: number;
  updatedAt: string;
}

export function cooldownCutoff(now: Date): string {
  return new Date(now.getTime() - DATA_EXPORT_COOLDOWN_HOURS * 3_600_000).toISOString();
}

export function staleBuildingCutoff(now: Date): string {
  return new Date(now.getTime() - DATA_EXPORT_STALE_MINUTES * 60_000).toISOString();
}

/** When the next school-started export may begin, given the last start. */
export function nextExportAllowedAt(startedAt: string): string {
  return new Date(new Date(startedAt).getTime() + DATA_EXPORT_COOLDOWN_HOURS * 3_600_000).toISOString();
}
