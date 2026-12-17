/**
 * #1979 — reset an internal demo tenant to its seed.
 *
 *   npx tsx scripts/tenant/demo-reset.ts --tenant <id> --confirm-name "<tenant name>" --seed <dir> [--tables a,b,c] [--execute]
 *
 * The seed is a snapshot of the demo tenant itself, taken once it holds the
 * generated school (scripts/tenant/demo-roster.ts writes its students; the
 * operator imports them through the app, then runs
 * `snapshot.ts export --tenant <id> --tables ... --out <dir> --confirm-quiet`).
 * A reset writes every seed row back and deletes every row the seed does not
 * hold, so the tenant's three service tables end as the seed.
 *
 * Refusals (exit 2, nothing written):
 *   - the identity METADATA row is missing, or carries no tenantTag;
 *   - the tenantTag is not `internal-*` (`production` never resets, and a
 *     legacy untagged tenant counts as production);
 *   - --confirm-name is not the tenant's name exactly, as stored in METADATA;
 *   - the seed is not this tenant's, its manifest does not match its files,
 *     or it holds no METADATA row with the same name and tag.
 * The guard is read again from the table immediately before the first write.
 *
 * Dry run unless --execute: it prints, per table, how many seed rows would be
 * written and how many rows would be deleted. METADATA and SETTINGS# rows are
 * never deleted, so a seed that lacks one cannot leave the tenant without it.
 *
 * Not reset: Cognito users (people added after the seed keep their login but
 * lose their profile rows), S3 objects (uploaded documents and logos) and the
 * analytics tables. The seed's dates do not move, so "today" views drift as
 * the seed ages; take a new seed when that matters.
 *
 * Needs dynamodb:GetItem, Query and BatchWriteItem on the three tables: an
 * operator profile, not the deployer user. Seed files hold the demo school's
 * generated data only; keep them out of the repository all the same.
 */
import * as fs from 'fs';
import * as path from 'path';
import { DynamoDBClient, GetItemCommand, type AttributeValue } from '@aws-sdk/client-dynamodb';
import { checkManifest, currentKeys, deleteKeys, extraKeys, importItems, keyOf, parseSnapshotLines, type Manifest } from './snapshot';

type Item = Record<string, AttributeValue>;

export const DEFAULT_TABLES = ['edforge-identity-basic', 'edforge-academics-basic', 'edforge-finance-basic'];
const RESETTABLE_TAG = /^internal-[a-z0-9-]+$/;
const NEVER_DELETED = /^(METADATA|SETTINGS#)/;

export class Refusal extends Error {}

export interface Args {
  tenantId: string;
  confirmName: string;
  seedDir: string;
  tables: string[];
  execute: boolean;
}

export function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i < 0) return undefined;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    return value;
  };
  const tenantId = get('--tenant');
  const confirmName = get('--confirm-name');
  const seedDir = get('--seed');
  if (!tenantId || !confirmName || !seedDir) {
    throw new Error('usage: demo-reset.ts --tenant <id> --confirm-name "<tenant name>" --seed <dir> [--tables a,b,c] [--execute]');
  }
  const tables = get('--tables')?.split(',').map((t) => t.trim()).filter(Boolean) ?? DEFAULT_TABLES;
  if (!tables.some((t) => t.includes('identity'))) throw new Error('--tables must include the identity table (it holds METADATA)');
  return { tenantId, confirmName, seedDir, tables, execute: argv.includes('--execute') };
}

export interface TenantMetadata {
  name?: string;
  tenantTag?: string;
}

export function metadataOf(item: Item | undefined): TenantMetadata | undefined {
  if (!item) return undefined;
  return { name: item.name?.S, tenantTag: item.tenantTag?.S };
}

/** Throws a Refusal unless the tenant is an internal tenant whose name the operator typed. */
export function assertResettable(live: TenantMetadata | undefined, confirmName: string): void {
  if (!live) throw new Refusal('Refusing: the tenant has no identity METADATA row');
  if (!live.tenantTag) throw new Refusal('Refusing: the tenant has no tenantTag, so it cannot be shown not to be production');
  if (!RESETTABLE_TAG.test(live.tenantTag)) throw new Refusal(`Refusing: tenantTag is '${live.tenantTag}'; only internal-* tenants reset`);
  if (!live.name || confirmName !== live.name) throw new Refusal('Refusing: --confirm-name must be the tenant name exactly, as stored in METADATA');
}

