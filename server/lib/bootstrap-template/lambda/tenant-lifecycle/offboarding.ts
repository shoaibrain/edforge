/**
 * #1981 — school offboarding and full data export, invoked directly by the
 * operator script (scripts/tenant/offboarding.ts); no API route, no event rule.
 *
 *   start   soft state: the `{tenantId}/OFFBOARDING` record makes every
 *           service read-only for the school (libs/auth plan-gate), waits
 *           out the plan-check cache, then exports.
 *   export  with offboarding in progress: a fresh offboarding archive, and
 *           the retention window restarts from it. Without: a copy for the
 *           school that expires after 7 days (the pdfs bucket's tag rule).
 *   cancel  lifts the read-only state and removes the offboarding archives.
 *   status  the record as it stands.
 *   school-export  the school's own copy, started by its TenantAdmin through
 *           identity (POST /data-exports) and an event rule. Once per 24
 *           hours by a conditional write on `{tenantId}/DATA_EXPORT`, the
 *           only writer of that row; a duplicate or second click is a no-op.
 *
 * Deletion stays with the deprovisioner, which refuses a tenant whose export
 * or retention window is not done (offboarding-rules.deletionRefusal).
 *
 * Isolation: every read is a Query on the tenant's own partition key or a
 * listing under `tenants/<tenantId>/`, the tenant id is checked to hold only
 * letters, digits and hyphens before it goes into any key, and a row or key
 * from another tenant fails the export instead of entering it.
 */
import { createHash, randomUUID } from 'crypto';
import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import {
  S3Client,
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import {
  assertSafeTenantId,
  cleanRecord,
  entityTypeOf,
  isExportedEntityType,
  readme,
  sha256,
  toCsv,
  toJsonLines,
  type Domain,
  type ExportManifest,
} from './export-bundle';
import { ZipWriter } from './export-zip';
import {
  DATA_EXPORT_KEEP_DAYS,
  DATA_EXPORT_REQUEST_PREFIX,
  DATA_EXPORT_SK,
  cooldownCutoff,
  staleBuildingCutoff,
  type DataExportRecord,
  OFFBOARDING_SK,
  addDaysIso,
  auditText,
  canStartOver,
  isActiveOffboarding,
  parseRetentionDays,
  startRefusal,
  type OffboardingExport,
  type OffboardingRecord,
} from './offboarding-rules';
import { chunk } from './sbt-lifecycle';

const env = (name: string, fallback: string) => process.env[name] || fallback;
const IDENTITY_TABLE = env('IDENTITY_TABLE_NAME', 'edforge-identity-basic');
const DOMAIN_TABLES: Record<Domain, string> = {
  identity: IDENTITY_TABLE,
  academics: env('ACADEMICS_TABLE_NAME', 'edforge-academics-basic'),
  finance: env('FINANCE_TABLE_NAME', 'edforge-finance-basic'),
};
const PLATFORM_TABLE = env('PLATFORM_TABLE_NAME', 'edforge-platform-basic');
const EXPORT_BUCKET = process.env.EXPORT_BUCKET ?? '';
const DOCUMENTS_BUCKET = process.env.DOCUMENTS_BUCKET ?? '';
const BRANDING_BUCKET = process.env.BRANDING_BUCKET ?? '';
const PROVISIONING_ALERT_TOPIC_ARN = process.env.PROVISIONING_ALERT_TOPIC_ARN ?? '';
/** Longer than the plan check's 60-second per-tenant cache, so no write lands after the export reads. */
const SETTLE_MS = Number(process.env.SOFT_STATE_SETTLE_MS ?? 70_000);
/** The pdfs bucket expires objects tagged like this after 7 days (analytics-stack expire-pdf-jobs-7d). */
const COPY_EXPIRY_TAGGING = 'lifecycle=pdf-jobs';

const ddb = new DynamoDBClient({});
const s3 = new S3Client({});
const sns = new SNSClient({});

export type OffboardingAction = 'start' | 'export' | 'cancel' | 'status' | 'school-export';

export interface OffboardingInput {
  action: OffboardingAction;
  tenantId: string;
  retentionDays?: number;
  requestedBy?: string;
  reason?: string;
  confirmProduction?: boolean;
  confirmTenantName?: string;
  /** school-export: the request id identity put on the event; a retried event carries the same one. */
  requestId?: string;
}

export type OffboardingResult =
  | { ok: true; action: OffboardingAction; record?: OffboardingRecord; dataExport?: DataExportRecord; export?: OffboardingExport & { purpose: 'offboarding' | 'copy' } }
  | { ok: false; action: OffboardingAction; refused: string };

/** A request the handler declines; returned to the operator, not thrown (not an error). */
class Refusal extends Error {}

function log(level: 'info' | 'warn' | 'error', msg: string, ctx: Record<string, unknown>): void {
  const line = JSON.stringify({ level, msg, ...ctx });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

async function readMetadata(tenantId: string): Promise<{ tenantTag?: string; tenantName?: string } | undefined> {
  const res = await ddb.send(new GetItemCommand({
    TableName: IDENTITY_TABLE,
    Key: { tenantId: { S: tenantId }, entityKey: { S: 'METADATA' } },
    ProjectionExpression: 'tenantTag, #n',
    ExpressionAttributeNames: { '#n': 'name' },
  }));
  if (!res.Item) return undefined;
  return { tenantTag: res.Item.tenantTag?.S || undefined, tenantName: res.Item.name?.S || undefined };
}

export async function readRecord(tenantId: string): Promise<OffboardingRecord | undefined> {
  const res = await ddb.send(new GetItemCommand({ TableName: PLATFORM_TABLE, Key: { pk: { S: tenantId }, sk: { S: OFFBOARDING_SK } }, ConsistentRead: true }));
  return res.Item ? (unmarshall(res.Item) as OffboardingRecord) : undefined;
}

/** Every row of the tenant's partition in one table. A row of another tenant fails the export. */
async function* tenantRows(table: string, tenantId: string): AsyncGenerator<Record<string, unknown>> {
  let lastKey: Record<string, AttributeValue> | undefined;
  do {
    const page = await ddb.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'tenantId = :t',
      ExpressionAttributeValues: { ':t': { S: tenantId } },
      ExclusiveStartKey: lastKey,
    }));
    for (const item of page.Items ?? []) {
      if (item.tenantId?.S !== tenantId) throw new Error(`isolation check failed: ${table} returned a row outside the tenant partition`);
      yield unmarshall(item, { wrapNumbers: false });
    }
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);
}

