/**
 * #1850 (D9) — daily retention sweep of student documents.
 *
 * Two kinds of row go:
 * - an upload that never finished: `pending` for more than a day (the list
 *   hides pending rows, so nobody can see or remove them);
 * - a removed document (`isActive: false`) once the recycle window has passed
 *   since it was removed, unless it is on legal hold.
 *
 * Mode `report` (the default) only logs what would go. Mode `delete` removes
 * the row first, conditional on the version it read, then the object; the
 * bucket is versioned, so the object stays recoverable as a noncurrent version
 * until the bucket's 90-day noncurrent expiry.
 *
 * Tenants are the `tenants/<id>/` prefixes of the documents bucket plus every
 * tenant METADATA row in the identity table, so a tenant whose only rows are
 * uploads that never reached the bucket is swept too. Each tenant's rows are
 * read by a Query on its own partition and re-checked.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { DeleteObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { derivedKey, THUMB_NAME } from '../scanner/process-core';

export const PENDING_HOURS = 24;
export const RECYCLE_DAYS = 30;
/** Bounds one run's deletions; the rest go on the next day's run. */
export const MAX_DELETIONS_PER_RUN = 500;
const DOCUMENT_PREFIX = 'STUDENT_DOCUMENT#';
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RetentionMode = 'report' | 'delete';

export interface DocumentRow {
  tenantId: string;
  entityKey: string;
  entityType?: string;
  documentId?: string;
  status?: string;
  isActive?: boolean;
  legalHold?: boolean;
  storageKey?: string;
  createdAt?: string;
  updatedAt?: string;
  removedAt?: string;
  version?: number;
}

export type Verdict = 'keep' | 'held' | 'pending-expired' | 'removed-expired';

export function parseMode(raw: string | undefined): RetentionMode {
  return raw === 'delete' ? 'delete' : 'report';
}

/** Days a removed document is kept; never under the recycle window. */
export function parseRecycleDays(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= RECYCLE_DAYS && n <= 3650 ? n : RECYCLE_DAYS;
}

const olderThan = (iso: string | undefined, cutoffMs: number): boolean => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) && t < cutoffMs;
};

export function classify(row: DocumentRow, now: Date, recycleDays: number): Verdict {
  const nowMs = now.getTime();
  if (row.isActive === false) {
    if (!olderThan(row.removedAt ?? row.updatedAt, nowMs - recycleDays * 86_400_000)) return 'keep';
    return row.legalHold === true ? 'held' : 'removed-expired';
  }
  if (row.status === 'pending' && olderThan(row.createdAt, nowMs - PENDING_HOURS * 3_600_000)) {
    return row.legalHold === true ? 'held' : 'pending-expired';
  }
  return 'keep';
}

export interface TenantReport {
  tenantId: string;
  scanned: number;
  held: number;
  pendingExpired: string[];
  removedExpired: string[];
  deleted: number;
  changedMeanwhile: number;
}

export interface RunResult {
  mode: RetentionMode;
  recycleDays: number;
  tenants: TenantReport[];
  deleted: number;
  capped: boolean;
  errors: string[];
}

export interface Deps {
  ddb: Pick<DynamoDBDocumentClient, 'send'>;
  s3: Pick<S3Client, 'send'>;
  table: string;
  identityTable: string;
  bucket: string;
  mode: RetentionMode;
  recycleDays: number;
  now: () => Date;
  log: (line: string) => void;
}

async function listTenants(deps: Deps): Promise<string[]> {
  const ids: string[] = [];
  let token: string | undefined;
  do {
    const out = await deps.s3.send(new ListObjectsV2Command({ Bucket: deps.bucket, Prefix: 'tenants/', Delimiter: '/', ContinuationToken: token })) as {
      CommonPrefixes?: Array<{ Prefix?: string }>; NextContinuationToken?: string;
    };
    for (const p of out.CommonPrefixes ?? []) {
      const id = (p.Prefix ?? '').slice('tenants/'.length).replace(/\/$/, '');
      if (TENANT_ID.test(id)) ids.push(id);
    }
    token = out.NextContinuationToken;
  } while (token);
  let start: Record<string, unknown> | undefined;
  do {
    const out = await deps.ddb.send(new ScanCommand({
      TableName: deps.identityTable,
      FilterExpression: 'entityKey = :m',
      ExpressionAttributeValues: { ':m': 'METADATA' },
      ProjectionExpression: 'tenantId',
      ExclusiveStartKey: start,
    })) as { Items?: Array<{ tenantId?: unknown }>; LastEvaluatedKey?: Record<string, unknown> };
    for (const item of out.Items ?? []) if (typeof item.tenantId === 'string' && TENANT_ID.test(item.tenantId)) ids.push(item.tenantId);
    start = out.LastEvaluatedKey;
  } while (start);
  return [...new Set(ids)];
}

async function tenantRows(deps: Deps, tenantId: string): Promise<DocumentRow[]> {
  const rows: DocumentRow[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const out = await deps.ddb.send(new QueryCommand({
      TableName: deps.table,
      KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
      ExpressionAttributeValues: { ':t': tenantId, ':p': DOCUMENT_PREFIX },
      ExclusiveStartKey: start,
    })) as { Items?: DocumentRow[]; LastEvaluatedKey?: Record<string, unknown> };
    for (const item of out.Items ?? []) {
      if (item.tenantId !== tenantId) throw new Error(`isolation check failed: a row of another tenant in ${tenantId}'s query`);
      rows.push(item);
    }
    start = out.LastEvaluatedKey;
  } while (start);
  return rows;
}

