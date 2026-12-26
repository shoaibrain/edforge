/**
 * #1972 — per-tenant snapshot and restore. Point-in-time recovery restores a
 * whole table; this exports or imports one tenant's partition.
 *
 *   npx tsx scripts/tenant/snapshot.ts export --tenant <id> --tables a,b,c --out <dir> --confirm-quiet [--bucket <name> --bucket-owner <account> --prefix <key>]
 *   npx tsx scripts/tenant/snapshot.ts import --tenant <id> --tables a,b,c --in <dir> [--execute [--delete-extra]]
 *
 * The base tables are keyed by the bare tenant id, so one Query per table reads
 * exactly one tenant. Export writes one `<table>.jsonl` file per table (DynamoDB
 * JSON, one item per line) plus `manifest.json` with counts, and uploads the
 * directory to S3 when --bucket is given. Import is a dry run unless --execute;
 * it refuses any line whose `tenantId` is not --tenant, so a snapshot of one
 * tenant can never write into another. Import overwrites items with the same
 * key and never deletes anything.
 *
 * Not a point-in-time snapshot. Each table is read one page at a time, one
 * table after another, so concurrent writes can leave tables that disagree
 * (an invoice without its payment). Export therefore needs --confirm-quiet:
 * the operator states that writes for this tenant are stopped. For a
 * guaranteed point in time, export from point-in-time recovery to S3 and
 * filter by tenant instead.
 *
 * Import checks manifest.json first (same tenant, same line counts) and its
 * dry run lists, per table, the keys that exist now but are not in the
 * snapshot. Those rows are left alone unless --delete-extra is also given with
 * --execute, because a restore that keeps rows created after the snapshot
 * gives a mixed state. The tables have no DynamoDB streams, so an import
 * triggers nothing downstream and is safe to run again.
 *
 * The output holds personal data: it goes to the --out directory you name
 * (never the repository; created 0700, files 0600) and to a private bucket
 * you name with --bucket-owner, so a mistyped bucket cannot send it to
 * another account.
 */
import * as fs from 'fs';
import * as path from 'path';
import { BatchWriteItemCommand, DynamoDBClient, QueryCommand, type AttributeValue } from '@aws-sdk/client-dynamodb';

type Item = Record<string, AttributeValue>;

export interface Args {
  mode: 'export' | 'import';
  tenantId: string;
  tables: string[];
  dir: string;
  bucket?: string;
  bucketOwner?: string;
  prefix: string;
  execute: boolean;
  deleteExtra: boolean;
  confirmQuiet: boolean;
}

export function parseArgs(argv: string[]): Args {
  const [mode, ...rest] = argv;
  if (mode !== 'export' && mode !== 'import') throw new Error('usage: snapshot.ts export|import --tenant <id> --tables a,b --out|--in <dir>');
  const get = (flag: string): string | undefined => {
    const i = rest.indexOf(flag);
    if (i < 0) return undefined;
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    return value;
  };
  const tenantId = get('--tenant');
  const tables = get('--tables')?.split(',').filter(Boolean) ?? [];
  const dir = get(mode === 'export' ? '--out' : '--in');
  if (!tenantId || tables.length === 0 || !dir) throw new Error('--tenant, --tables and ' + (mode === 'export' ? '--out' : '--in') + ' are required');
  const bucket = get('--bucket');
  const bucketOwner = get('--bucket-owner');
  if (bucket && !bucketOwner) throw new Error('--bucket needs --bucket-owner (the account id that owns it)');
  const execute = rest.includes('--execute');
  const deleteExtra = rest.includes('--delete-extra');
  if (deleteExtra && (mode !== 'import' || !execute)) throw new Error('--delete-extra only applies to import with --execute');
  const confirmQuiet = rest.includes('--confirm-quiet');
  if (mode === 'export' && !confirmQuiet) throw new Error('export reads tables one after another and is not a point in time: stop writes for the tenant and pass --confirm-quiet');
  return { mode, tenantId, tables, dir, bucket, bucketOwner, prefix: get('--prefix') ?? `tenant-snapshots/${tenantId}`, execute, deleteExtra, confirmQuiet };
}