/** Current objects under `prefix`; a key outside it fails the export. */
async function listObjects(bucket: string, prefix: string): Promise<Array<{ key: string; size: number }>> {
  const out: Array<{ key: string; size: number }> = [];
  let token: string | undefined;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
    for (const o of page.Contents ?? []) {
      if (!o.Key) continue;
      if (!o.Key.startsWith(prefix)) throw new Error(`isolation check failed: ${bucket} listed a key outside ${prefix}`);
      if (o.Key.endsWith('/')) continue;
      out.push({ key: o.Key, size: o.Size ?? 0 });
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return out;
}

async function objectBytes(bucket: string, key: string): Promise<Buffer> {
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!res.Body) throw new Error(`empty body for an object in ${bucket}`);
  return Buffer.from(await (res.Body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray());
}

async function isScanClean(bucket: string, key: string): Promise<boolean> {
  const res = await s3.send(new GetObjectTaggingCommand({ Bucket: bucket, Key: key }));
  return (res.TagSet ?? []).some((t) => t.Key === 'scan' && t.Value === 'clean');
}

/** A multipart upload the zip writer streams into; aborted if anything fails before it completes. */
class MultipartTarget {
  private uploadId?: string;
  private readonly parts: Array<{ ETag: string; PartNumber: number }> = [];
  private readonly hash = createHash('sha256');

  constructor(private readonly bucket: string, private readonly key: string, private readonly tagging?: string) {}

  readonly sink = async (data: Buffer): Promise<void> => {
    if (!this.uploadId) {
      const res = await s3.send(new CreateMultipartUploadCommand({
        Bucket: this.bucket, Key: this.key, ContentType: 'application/zip', Tagging: this.tagging,
      }));
      if (!res.UploadId) throw new Error('S3 returned no upload id');
      this.uploadId = res.UploadId;
    }
    this.hash.update(data);
    const PartNumber = this.parts.length + 1;
    const res = await s3.send(new UploadPartCommand({ Bucket: this.bucket, Key: this.key, UploadId: this.uploadId, PartNumber, Body: data }));
    if (!res.ETag) throw new Error(`S3 returned no ETag for part ${PartNumber}`);
    this.parts.push({ ETag: res.ETag, PartNumber });
  };

  async complete(): Promise<string> {
    if (!this.uploadId) throw new Error('nothing was written');
    await s3.send(new CompleteMultipartUploadCommand({ Bucket: this.bucket, Key: this.key, UploadId: this.uploadId, MultipartUpload: { Parts: this.parts } }));
    return this.hash.digest('hex');
  }

  async abort(): Promise<void> {
    if (!this.uploadId) return;
    await s3.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: this.key, UploadId: this.uploadId })).catch(() => undefined);
  }
}

