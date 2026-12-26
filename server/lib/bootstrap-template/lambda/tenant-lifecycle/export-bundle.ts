/**
 * #1981 — what goes into a school's data export, as pure functions: which
 * rows are the school's records (and which are platform plumbing or
 * credentials), how a row is cleaned, and the CSV / JSON Lines / manifest /
 * README files. The handler in offboarding.ts does the reads and writes.
 */
import { createHash } from 'crypto';

/** The three service tables, by the folder their records land in. */
export type Domain = 'identity' | 'academics' | 'finance';

/**
 * Row types that are platform plumbing or live credentials, not school
 * records: sessions and sign-in links, calendar-feed tokens, invitations,
 * idempotency keys, locks, counters, outboxes and payment-gateway settings.
 */
const EXCLUDED_ENTITY_TYPES: readonly RegExp[] = [
  /IDEMPOTENCY/,
  /_LOCK$/,
  /^OUTBOX$/,
  /^SESSION$/,
  /^PAYMENT_SESSION$/,
  /^LOGIN_REISSUE$/,
  /^LOGIN_SEEN$/,
  /^CALENDAR_FEED_TOKEN$/,
  /^USER_INVITATION$/,
  /^GATEWAY_CONFIG$/,
  /^COUNTER$/,
  /^FINANCE_ACTIVE_EXPORT$/,
  /^ATTENDANCE_DAY_(SHEET|MARK)$/,
];

/** Attribute names whose values are secrets or secret derivatives; the column stays, the value is replaced. */
const REDACTED_ATTRIBUTE = /(secret|password|apikey|api_key|privatekey|tokenhash|tokenlookup|token$)/i;
/** Index and expiry keys are storage mechanics; tenantId is the same on every row. */
const DROPPED_ATTRIBUTE = /^(tenantId|ttl|gsi\d+(pk|sk)|GSI\d+(PK|SK)|gsi\d+_(pk|sk))$/;

export const REDACTED = '[redacted]';

/** A tenant id safe to put in a key prefix: letters, digits and hyphens only. */
export function assertSafeTenantId(tenantId: unknown): string {
  if (typeof tenantId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{2,63}$/.test(tenantId)) {
    throw new Error('tenantId must be 3–64 letters, digits or hyphens');
  }
  return tenantId;
}

/** The row's type: `entityType`, else the entity key's first segment, else OTHER. File-name safe. */
export function entityTypeOf(item: Record<string, unknown>): string {
  const raw = typeof item.entityType === 'string' && item.entityType
    ? item.entityType
    : typeof item.entityKey === 'string' && item.entityKey
      ? item.entityKey.split('#')[0]
      : 'OTHER';
  return raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'OTHER';
}

export function isExportedEntityType(entityType: string): boolean {
  return !EXCLUDED_ENTITY_TYPES.some((re) => re.test(entityType.toUpperCase()));
}

/** A copy of the row without storage keys and with secret values replaced, recursively. */
export function cleanRecord(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) {
    if (DROPPED_ATTRIBUTE.test(k)) continue;
    out[k] = REDACTED_ATTRIBUTE.test(k) && v !== null && v !== undefined ? REDACTED : cleanValue(v);
  }
  return out;
}

function cleanValue(v: unknown): unknown {
  if (v instanceof Set) return [...v].map(cleanValue);
  if (Array.isArray(v)) return v.map(cleanValue);
  if (v instanceof Uint8Array) return Buffer.from(v).toString('base64');
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, inner] of Object.entries(v as Record<string, unknown>)) {
      out[k] = REDACTED_ATTRIBUTE.test(k) && inner !== null && inner !== undefined ? REDACTED : cleanValue(inner);
    }
    return out;
  }
  return v;
}

/**
 * One CSV cell. Nested values are JSON. A value that a spreadsheet would run
 * as a formula (leading = + - @ tab or carriage return) is prefixed with a
 * quote, so opening the file in Excel never executes it.
 */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Rows as CSV with a header of every attribute seen (entityKey first), UTF-8 with BOM for Excel. */
export function toCsv(rows: Array<Record<string, unknown>>): string {
  const cols = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) cols.add(k);
  const ordered = [...cols].sort((a, b) => (a === 'entityKey' ? -1 : b === 'entityKey' ? 1 : a.localeCompare(b)));
  const lines = [ordered.map(csvCell).join(',')];
  for (const r of rows) lines.push(ordered.map((c) => csvCell(r[c])).join(','));
  const BOM = String.fromCharCode(0xfeff);
  return `${BOM}${lines.join('\r\n')}\r\n`;
}

export function toJsonLines(rows: Array<Record<string, unknown>>): string {
  return rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
}

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export interface ManifestFile {
  path: string;
  rows?: number;
  bytes: number;
  sha256: string;
}

export interface ExportManifest {
  format: 'edforge-tenant-export/1';
  exportId: string;
  tenantId: string;
  tenantName?: string;
  createdAt: string;
  purpose: 'offboarding' | 'copy';
  rowsByDomain: Record<Domain, number>;
  excludedRows: number;
  files: ManifestFile[];
  documents: ManifestFile[];
}

export function readme(m: Pick<ExportManifest, 'tenantName' | 'createdAt' | 'purpose'>): string {
  return [
    `EdForge data export${m.tenantName ? ` for ${m.tenantName}` : ''}`,
    `Created ${m.createdAt}${m.purpose === 'offboarding' ? ' as part of closing this school account' : ''}.`,
    '',
    'What is in this archive',
    '- identity/, academics/, finance/: one pair of files per record type.',
    '  <TYPE>.csv opens in Excel or Google Sheets; nested values are written as JSON.',
    '  <TYPE>.jsonl is the same data, one JSON record per line, with types kept.',
    '- documents/: student documents that passed the malware scan, as uploaded.',
    '- branding/: logos, signatures and letterheads uploaded for printed documents.',
    '- manifest.json: every file with its row count, size and SHA-256 checksum.',
    '',
    'Not included: sign-in sessions, passwords, access tokens, invitation links,',
    'payment-gateway credentials and internal bookkeeping rows. Values of fields',
    'that hold a secret are shown as [redacted].',
    '',
    'Keep this archive somewhere safe: it contains personal data about students,',
    'guardians and staff.',
    '',
  ].join('\r\n');
}
