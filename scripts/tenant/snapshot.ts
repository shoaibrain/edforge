/**
 * #1972 — per-tenant snapshot and restore. Point-in-time recovery restores a
 * whole table; this exports or imports one tenant's partition.
 *
 *   npx tsx scripts/tenant/snapshot.ts export --tenant <id> --tables a,b,c --out <dir> [--bucket <name> --prefix <key>]
 *   npx tsx scripts/tenant/snapshot.ts import --tenant <id> --tables a,b,c --in <dir> [--execute]
 *
 * The base tables are keyed by the bare tenant id, so one Query per table reads
 * exactly one tenant. Export writes one `<table>.jsonl` file per table (DynamoDB
 * JSON, one item per line) plus `manifest.json` with counts, and uploads the
 * directory to S3 when --bucket is given. Import is a dry run unless --execute;
 * it refuses any line whose `tenantId` is not --tenant, so a snapshot of one
 * tenant can never write into another. Import overwrites items with the same
 * key and never deletes anything.
 *
 * The output holds personal data: it goes to the --out directory you name
 * (never the repository) and to a private bucket.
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
  prefix: string;
  execute: boolean;
}

export function parseArgs(argv: string[]): Args {
  const [mode, ...rest] = argv;
  if (mode !== 'export' && mode !== 'import') throw new Error('usage: snapshot.ts export|import --tenant <id> --tables a,b --out|--in <dir>');
  const get = (flag: string): string | undefined => {
    const i = rest.indexOf(flag);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const tenantId = get('--tenant');
  const tables = get('--tables')?.split(',').filter(Boolean) ?? [];
  const dir = get(mode === 'export' ? '--out' : '--in');
  if (!tenantId || tables.length === 0 || !dir) throw new Error('--tenant, --tables and ' + (mode === 'export' ? '--out' : '--in') + ' are required');
  return { mode, tenantId, tables, dir, bucket: get('--bucket'), prefix: get('--prefix') ?? `tenant-snapshots/${tenantId}`, execute: rest.includes('--execute') };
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

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function exportTable(db: DynamoDBClient, table: string, tenantId: string): Promise<Item[]> {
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
    items.push(...((page.Items ?? []) as Item[]));
    startKey = page.LastEvaluatedKey as Item | undefined;
  } while (startKey);
  return items;
}

async function importItems(db: DynamoDBClient, table: string, items: Item[]): Promise<void> {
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

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const db = new DynamoDBClient({});
  fs.mkdirSync(args.dir, { recursive: true });

  if (args.mode === 'export') {
    const counts: Record<string, number> = {};
    for (const table of args.tables) {
      const items = await exportTable(db, table, args.tenantId);
      fs.writeFileSync(path.join(args.dir, `${table}.jsonl`), items.map((i) => JSON.stringify(i)).join('\n') + (items.length ? '\n' : ''));
      counts[table] = items.length;
    }
    fs.writeFileSync(path.join(args.dir, 'manifest.json'), JSON.stringify({ tenantId: args.tenantId, takenAt: new Date().toISOString(), counts }, null, 2));
    console.error(`exported ${JSON.stringify(counts)} to ${args.dir}`);
    if (args.bucket) {
      const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
      const s3 = new S3Client({});
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      for (const file of fs.readdirSync(args.dir)) {
        await s3.send(new PutObjectCommand({ Bucket: args.bucket, Key: `${args.prefix}/${stamp}/${file}`, Body: fs.readFileSync(path.join(args.dir, file)), ServerSideEncryption: 'AES256' }));
      }
      console.error(`uploaded to s3://${args.bucket}/${args.prefix}/${stamp}/`);
    }
    return;
  }

  for (const table of args.tables) {
    const file = path.join(args.dir, `${table}.jsonl`);
    const items = parseSnapshotLines(fs.readFileSync(file, 'utf8'), args.tenantId);
    if (!args.execute) {
      console.error(`dry run: would write ${items.length} items to ${table}`);
      continue;
    }
    await importItems(db, table, items);
    console.error(`wrote ${items.length} items to ${table}`);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