export function exportPrefix(tenantId: string, purpose: 'offboarding' | 'copy', exportId: string): string {
  return `tenants/${tenantId}/${purpose === 'offboarding' ? 'offboarding-export' : 'data-export'}/${exportId}/`;
}

export function newExportId(now: Date): string {
  return `${now.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z-${randomUUID().slice(0, 8)}`;
}

/** Builds the archive: every exported row of the three tables, clean documents and branding, manifest and README. */
export async function buildExport(
  tenantId: string,
  purpose: 'offboarding' | 'copy',
  tenantName: string | undefined,
  now: Date,
): Promise<OffboardingExport & { purpose: 'offboarding' | 'copy' }> {
  if (!EXPORT_BUCKET) throw new Error('EXPORT_BUCKET is not set');
  const exportId = newExportId(now);
  const prefix = exportPrefix(tenantId, purpose, exportId);
  const archiveKey = `${prefix}edforge-export-${now.toISOString().slice(0, 10)}.zip`;
  const manifestKey = `${prefix}manifest.json`;
  const tagging = purpose === 'copy' ? COPY_EXPIRY_TAGGING : undefined;
  const target = new MultipartTarget(EXPORT_BUCKET, archiveKey, tagging);
  const zip = new ZipWriter(target.sink, { now });
  const manifest: ExportManifest = {
    format: 'edforge-tenant-export/1',
    exportId,
    tenantId,
    tenantName,
    createdAt: now.toISOString(),
    purpose,
    rowsByDomain: { identity: 0, academics: 0, finance: 0 },
    excludedRows: 0,
    files: [],
    documents: [],
  };

  try {
    for (const [domain, table] of Object.entries(DOMAIN_TABLES) as Array<[Domain, string]>) {
      const byType = new Map<string, Array<Record<string, unknown>>>();
      for await (const row of tenantRows(table, tenantId)) {
        const type = entityTypeOf(row);
        if (!isExportedEntityType(type)) {
          manifest.excludedRows += 1;
          continue;
        }
        const list = byType.get(type) ?? [];
        list.push(cleanRecord(row));
        byType.set(type, list);
        manifest.rowsByDomain[domain] += 1;
      }
      for (const type of [...byType.keys()].sort()) {
        const rows = byType.get(type)!;
        for (const [ext, body] of [['csv', toCsv(rows)], ['jsonl', toJsonLines(rows)]] as const) {
          const buf = Buffer.from(body, 'utf8');
          const path = `${domain}/${type}.${ext}`;
          await zip.add(path, buf);
          manifest.files.push({ path, rows: rows.length, bytes: buf.length, sha256: sha256(buf) });
        }
      }
    }

    const sources: Array<{ bucket: string; prefix: string; folder: string; scanGate: boolean }> = [];
    if (DOCUMENTS_BUCKET) sources.push({ bucket: DOCUMENTS_BUCKET, prefix: `tenants/${tenantId}/documents/`, folder: 'documents', scanGate: true });
    if (BRANDING_BUCKET) sources.push({ bucket: BRANDING_BUCKET, prefix: `tenants/${tenantId}/`, folder: 'branding', scanGate: false });
    for (const src of sources) {
      for (const obj of await listObjects(src.bucket, src.prefix)) {
        // The scanner's 96px copies (#1844 D3) are not the school's papers.
        if (src.scanGate && obj.key.includes('/derived/')) continue;
        if (src.scanGate && !(await isScanClean(src.bucket, obj.key))) continue;
        const data = await objectBytes(src.bucket, obj.key);
        const path = `${src.folder}/${obj.key.slice(src.prefix.length)}`;
        await zip.add(path, data, false);
        manifest.documents.push({ path, bytes: data.length, sha256: sha256(data) });
      }
    }

    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
    await zip.add('README.txt', Buffer.from(readme(manifest), 'utf8'));
    await zip.add('manifest.json', manifestBuf);
    await zip.finish();
    const archiveSha = await target.complete();
    await s3.send(new PutObjectCommand({
      Bucket: EXPORT_BUCKET, Key: manifestKey, Body: manifestBuf, ContentType: 'application/json', Tagging: tagging,
    }));
    const rows = manifest.rowsByDomain.identity + manifest.rowsByDomain.academics + manifest.rowsByDomain.finance;
    return {
      exportId, bucket: EXPORT_BUCKET, archiveKey, manifestKey, sha256: archiveSha, bytes: zip.bytesWritten,
      rows, documents: manifest.documents.length, createdAt: manifest.createdAt, purpose,
    };
  } catch (err) {
    await target.abort();
    throw err;
  }
}

