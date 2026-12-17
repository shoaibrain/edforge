/**
 * #1972 — restore drill for the per-tenant snapshot tool, on a local DynamoDB
 * emulator (Floci, LocalStack or DynamoDB Local), never on AWS.
 *
 *   npx tsx scripts/tenant/restore-drill.ts --endpoint http://localhost:4566 [--rows 200] [--tables a,b,c] [--keep]
 *
 * It creates the tenant tables when missing (key tenantId + entityKey, as the
 * service tables), seeds a synthetic drill tenant and a neighbour tenant,
 * exports the drill tenant with the same code `snapshot.ts export` uses, then
 * damages it: deletes some rows, changes some and adds rows the snapshot never
 * had. It restores with the `import --execute --delete-extra` path and checks
 * that every table holds exactly the snapshot again and that the neighbour
 * was never touched. It prints one JSON report (rows, export and restore
 * times) and exits 1 on any difference. The data is synthetic and the
 * snapshot directory is a private temp directory removed afterwards unless
 * --keep.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DescribeTableCommand, DynamoDBClient, type AttributeValue } from '@aws-sdk/client-dynamodb';
import { currentKeys, deleteKeys, exportTable, extraKeys, importItems, keyOf, readSnapshotDir, writeSnapshotDir } from './snapshot';

type Item = Record<string, AttributeValue>;

export const DEFAULT_TABLES = ['edforge-identity-basic', 'edforge-academics-basic', 'edforge-finance-basic'];
const LOCAL_HOSTS = /^(localhost|127\.0\.0\.1|\[::1\]|::1|host\.docker\.internal|floci|localstack|dynamodb-local|dynamodb)$/;

export interface DrillArgs {
  endpoint: string;
  tables: string[];
  rows: number;
  keep: boolean;
}

export function parseDrillArgs(argv: string[]): DrillArgs {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i < 0) return undefined;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    return value;
  };
  const endpoint = get('--endpoint');
  if (!endpoint) throw new Error('--endpoint is required: the drill runs on a local emulator only');
  assertLocalEndpoint(endpoint);
  const rows = Number(get('--rows') ?? 200);
  if (!Number.isInteger(rows) || rows < 10 || rows > 20000) throw new Error('--rows must be a whole number from 10 to 20000');
  const tables = get('--tables')?.split(',').filter(Boolean) ?? DEFAULT_TABLES;
  return { endpoint, tables, rows, keep: argv.includes('--keep') };
}

/** Refuses any endpoint that is not a local emulator, so the drill can never write to an AWS table. */
export function assertLocalEndpoint(endpoint: string): void {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`--endpoint ${endpoint} is not a URL`);
  }
  if (!LOCAL_HOSTS.test(url.hostname)) throw new Error(`--endpoint host ${url.hostname} is not a local emulator; the drill never runs against AWS`);
}

/** Deterministic synthetic rows: a few entity kinds per table, no personal data. */
export function seedItems(tenantId: string, table: string, rows: number): Item[] {
  const kinds = ['STUDENT', 'SECTION', 'INVOICE', 'PAYMENT', 'SETTINGS'];
  return Array.from({ length: rows }, (_, i) => ({
    tenantId: { S: tenantId },
    entityKey: { S: `${kinds[i % kinds.length]}#${table}#${String(i).padStart(6, '0')}` },
    entityType: { S: kinds[i % kinds.length] },
    version: { N: String(1 + (i % 3)) },
    label: { S: `drill row ${i}` },
    amount: { N: String((i * 37) % 10000) },
    ...(i % 4 === 0 && { tags: { L: [{ S: 'a' }, { S: `t${i % 7}` }] } }),
    ...(i % 5 === 0 && {
      gsi1pk: { S: `TENANT#${tenantId}#SCHOOL#s1` },
      gsi1sk: { S: `ROW#${i}` },
    }),
  }));
}

/** Damage done to the drill tenant after its snapshot: ~10% deleted, ~10% changed, 5 extra rows. */
export function damagePlan(snapshot: Item[], tenantId: string, table: string) {
  const remove = snapshot.filter((_, i) => i % 10 === 3).map((i) => ({ tenantId: i.tenantId, entityKey: i.entityKey }));
  const change = snapshot.filter((_, i) => i % 10 === 7).map((i) => ({ ...i, label: { S: 'changed after the snapshot' }, version: { N: '99' } }));
  const extra = Array.from({ length: 5 }, (_, i) => ({ tenantId: { S: tenantId }, entityKey: { S: `LATE#${table}#${i}` }, label: { S: 'written after the snapshot' } }));
  return { remove, change, extra };
}