/** Lines of one table file that belong to the tenant; throws on the first line that does not. */
export function parseSnapshotLines(text: string, tenantId: string): Item[] {
  const items: Item[] = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    const item = JSON.parse(line) as Item;
    if (item.tenantId?.S !== tenantId) throw new Error(`line ${i + 1} is not tenant ${tenantId}; refusing to import`);
    items.push(item);
  });
  return items;
}

export interface Manifest {
  tenantId: string;
  counts: Record<string, number>;
}

/** Throws unless the manifest names this tenant and every table file has the counted number of lines. */
export function checkManifest(manifest: Manifest, tenantId: string, lineCounts: Record<string, number>): void {
  if (manifest.tenantId !== tenantId) throw new Error(`manifest is for tenant ${manifest.tenantId}, not ${tenantId}`);
  for (const [table, count] of Object.entries(lineCounts)) {
    if (manifest.counts[table] !== count) throw new Error(`${table}: manifest counts ${manifest.counts[table]} items but the file has ${count}`);
  }
}

export const keyOf = (item: Item): string => `${item.tenantId?.S}|${item.entityKey?.S}`;

/** Keys present in the table now that the snapshot does not hold. */
export function extraKeys(current: string[], snapshot: Item[]): string[] {
  const kept = new Set(snapshot.map(keyOf));
  return current.filter((k) => !kept.has(k));
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Attendance day sheets are copies of the rows: left out, so a restore removes them. */
const DERIVED_PREFIX = 'ATTDAYSHEET#';

export async function exportTable(db: DynamoDBClient, table: string, tenantId: string): Promise<Item[]> {
  const items: Item[] = [];
  let startKey: Item | undefined;
  do {
    const page = await db.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'tenantId = :t',
      ExpressionAttributeValues: { ':t': { S: tenantId } },
      ExclusiveStartKey: startKey,
      ConsistentRead: true,
    }));
    items.push(...((page.Items ?? []) as Item[]).filter((i) => !i.entityKey?.S?.startsWith(DERIVED_PREFIX)));
    startKey = page.LastEvaluatedKey as Item | undefined;
  } while (startKey);
  return items;
}

export async function currentKeys(db: DynamoDBClient, table: string, tenantId: string): Promise<Item[]> {
  const keys: Item[] = [];
  let startKey: Item | undefined;
  do {
    const page = await db.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'tenantId = :t',
      ExpressionAttributeValues: { ':t': { S: tenantId } },
      ProjectionExpression: 'tenantId, entityKey',
      ExclusiveStartKey: startKey,
      ConsistentRead: true,
    }));
    keys.push(...((page.Items ?? []) as Item[]));
    startKey = page.LastEvaluatedKey as Item | undefined;
  } while (startKey);
  return keys;
}

export async function deleteKeys(db: DynamoDBClient, table: string, keys: Item[]): Promise<void> {
  for (const batch of chunk(keys, 25)) {
    let pending: Record<string, { DeleteRequest: { Key: Item } }[]> = { [table]: batch.map((Key) => ({ DeleteRequest: { Key } })) };
    for (let attempt = 0; attempt < 6 && Object.keys(pending).length > 0; attempt++) {
      const res = await db.send(new BatchWriteItemCommand({ RequestItems: pending }));
      pending = (res.UnprocessedItems ?? {}) as typeof pending;
      if (Object.keys(pending).length > 0) await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
    }
    if (Object.keys(pending).length > 0) throw new Error(`${table}: keys still undeleted after retries; stop and check the table`);
  }
}

export async function importItems(db: DynamoDBClient, table: string, items: Item[]): Promise<void> {
  for (const batch of chunk(items, 25)) {
    let pending: Record<string, { PutRequest: { Item: Item } }[]> = { [table]: batch.map((Item) => ({ PutRequest: { Item } })) };
    for (let attempt = 0; attempt < 6 && Object.keys(pending).length > 0; attempt++) {
      const res = await db.send(new BatchWriteItemCommand({ RequestItems: pending }));
      pending = (res.UnprocessedItems ?? {}) as typeof pending;
      if (Object.keys(pending).length > 0) await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
    }
    if (Object.keys(pending).length > 0) throw new Error(`${table}: items still unprocessed after retries; stop and check the table`);
  }
}