/** Removes every offboarding archive of the tenant (cancel). */
async function deleteOffboardingArchives(tenantId: string): Promise<number> {
  const prefix = `tenants/${tenantId}/offboarding-export/`;
  const keys = (await listObjects(EXPORT_BUCKET, prefix)).map((o) => ({ Key: o.key }));
  for (const batch of chunk(keys, 1000)) {
    const res = await s3.send(new DeleteObjectsCommand({ Bucket: EXPORT_BUCKET, Delete: { Objects: batch, Quiet: true } }));
    if (res.Errors?.length) throw new Error(`S3 refused ${res.Errors.length} deletes`);
  }
  return keys.length;
}

async function markExported(record: OffboardingRecord, exp: OffboardingExport, now: Date): Promise<OffboardingRecord> {
  const next: OffboardingRecord = {
    ...record,
    state: 'exported',
    export: exp,
    deleteNotBefore: addDaysIso(exp.createdAt, record.retentionDays),
    version: record.version + 1,
    updatedAt: now.toISOString(),
  };
  await ddb.send(new PutItemCommand({
    TableName: PLATFORM_TABLE,
    Item: marshall(next, { removeUndefinedValues: true }),
    ConditionExpression: '#v = :v AND #s IN (:requested, :exported)',
    ExpressionAttributeNames: { '#v': 'version', '#s': 'state' },
    ExpressionAttributeValues: { ':v': { N: String(record.version) }, ':requested': { S: 'requested' }, ':exported': { S: 'exported' } },
  }));
  return next;
}

async function start(input: OffboardingInput, tenantId: string, now: () => Date, sleep: (ms: number) => Promise<void>): Promise<OffboardingResult> {
  const retentionDays = parseRetentionDays(input.retentionDays);
  const metadata = await readMetadata(tenantId);
  const refusal = startRefusal(metadata, input.confirmProduction, input.confirmTenantName);
  if (refusal) throw new Refusal(refusal);
  const existing = await readRecord(tenantId);
  if (!canStartOver(existing)) throw new Refusal(`offboarding is already ${existing!.state} for this tenant`);

  const at = now().toISOString();
  const record: OffboardingRecord = {
    pk: tenantId,
    sk: OFFBOARDING_SK,
    state: 'requested',
    tenantName: metadata!.tenantName,
    tenantTag: metadata!.tenantTag,
    requestedAt: at,
    requestedBy: auditText(input.requestedBy, 'operator'),
    reason: input.reason ? auditText(input.reason, '') : undefined,
    retentionDays,
    version: (existing?.version ?? 0) + 1,
    updatedAt: at,
  };
  await ddb.send(new PutItemCommand({
    TableName: PLATFORM_TABLE,
    Item: marshall(record, { removeUndefinedValues: true }),
    ConditionExpression: existing ? '#s = :cancelled AND #v = :v' : 'attribute_not_exists(pk)',
    ...(existing
      ? { ExpressionAttributeNames: { '#s': 'state', '#v': 'version' }, ExpressionAttributeValues: { ':cancelled': { S: 'cancelled' }, ':v': { N: String(existing.version) } } }
      : {}),
  }));
  log('info', 'offboarding started; school is read-only', { tenantId, retentionDays });

  await sleep(SETTLE_MS);
  const exp = await buildExport(tenantId, 'offboarding', record.tenantName, now());
  const done = await markExported(record, exp, now());
  log('info', 'offboarding export ready', { tenantId, exportId: exp.exportId, rows: exp.rows, documents: exp.documents, bytes: exp.bytes });
  return { ok: true, action: 'start', record: done, export: exp };
}

