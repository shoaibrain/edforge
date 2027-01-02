/// <reference types="node" />
/**
 * Read-only count of what each side of a likely import duplicate holds, for one
 * school account: every row in the three service tables that names the staff
 * record, wherever in the row it names it. Nothing is written.
 *
 * The screen shows counts only, against the pair numbers of the preview. The
 * keys of the rows and the names go to a new file readable by its owner alone.
 *
 * Usage (one school per run):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/person-duplicate-holdings.ts --tenant <id> --region <region> --label <test|pilot> --out <dir> \
 *     [--identity-table <identity>] [--table <academics>]
 *
 * Exit 0 done, 1 error.
 */

import * as fs from 'fs';
import * as path from 'path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { parseArgs, readOnly } from './person-access-inspect';
import { loadIdentityRows, previewPeople, type Preview } from './person-record-preview';

export const FINANCE_TABLE = 'edforge-finance-basic';

export interface Row {
  entityKey: string;
  entityType?: string;
  [attribute: string]: unknown;
}

export interface Holding {
  table: string;
  entityType: string;
  /** Where in the row the id appears; list positions are dropped. */
  field: string;
  keys: string[];
}

/** Every attribute path of `value` whose text or map key contains `id`. */
function fieldsNaming(value: unknown, id: string, at = ''): string[] {
  if (typeof value === 'string') return value.includes(id) ? [at] : [];
  if (value instanceof Set) return [...value].some((v) => String(v).includes(id)) ? [at] : [];
  if (Array.isArray(value)) return value.flatMap((v) => fieldsNaming(v, id, `${at}[]`));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => {
    const here = at ? `${at}.${k.includes(id) ? '<id>' : k}` : k;
    return [...(k.includes(id) ? [here] : []), ...fieldsNaming(v, id, here)];
  });
}

export function holdings(tables: Array<{ table: string; rows: Row[] }>, staffId: string): Holding[] {
  const found = new Map<string, Holding>();
  for (const { table, rows } of tables) {
    for (const row of rows) {
      const fields = [...new Set(fieldsNaming(row, staffId))];
      if (!fields.length) continue;
      const entityType = row.entityType ?? '(no type)';
      // One line per row: index keys repeat what a real field already says.
      const field = fields.find((f) => f !== 'entityKey' && !/^gsi\d/.test(f)) ?? fields[0];
      const key = `${table} ${entityType} ${field}`;
      const holding = found.get(key) ?? { table, entityType, field, keys: [] };
      holding.keys.push(row.entityKey);
      found.set(key, holding);
    }
  }
  return [...found.values()].sort((a, b) => `${a.table} ${a.entityType} ${a.field}`.localeCompare(`${b.table} ${b.entityType} ${b.field}`));
}

export interface PairSide {
  pair: number;
  side: 'placeholder record' | 'real record';
  staffId: string;
  name: string;
}

/** The two staff records of each pair the preview marks as a likely import duplicate. */
export function importPairs(preview: Preview): PairSide[] {
  const people = new Map(preview.people.map((p) => [p.ref, p]));
  return preview.possiblySame.flatMap((m, i) => {
    if (!m.likelyImportDuplicate) return [];
    return [m.a, m.b].flatMap((ref) => {
      const p = people.get(ref)!;
      if (!p.staffId) return [];
      const side = p.placeholderOnly ? ('placeholder record' as const) : ('real record' as const);
      return [{ pair: i + 1, side, staffId: p.staffId, name: `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim() }];
    });
  });
}

/** Counts only: no id, key or name. */
export function screenReport(label: string, sides: Array<PairSide & { holds: Holding[] }>): string {
  return [
    `== ${label} school: what likely import duplicates hold (nothing written) ==`,
    ...(sides.length ? [] : ['  no likely import duplicates']),
    ...sides.flatMap((s) => [
      `  pair ${s.pair}, ${s.side}:`,
      ...s.holds.map((h) => `    ${h.table} ${h.entityType} (${h.field}): ${h.keys.length}`),
    ]),
  ].join('\n');
}

export async function partition(doc: DynamoDBDocumentClient, table: string, tenantId: string): Promise<Row[]> {
  const rows: Row[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'tenantId = :tenant',
      ExpressionAttributeValues: { ':tenant': tenantId },
      ExclusiveStartKey: startKey,
    }));
    rows.push(...((page.Items ?? []) as Row[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return rows;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = readOnly(DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region })));
  const pairs = importPairs(previewPeople(await loadIdentityRows(doc, args)));
  const tables = await Promise.all(
    ([['identity', args.identityTable], ['academics', args.table], ['finance', FINANCE_TABLE]] as const)
      .map(async ([table, name]) => ({ table, rows: pairs.length ? await partition(doc, name, args.tenant) : [] })),
  );
  const sides = pairs.map((p) => ({ ...p, holds: holdings(tables, p.staffId) }));
  fs.writeFileSync(path.join(args.out, `${args.label}-holdings-private.json`), `${JSON.stringify(sides, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  process.stdout.write(`${screenReport(args.label, sides)}\n`);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    // Error text can quote a record; the name says enough to act on.
    const err = e as { name?: string; message?: string };
    process.stderr.write(`[person-duplicate-holdings] stopped: ${err?.name === 'Error' ? err.message : err?.name}\n`);
    process.exit(1);
  });
}