const isConditionFailure = (err: unknown): boolean => (err as { name?: string })?.name === 'ConditionalCheckFailedException';

async function purge(deps: Deps, tenantId: string, row: DocumentRow, verdict: 'pending-expired' | 'removed-expired'): Promise<'deleted' | 'changed'> {
  const objectPrefix = `tenants/${tenantId}/documents/`;
  if (row.storageKey && !row.storageKey.startsWith(objectPrefix)) {
    throw new Error(`isolation check failed: document ${row.documentId ?? row.entityKey} points outside ${objectPrefix}`);
  }
  const condition = verdict === 'removed-expired'
    ? '#v = :v AND isActive = :false AND (attribute_not_exists(legalHold) OR legalHold <> :true)'
    : '#v = :v AND #s = :pending AND (attribute_not_exists(legalHold) OR legalHold <> :true)';
  try {
    await deps.ddb.send(new DeleteCommand({
      TableName: deps.table,
      Key: { tenantId, entityKey: row.entityKey },
      ConditionExpression: condition,
      ExpressionAttributeNames: { '#v': 'version', ...(verdict === 'pending-expired' && { '#s': 'status' }) },
      ExpressionAttributeValues: {
        ':v': row.version ?? 1, ':true': true,
        ...(verdict === 'removed-expired' ? { ':false': false } : { ':pending': 'pending' }),
      },
    }));
  } catch (err) {
    if (isConditionFailure(err)) return 'changed';
    throw err;
  }
  if (row.storageKey) {
    await deps.s3.send(new DeleteObjectCommand({ Bucket: deps.bucket, Key: row.storageKey }));
    const thumb = derivedKey(row.storageKey, THUMB_NAME);
    if (thumb) await deps.s3.send(new DeleteObjectCommand({ Bucket: deps.bucket, Key: thumb }));
  }
  return 'deleted';
}

export async function run(deps: Deps): Promise<RunResult> {
  const now = deps.now();
  const result: RunResult = { mode: deps.mode, recycleDays: deps.recycleDays, tenants: [], deleted: 0, capped: false, errors: [] };
  for (const tenantId of await listTenants(deps)) {
    const report: TenantReport = { tenantId, scanned: 0, held: 0, pendingExpired: [], removedExpired: [], deleted: 0, changedMeanwhile: 0 };
    result.tenants.push(report);
    try {
      for (const row of await tenantRows(deps, tenantId)) {
        if (row.entityType && row.entityType !== 'STUDENT_DOCUMENT') continue;
        report.scanned += 1;
        const verdict = classify(row, now, deps.recycleDays);
        if (verdict === 'keep') continue;
        if (verdict === 'held') { report.held += 1; continue; }
        const id = row.documentId ?? row.entityKey;
        (verdict === 'pending-expired' ? report.pendingExpired : report.removedExpired).push(id);
        if (deps.mode !== 'delete') continue;
        if (result.deleted >= MAX_DELETIONS_PER_RUN) { result.capped = true; continue; }
        const outcome = await purge(deps, tenantId, row, verdict);
        if (outcome === 'deleted') { report.deleted += 1; result.deleted += 1; } else report.changedMeanwhile += 1;
      }
    } catch (err) {
      result.errors.push(`${tenantId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (report.pendingExpired.length || report.removedExpired.length || report.held) {
      deps.log(JSON.stringify({ event: 'document-retention', mode: deps.mode, ...report }));
    }
  }
  deps.log(JSON.stringify({
    event: 'document-retention-summary', mode: deps.mode, recycleDays: deps.recycleDays, tenants: result.tenants.length,
    due: result.tenants.reduce((n, t) => n + t.pendingExpired.length + t.removedExpired.length, 0),
    deleted: result.deleted, capped: result.capped, errors: result.errors.length,
  }));
  return result;
}

let cached: Deps | undefined;
function defaultDeps(): Deps {
  if (cached) return cached;
  const table = process.env.ACADEMICS_TABLE_NAME;
  const identityTable = process.env.IDENTITY_TABLE_NAME || 'edforge-identity-basic';
  const bucket = process.env.DOCUMENTS_BUCKET;
  if (!table || !bucket) throw new Error('ACADEMICS_TABLE_NAME and DOCUMENTS_BUCKET are required');
  cached = {
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } }),
    s3: new S3Client({}),
    table, identityTable, bucket,
    mode: parseMode(process.env.DOCUMENT_RETENTION_MODE),
    recycleDays: parseRecycleDays(process.env.DOCUMENT_RECYCLE_DAYS),
    now: () => new Date(),
    log: (line) => console.log(line),
  };
  return cached;
}

/** Errors fail the invocation (the analytics functions alarm counts them) after every tenant was tried. */
export async function handler(): Promise<{ deleted: number; due: number }> {
  const result = await run(defaultDeps());
  if (result.errors.length) throw new Error(`document retention failed for ${result.errors.length} tenant(s): ${result.errors.join('; ')}`);
  return { deleted: result.deleted, due: result.tenants.reduce((n, t) => n + t.pendingExpired.length + t.removedExpired.length, 0) };
}