async function exportAction(tenantId: string, now: () => Date): Promise<OffboardingResult> {
  const record = await readRecord(tenantId);
  if (record && isActiveOffboarding(record.state)) {
    const exp = await buildExport(tenantId, 'offboarding', record.tenantName, now());
    const done = await markExported(record, exp, now());
    return { ok: true, action: 'export', record: done, export: exp };
  }
  const metadata = await readMetadata(tenantId);
  if (!metadata) throw new Refusal('no identity METADATA row for this tenant; nothing to export');
  const exp = await buildExport(tenantId, 'copy', metadata.tenantName, now());
  return { ok: true, action: 'export', record, export: exp };
}

async function cancel(tenantId: string, now: () => Date): Promise<OffboardingResult> {
  const record = await readRecord(tenantId);
  if (!record || !isActiveOffboarding(record.state)) throw new Refusal(`no offboarding in progress (state: ${record?.state ?? 'none'})`);
  const at = now().toISOString();
  const next: OffboardingRecord = { ...record, state: 'cancelled', cancelledAt: at, export: undefined, deleteNotBefore: undefined, version: record.version + 1, updatedAt: at };
  await ddb.send(new PutItemCommand({
    TableName: PLATFORM_TABLE,
    Item: marshall(next, { removeUndefinedValues: true }),
    ConditionExpression: '#v = :v',
    ExpressionAttributeNames: { '#v': 'version' },
    ExpressionAttributeValues: { ':v': { N: String(record.version) } },
  }));
  const removed = await deleteOffboardingArchives(tenantId);
  log('info', 'offboarding cancelled; school is writable again', { tenantId, archiveObjectsRemoved: removed });
  return { ok: true, action: 'cancel', record: next };
}

function isConditionFailure(err: unknown): boolean {
  return (err as { name?: string })?.name === 'ConditionalCheckFailedException';
}

/**
 * The school's own export. It runs only for a request identity recorded in
 * the tenant's own identity partition. The start is one conditional write: no
 * row, a row started more than 24 hours ago, a failed one, a `building` one
 * the function timeout killed, or this same request (an event retry).
 * Losing it means another export holds the window, so nothing runs.
 */