/** Writes one `<table>.jsonl` per table and `manifest.json` (private modes); returns the counts. */
export function writeSnapshotDir(dir: string, tenantId: string, tables: Record<string, Item[]>): Record<string, number> {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const counts: Record<string, number> = {};
  for (const [table, items] of Object.entries(tables)) {
    fs.writeFileSync(path.join(dir, `${table}.jsonl`), items.map((i) => JSON.stringify(i)).join('\n') + (items.length ? '\n' : ''), { mode: 0o600 });
    counts[table] = items.length;
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ tenantId, takenAt: new Date().toISOString(), counts }, null, 2), { mode: 0o600 });
  return counts;
}

/** Reads a snapshot directory, refusing another tenant's lines or a manifest that does not match the files. */
export function readSnapshotDir(dir: string, tenantId: string, tables: string[]): Record<string, Item[]> {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
  const snapshots: Record<string, Item[]> = {};
  for (const table of tables) {
    snapshots[table] = parseSnapshotLines(fs.readFileSync(path.join(dir, `${table}.jsonl`), 'utf8'), tenantId);
  }
  checkManifest(manifest, tenantId, Object.fromEntries(Object.entries(snapshots).map(([t, items]) => [t, items.length])));
  return snapshots;
}

/** Stored attendance days are copies of the rows: a restore writes none and removes all, to be built again. */
const isDaySheet = (item: Item): boolean => !!item.entityKey?.S?.startsWith('ATTDAYSHEET#');

export function restorePlan(snapshot: Item[], current: Item[], extra: string[]): { write: Item[]; remove: Item[] } {
  const gone = new Set(extra);
  return {
    write: snapshot.filter((i) => !isDaySheet(i)),
    remove: current.filter((k) => isDaySheet(k) || gone.has(keyOf(k))),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const db = new DynamoDBClient({});

  if (args.mode === 'export') {
    const exported: Record<string, Item[]> = {};
    for (const table of args.tables) exported[table] = await exportTable(db, table, args.tenantId);
    const counts = writeSnapshotDir(args.dir, args.tenantId, exported);
    console.error(`exported ${JSON.stringify(counts)} to ${args.dir}`);
    if (args.bucket) {
      const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
      const s3 = new S3Client({});
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      for (const file of fs.readdirSync(args.dir)) {
        await s3.send(new PutObjectCommand({ Bucket: args.bucket, Key: `${args.prefix}/${stamp}/${file}`, Body: fs.readFileSync(path.join(args.dir, file)), ServerSideEncryption: 'AES256', ExpectedBucketOwner: args.bucketOwner }));
      }
      console.error(`uploaded to s3://${args.bucket}/${args.prefix}/${stamp}/`);
    }
    return;
  }

  const snapshots = readSnapshotDir(args.dir, args.tenantId, args.tables);

  for (const table of args.tables) {
    const items = snapshots[table];
    const keys = await currentKeys(db, table, args.tenantId);
    const extra = extraKeys(keys.map(keyOf), items);
    console.error(`${table}: ${items.length} items in the snapshot, ${extra.length} rows in the table that the snapshot does not hold`);
    if (extra.length > 0) console.error(extra.slice(0, 20).map((k) => `  extra ${k.split('|')[1]}`).join('\n') + (extra.length > 20 ? `\n  ... and ${extra.length - 20} more` : ''));
    if (!args.execute) continue;
    const { write, remove } = restorePlan(items, keys, args.deleteExtra ? extra : []);
    await importItems(db, table, write);
    console.error(`wrote ${write.length} items to ${table}`);
    if (remove.length > 0) {
      await deleteKeys(db, table, remove);
      console.error(`deleted ${remove.length} rows from ${table}`);
    }
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