/** Throws a Refusal unless the seed's own METADATA row is this tenant as it is now. */
export function assertSeedMatches(seedIdentity: Item[], live: TenantMetadata): void {
  const seed = metadataOf(seedIdentity.find((i) => i.entityKey?.S === 'METADATA'));
  if (!seed) throw new Refusal('Refusing: the seed holds no METADATA row');
  if (seed.name !== live.name || seed.tenantTag !== live.tenantTag) {
    throw new Refusal('Refusing: the seed METADATA name or tenantTag differs from the tenant now');
  }
}

export interface TablePlan {
  table: string;
  write: Item[];
  remove: Item[];
}

/** Rows to write (the whole seed) and rows to delete (present now, absent from the seed, and not protected). */
export function planTable(table: string, seed: Item[], current: Item[]): TablePlan {
  const extra = new Set(extraKeys(current.map(keyOf), seed));
  const remove = current.filter((k) => extra.has(keyOf(k)) && !NEVER_DELETED.test(k.entityKey?.S ?? ''));
  return { table, write: seed, remove };
}

export function identityTable(tables: string[]): string {
  return tables.find((t) => t.includes('identity'))!;
}

export function loadSeed(dir: string, tenantId: string, tables: string[]): Record<string, Item[]> {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
  const seed: Record<string, Item[]> = {};
  for (const table of tables) {
    seed[table] = parseSnapshotLines(fs.readFileSync(path.join(dir, `${table}.jsonl`), 'utf8'), tenantId);
  }
  checkManifest(manifest, tenantId, Object.fromEntries(Object.entries(seed).map(([t, items]) => [t, items.length])));
  return seed;
}

export interface Deps {
  readMetadata: (table: string, tenantId: string) => Promise<Item | undefined>;
  currentKeys: (table: string, tenantId: string) => Promise<Item[]>;
  importItems: (table: string, items: Item[]) => Promise<void>;
  deleteKeys: (table: string, keys: Item[]) => Promise<void>;
  log: (line: string) => void;
}

export async function reset(args: Args, seed: Record<string, Item[]>, deps: Deps): Promise<TablePlan[]> {
  const idTable = identityTable(args.tables);
  const live = metadataOf(await deps.readMetadata(idTable, args.tenantId));
  assertResettable(live, args.confirmName);
  assertSeedMatches(seed[idTable], live!);

  const plans: TablePlan[] = [];
  for (const table of args.tables) {
    const plan = planTable(table, seed[table], await deps.currentKeys(table, args.tenantId));
    plans.push(plan);
    deps.log(`${table}: write ${plan.write.length} seed rows, delete ${plan.remove.length} rows the seed does not hold`);
  }
  if (!args.execute) {
    deps.log('dry run: nothing written. Add --execute to reset.');
    return plans;
  }

  const again = metadataOf(await deps.readMetadata(idTable, args.tenantId));
  assertResettable(again, args.confirmName);
  for (const plan of plans) {
    await deps.importItems(plan.table, plan.write);
    if (plan.remove.length) await deps.deleteKeys(plan.table, plan.remove);
    deps.log(`${plan.table}: wrote ${plan.write.length}, deleted ${plan.remove.length}`);
  }
  return plans;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const seed = loadSeed(args.seedDir, args.tenantId, args.tables);
  const db = new DynamoDBClient({});
  await reset(args, seed, {
    readMetadata: async (table, tenantId) =>
      (await db.send(new GetItemCommand({
        TableName: table,
        Key: { tenantId: { S: tenantId }, entityKey: { S: 'METADATA' } },
        ProjectionExpression: '#n, tenantTag',
        ExpressionAttributeNames: { '#n': 'name' },
        ConsistentRead: true,
      }))).Item as Item | undefined,
    currentKeys: (table, tenantId) => currentKeys(db, table, tenantId),
    importItems: (table, items) => importItems(db, table, items),
    deleteKeys: (table, keys) => deleteKeys(db, table, keys),
    log: (line) => console.error(line),
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(err instanceof Refusal ? 2 : 1);
  });
}