async function schoolExport(input: OffboardingInput, tenantId: string, now: () => Date): Promise<OffboardingResult> {
  const requestId = typeof input.requestId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(input.requestId) ? input.requestId : '';
  if (!requestId) throw new Refusal('school-export needs a requestId');
  const marker = await ddb.send(new GetItemCommand({
    TableName: IDENTITY_TABLE,
    Key: { tenantId: { S: tenantId }, entityKey: { S: `${DATA_EXPORT_REQUEST_PREFIX}${requestId}` } },
    ConsistentRead: true,
  }));
  if (!marker.Item?.requestedBy?.S) throw new Refusal('no matching data export request for this tenant');
  const startedAt = now().toISOString();
  const building: DataExportRecord = {
    pk: tenantId, sk: DATA_EXPORT_SK, state: 'building', requestId,
    requestedBy: auditText(marker.Item.requestedBy?.S, 'TenantAdmin'), startedAt, updatedAt: startedAt,
  };
  try {
    await ddb.send(new PutItemCommand({
      TableName: PLATFORM_TABLE,
      Item: marshall(building),
      ConditionExpression: 'attribute_not_exists(pk) OR startedAt < :cutoff OR requestId = :rid OR #s = :failed OR (#s = :building AND startedAt < :stale)',
      ExpressionAttributeNames: { '#s': 'state' },
      ExpressionAttributeValues: {
        ':cutoff': { S: cooldownCutoff(now()) }, ':rid': { S: requestId }, ':failed': { S: 'failed' },
        ':building': { S: 'building' }, ':stale': { S: staleBuildingCutoff(now()) },
      },
    }));
  } catch (err) {
    if (isConditionFailure(err)) throw new Refusal('a data export was already started in the last 24 hours');
    throw err;
  }
  const owned = { ConditionExpression: 'requestId = :rid', ExpressionAttributeValues: { ':rid': { S: requestId } } };
  const metadata = await readMetadata(tenantId);
  try {
    const exp = await buildExport(tenantId, 'copy', metadata?.tenantName, now());
    const readyAt = now().toISOString();
    const ready: DataExportRecord = {
      ...building, state: 'ready', readyAt, expiresAt: addDaysIso(exp.createdAt, DATA_EXPORT_KEEP_DAYS),
      archiveKey: exp.archiveKey, sha256: exp.sha256, bytes: exp.bytes, rows: exp.rows, documents: exp.documents, updatedAt: readyAt,
    };
    await ddb.send(new PutItemCommand({ TableName: PLATFORM_TABLE, Item: marshall(ready), ...owned }));
    log('info', 'school data export ready', { tenantId, requestId, rows: exp.rows, documents: exp.documents, bytes: exp.bytes });
    return { ok: true, action: 'school-export', dataExport: ready, export: exp };
  } catch (err) {
    const failedAt = now().toISOString();
    await ddb.send(new PutItemCommand({ TableName: PLATFORM_TABLE, Item: marshall({ ...building, state: 'failed', updatedAt: failedAt }), ...owned }))
      .catch((e) => log('error', `could not mark the data export failed: ${(e as Error).message}`, { tenantId, requestId }));
    throw err;
  }
}

export async function run(
  input: OffboardingInput,
  deps: { now?: () => Date; sleep?: (ms: number) => Promise<void> } = {},
): Promise<OffboardingResult> {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const action = input?.action;
  try {
    const tenantId = assertSafeTenantId(input?.tenantId);
    switch (action) {
      case 'start': return await start(input, tenantId, now, sleep);
      case 'export': return await exportAction(tenantId, now);
      case 'cancel': return await cancel(tenantId, now);
      case 'status': return { ok: true, action, record: await readRecord(tenantId) };
      case 'school-export': return await schoolExport(input, tenantId, now);
      default: throw new Refusal(`unknown action '${String(action)}'; use start, export, cancel or status`);
    }
  } catch (err) {
    if (err instanceof Refusal || (err instanceof Error && /^(tenantId must|retentionDays must)/.test(err.message))) {
      log('warn', `offboarding ${String(action)} refused: ${err.message}`, { tenantId: input?.tenantId });
      return { ok: false, action, refused: err.message };
    }
    if (isConditionFailure(err)) {
      return { ok: false, action, refused: 'the offboarding record changed while this ran; read the status and retry' };
    }
    const message = err instanceof Error ? err.message : String(err);
    log('error', `offboarding ${String(action)} failed: ${message}`, { tenantId: input?.tenantId });
    if (PROVISIONING_ALERT_TOPIC_ARN) {
      await sns.send(new PublishCommand({
        TopicArn: PROVISIONING_ALERT_TOPIC_ARN,
        Subject: `[EdForge] Tenant offboarding ${String(action)} failed`.slice(0, 100),
        Message: JSON.stringify({ tenantId: input?.tenantId, action, reason: message }, null, 2),
      })).catch((e) => log('error', `could not publish the operator alert: ${(e as Error).message}`, {}));
    }
    throw err;
  }
}

export const handler = (event: OffboardingInput): Promise<OffboardingResult> => run(event);
