/// <reference types="node" />
/**
 * Single-student data export and erase plan. Read-only: it never writes to
 * any table. Runbook: docs/operations/student-data-request.md.
 *
 * For one student of one tenant it collects every row that belongs to the
 * student (a `studentId` attribute or the id inside `entityKey`) from the
 * tables given, plus the guardian Contact rows linked to the student, and
 * writes them as JSON to --out. Alongside it prints an erase plan: what an
 * erase would do with each kind of row.
 *
 *   KEEP_FINANCE    finance rows; kept 7 years under finance decision D-12
 *   KEEP_SHARED     a guardian Contact also linked to another student
 *   REDACT          the student row and any other row of the student
 *
 * The plan is advice for the owner; this script has no erase mode.
 *
 * Usage:
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/student-data-export.ts --region <region> --tenant <tenantId> \
 *     --student <studentId> --out <file.json> \
 *     --table academics=<academics table> [--table finance=<finance table>]
 *
 * The JSON holds personal data: write it under
 * ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}, never in the repository,
 * and delete it once handed over. It never overwrites an existing file.
 * Exit 0 found, 3 student not found, 1 error.
 */

import { existsSync, writeFileSync } from 'fs';
import { dirname, isAbsolute, resolve, sep } from 'path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';

export type Item = Record<string, unknown> & { entityKey?: string; entityType?: string };
export type Action = 'KEEP_FINANCE' | 'KEEP_SHARED' | 'REDACT';

export interface PlanLine {
  table: string;
  entityType: string;
  action: Action;
  count: number;
}

export interface Collected {
  rows: Item[];
  sharedContactIds: Set<string>;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export function belongsTo(item: Item, studentId: string): boolean {
  if (str(item.studentId) === studentId) return true;
  const key = item.entityKey ?? '';
  return key.split('#').includes(studentId);
}

export function collect(items: Item[], studentId: string): Collected {
  const rows = items.filter(i => belongsTo(i, studentId));
  const contactIds = new Set(
    rows.filter(r => r.entityType === 'STUDENT_CONTACT').map(r => str(r.contactId)).filter((c): c is string => !!c),
  );
  const sharedContactIds = new Set<string>();
  for (const i of items) {
    if (i.entityType !== 'STUDENT_CONTACT' || belongsTo(i, studentId)) continue;
    const c = str(i.contactId);
    if (c && contactIds.has(c) && i.isActive !== false) sharedContactIds.add(c);
  }
  const contacts = items.filter(
    i => (i.entityType === 'CONTACT' || i.entityType === 'CONTACT_LOOKUP') && contactIds.has(str(i.contactId) ?? ''),
  );
  return { rows: [...rows, ...contacts], sharedContactIds };
}

export function actionFor(table: string, item: Item, shared: Set<string>): Action {
  if (table === 'finance') return 'KEEP_FINANCE';
  const contactId = str(item.contactId);
  if ((item.entityType === 'CONTACT' || item.entityType === 'CONTACT_LOOKUP') && contactId && shared.has(contactId)) {
    return 'KEEP_SHARED';
  }
  return 'REDACT';
}

export function plan(byTable: Map<string, Collected>): PlanLine[] {
  const lines = new Map<string, PlanLine>();
  for (const [table, c] of byTable) {
    for (const row of c.rows) {
      const entityType = row.entityType ?? 'UNKNOWN';
      const action = actionFor(table, row, c.sharedContactIds);
      const k = `${table}|${entityType}|${action}`;
      const line = lines.get(k) ?? { table, entityType, action, count: 0 };
      line.count += 1;
      lines.set(k, line);
    }
  }
  return [...lines.values()].sort((a, b) => `${a.table}${a.entityType}`.localeCompare(`${b.table}${b.entityType}`));
}

export function repoRoot(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(resolve(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

export interface Args {
  region: string;
  tenant: string;
  student: string;
  out: string;
  tables: Map<string, string>;
}

export function parseArgs(argv: string[], cwd = process.cwd()): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const region = get('--region');
  const tenant = get('--tenant');
  const student = get('--student');
  const out = get('--out');
  if (!region) throw new Error('Missing required arg: --region');
  if (!tenant) throw new Error('Missing required arg: --tenant');
  if (!student) throw new Error('Missing required arg: --student');
  if (!out) throw new Error('Missing required arg: --out');
  if (argv.includes('--erase') || argv.includes('--delete')) throw new Error('This script never writes; erase is an owner step');
  const tables = new Map<string, string>();
  argv.forEach((a, i) => {
    if (a !== '--table') return;
    const m = /^(academics|finance|identity)=(.+)$/.exec(argv[i + 1] ?? '');
    if (!m) throw new Error('--table must be academics=<name>, finance=<name> or identity=<name>');
    tables.set(m[1], m[2]);
  });
  if (tables.size === 0) throw new Error('Give at least one --table');
  const outPath = isAbsolute(out) ? out : resolve(cwd, out);
  const root = repoRoot(dirname(outPath));
  if (root && (outPath === root || outPath.startsWith(`${root}${sep}`))) {
    throw new Error('--out must be outside the repository (use /tmp/edforge-deploys)');
  }
  return { region, tenant, student, out: outPath, tables };
}

async function loadPartition(doc: DynamoDBDocumentClient, table: string, tenant: string): Promise<Item[]> {
  const items: Item[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: 'tenantId = :tenant',
        ExpressionAttributeValues: { ':tenant': tenant },
        ExclusiveStartKey: startKey,
      }),
    );
    items.push(...((page.Items ?? []) as Item[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return items;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const byTable = new Map<string, Collected>();
  for (const [name, table] of args.tables) {
    byTable.set(name, collect(await loadPartition(doc, table, args.tenant), args.student));
  }
  const found = [...byTable.values()].some(c => c.rows.some(r => r.entityType === 'STUDENT'));
  const lines = plan(byTable);
  const out = {
    studentId: args.student,
    exportedAt: new Date().toISOString(),
    tables: Object.fromEntries([...byTable].map(([n, c]) => [n, c.rows])),
    erasePlan: lines,
  };
  writeFileSync(args.out, JSON.stringify(out, null, 2), { mode: 0o600, flag: 'wx' });
  console.log('table,entityType,action,count');
  for (const l of lines) console.log([l.table, l.entityType, l.action, l.count].join(','));
  process.stderr.write(`[student-export] wrote ${args.out} rows=${lines.reduce((n, l) => n + l.count, 0)}\n`);
  process.exit(found ? 0 : 3);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[student-export] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