const canonical = (item: Item): string => JSON.stringify(Object.keys(item).sort().map((k) => [k, item[k]]));

/** Keys whose content differs between two item sets (missing, extra or changed). */
export function differences(expected: Item[], actual: Item[]): string[] {
  const want = new Map(expected.map((i) => [keyOf(i), canonical(i)]));
  const have = new Map(actual.map((i) => [keyOf(i), canonical(i)]));
  const out: string[] = [];
  for (const [k, v] of want) if (have.get(k) !== v) out.push(have.has(k) ? `changed ${k}` : `missing ${k}`);
  for (const k of have.keys()) if (!want.has(k)) out.push(`extra ${k}`);
  return out;
}

async function ensureTable(db: DynamoDBClient, table: string): Promise<void> {
  try {
    await db.send(new DescribeTableCommand({ TableName: table }));
    return;
  } catch (err) {
    if ((err as { name?: string }).name !== 'ResourceNotFoundException') throw err;
  }
  await db.send(new CreateTableCommand({
    TableName: table,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [{ AttributeName: 'tenantId', AttributeType: 'S' }, { AttributeName: 'entityKey', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'tenantId', KeyType: 'HASH' }, { AttributeName: 'entityKey', KeyType: 'RANGE' }],
  }));
}

export interface DrillReport {
  ok: boolean;
  drillTenant: string;
  rowsPerTable: number;
  tables: Record<string, { snapshot: number; removed: number; changed: number; extra: number; differences: string[] }>;
  neighbourUntouched: boolean;
  exportMs: number;
  restoreMs: number;
}

export async function runDrill(db: DynamoDBClient, args: Omit<DrillArgs, 'endpoint'>, dir: string, now: () => number = Date.now): Promise<DrillReport> {
  const drill = `drill-${randomUUID()}`;
  const neighbour = `drill-neighbour-${randomUUID()}`;
  for (const table of args.tables) {
    await ensureTable(db, table);
    await importItems(db, table, [...seedItems(drill, table, args.rows), ...seedItems(neighbour, table, 20)]);
  }

  const t0 = now();
  const exported: Record<string, Item[]> = {};
  for (const table of args.tables) exported[table] = await exportTable(db, table, drill);
  writeSnapshotDir(dir, drill, exported);
  const exportMs = now() - t0;

  const plans: Record<string, ReturnType<typeof damagePlan>> = {};
  for (const table of args.tables) {
    const plan = damagePlan(exported[table], drill, table);
    plans[table] = plan;
    await deleteKeys(db, table, plan.remove);
    await importItems(db, table, [...plan.change, ...plan.extra]);
  }

  const t1 = now();
  const snapshots = readSnapshotDir(dir, drill, args.tables);
  for (const table of args.tables) {
    const keys = await currentKeys(db, table, drill);
    const gone = new Set(extraKeys(keys.map(keyOf), snapshots[table]));
    await importItems(db, table, snapshots[table]);
    await deleteKeys(db, table, keys.filter((k) => gone.has(keyOf(k))));
  }
  const restoreMs = now() - t1;

  const report: DrillReport = { ok: true, drillTenant: drill, rowsPerTable: args.rows, tables: {}, neighbourUntouched: true, exportMs, restoreMs };
  for (const table of args.tables) {
    const diff = differences(snapshots[table], await exportTable(db, table, drill));
    const neighbourDiff = differences(seedItems(neighbour, table, 20), await exportTable(db, table, neighbour));
    if (neighbourDiff.length) report.neighbourUntouched = false;
    const p = plans[table];
    report.tables[table] = { snapshot: snapshots[table].length, removed: p.remove.length, changed: p.change.length, extra: p.extra.length, differences: diff.slice(0, 20) };
    if (diff.length) report.ok = false;
  }
  if (!report.neighbourUntouched) report.ok = false;

  for (const table of args.tables) {
    await deleteKeys(db, table, [...(await currentKeys(db, table, drill)), ...(await currentKeys(db, table, neighbour))]);
  }
  return report;
}

async function main(): Promise<void> {
  const args = parseDrillArgs(process.argv.slice(2));
  const db = new DynamoDBClient({
    endpoint: args.endpoint,
    region: process.env.AWS_REGION ?? 'us-east-1',
    credentials: { accessKeyId: 'drill', secretAccessKey: 'drill' },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-restore-drill-'));
  try {
    const report = await runDrill(db, args, dir);
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } finally {
    if (args.keep) console.error(`snapshot kept in ${dir}`);
    else fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
