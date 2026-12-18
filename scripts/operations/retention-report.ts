/// <reference types="node" />
/**
 * Retention report: what one tenant still keeps past the targets in
 * docs/operations/data-retention.md. Report only; it deletes nothing.
 *
 *   DELETED_ROW       a removed row (isActive false) removed more than
 *                     --deleted-days ago (default 90), counted per entity type
 *   EXITED_CONTACTS   a withdrawn, graduated or transferred student who left
 *                     more than --exit-years ago (default 3) and still has
 *                     guardian contacts on the student row or linked contacts
 *
 * Rows on legal hold are never listed. Finance rows are kept 7 years
 * (finance decision D-12), so run it on the finance table only to see the
 * counts, not as a removal list.
 *
 * Usage (read-only: Queries one tenant's partition, never Scans, never writes):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/retention-report.ts \
 *     --table <table> --region <region> --tenant <tenantId> \
 *     [--deleted-days 90] [--exit-years 3] [--as-of YYYY-MM-DD]
 *
 * Output: CSV of ids and counts on stdout (no names, phones or emails),
 * totals on stderr; exit 0 nothing found, 2 rows listed, 1 error. Keep the
 * output in ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}, never in the
 * repository. Running it against a pilot tenant needs the owner's approval.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';

export interface Row {
  entityKey?: string;
  entityType?: string;
  isActive?: boolean;
  deletedAt?: string;
  removedAt?: string;
  updatedAt?: string;
  legalHold?: boolean;
  status?: string;
  withdrawalDate?: string;
  studentId?: string;
  guardians?: unknown[];
}

export interface DeletedCount {
  entityType: string;
  count: number;
  oldest: string;
}

export interface ExitedStudent {
  studentId: string;
  status: string;
  exitDate: string;
  guardianCount: number;
  linkedContacts: number;
}

export interface Report {
  deleted: DeletedCount[];
  exited: ExitedStudent[];
}

const EXITED = new Set(['withdrawn', 'graduated', 'transferred']);

const day = (iso: string | undefined): string => (iso ?? '').slice(0, 10);

export function cutoff(asOf: string, days: number): string {
  const d = new Date(`${asOf}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

export function cutoffYears(asOf: string, years: number): string {
  const d = new Date(`${asOf}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d.toISOString().slice(0, 10);
}

export function classify(rows: Row[], opts: { asOf: string; deletedDays: number; exitYears: number }): Report {
  const deletedBefore = cutoff(opts.asOf, opts.deletedDays);
  const exitedBefore = cutoffYears(opts.asOf, opts.exitYears);

  const byType = new Map<string, DeletedCount>();
  const linked = new Map<string, number>();
  const students: Row[] = [];

  for (const row of rows) {
    if (row.entityType === 'STUDENT_CONTACT' && row.studentId && row.isActive !== false) {
      linked.set(row.studentId, (linked.get(row.studentId) ?? 0) + 1);
    }
    if (row.entityType === 'STUDENT') students.push(row);
    if (row.isActive !== false || row.legalHold === true) continue;
    const removed = day(row.deletedAt ?? row.removedAt ?? row.updatedAt);
    if (!removed || removed >= deletedBefore) continue;
    const type = row.entityType ?? 'UNKNOWN';
    const entry = byType.get(type) ?? { entityType: type, count: 0, oldest: removed };
    entry.count += 1;
    if (removed < entry.oldest) entry.oldest = removed;
    byType.set(type, entry);
  }

  const exited: ExitedStudent[] = [];
  for (const s of students) {
    if (!s.studentId || !s.status || !EXITED.has(s.status) || s.legalHold === true) continue;
    const exitDate = day(s.withdrawalDate ?? s.updatedAt);
    if (!exitDate || exitDate >= exitedBefore) continue;
    const guardianCount = Array.isArray(s.guardians) ? s.guardians.length : 0;
    const linkedContacts = linked.get(s.studentId) ?? 0;
    if (guardianCount === 0 && linkedContacts === 0) continue;
    exited.push({ studentId: s.studentId, status: s.status, exitDate, guardianCount, linkedContacts });
  }

  return {
    deleted: [...byType.values()].sort((a, b) => a.entityType.localeCompare(b.entityType)),
    exited: exited.sort((a, b) => a.exitDate.localeCompare(b.exitDate)),
  };
}

export const CSV_HEADER = ['finding', 'entityType', 'studentId', 'status', 'date', 'count', 'guardians', 'linkedContacts'];

export function toCsv(report: Report): string[] {
  const lines = [CSV_HEADER.join(',')];
  for (const d of report.deleted) {
    lines.push(['DELETED_ROW', d.entityType, '', '', d.oldest, String(d.count), '', ''].join(','));
  }
  for (const e of report.exited) {
    lines.push(['EXITED_CONTACTS', 'STUDENT', e.studentId, e.status, e.exitDate, '1', String(e.guardianCount), String(e.linkedContacts)].join(','));
  }
  return lines;
}

export interface Args {
  table: string;
  region: string;
  tenant: string;
  deletedDays: number;
  exitYears: number;
  asOf: string;
}

export function parseArgs(argv: string[], today = new Date().toISOString().slice(0, 10)): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const table = get('--table');
  const region = get('--region');
  const tenant = get('--tenant');
  if (!table) throw new Error('Missing required arg: --table');
  if (!region) throw new Error('Missing required arg: --region');
  if (!tenant) throw new Error('Missing required arg: --tenant');
  if (argv.includes('--all-tenants')) throw new Error('--all-tenants is not supported: run it per tenant');
  if (argv.includes('--delete')) throw new Error('This report never deletes');
  const whole = (flag: string, fallback: number, min: number): number => {
    const raw = get(flag);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) throw new Error(`${flag} must be a whole number of at least ${min}`);
    return n;
  };
  const asOf = get('--as-of') ?? today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new Error('--as-of must be YYYY-MM-DD');
  return { table, region, tenant, deletedDays: whole('--deleted-days', 90, 30), exitYears: whole('--exit-years', 3, 1), asOf };
}

const PROJECTION = [
  'entityKey', 'entityType', 'isActive', 'deletedAt', 'removedAt', 'updatedAt', 'legalHold',
  '#status', 'withdrawalDate', 'studentId', 'guardians',
].join(', ');

async function loadRows(doc: DynamoDBDocumentClient, args: Args): Promise<Row[]> {
  const rows: Row[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new QueryCommand({
        TableName: args.table,
        KeyConditionExpression: 'tenantId = :tenant',
        ProjectionExpression: PROJECTION,
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':tenant': args.tenant },
        ExclusiveStartKey: startKey,
      }),
    );
    rows.push(...((page.Items ?? []) as Row[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return rows;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  process.stderr.write(`[retention-report] table=${args.table} region=${args.region} asOf=${args.asOf}\n`);
  const rows = await loadRows(doc, args);
  const report = classify(rows, args);
  for (const line of toCsv(report)) console.log(line);
  const deleted = report.deleted.reduce((n, d) => n + d.count, 0);
  process.stderr.write(
    `[retention-report] rows=${rows.length} DELETED_ROW=${deleted} (${report.deleted.length} types) `
      + `EXITED_CONTACTS=${report.exited.length}\n`,
  );
  process.exit(deleted === 0 && report.exited.length === 0 ? 0 : 2);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[retention-report] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
