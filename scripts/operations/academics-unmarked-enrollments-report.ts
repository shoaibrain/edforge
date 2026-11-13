/// <reference types="node" />
/**
 * Unmarked enrollment report: which of one tenant's enrollment rows finance
 * will bill in full because they carry no entry source (Sprint 2 verification
 * N1).
 *
 * Finance pro-rates a mid-year joiner only from an enrollment row academics
 * marked as an admission or a transfer. Rows written before the marker existed
 * have none, and bulk-import rows carried the import day as their entry date,
 * so both bill in full and the preview says the join date is unverified. This
 * lists the unmarked rows that would otherwise have pro-rated, so the owner
 * can decide, per row, whether a real mid-year joiner needs a manual discount.
 *
 *   LIKELY_IMPORT   a 'new' row whose entry date is the day it was written,
 *                   the shape every bulk import produced
 *   UNMARKED_JOINER any other unmarked 'new' or 'transfer' row whose entry
 *                   date is after its academic year began
 *
 * Usage (read-only — makes NO writes, and Queries one tenant's partition; it never Scans):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/academics-unmarked-enrollments-report.ts \
 *     --table <academics table> --region <region> --tenant <tenantId> [--year-start <yearId>=YYYY-MM-DD ...]
 *
 * `--year-start` gives a year's first day so UNMARKED_JOINER can tell a
 * mid-year entry from a start-of-year one; without it every unmarked row is
 * listed. Output: CSV with an empty `disposition` column on stdout, counts on
 * stderr; exit 0 none, 2 rows listed, 1 error. The CSV names students: keep
 * it in ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}, never in the
 * repository. Running it against a pilot tenant needs the owner's approval.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';

export type Finding = 'LIKELY_IMPORT' | 'UNMARKED_JOINER';

export interface EnrollmentRow {
  enrollmentId?: string;
  studentId?: string;
  schoolId?: string;
  academicYearId?: string;
  enrollmentType?: string;
  entrySource?: string;
  entryDate?: string;
  enrollmentDate?: string;
  createdAt?: string;
}

export interface Candidate {
  finding: Finding;
  enrollmentId: string;
  schoolId?: string;
  studentId?: string;
  academicYearId?: string;
  entryDate: string;
  detail: string;
}

const JOINER_TYPES = new Set(['new', 'transfer']);

export function classify(rows: EnrollmentRow[], yearStarts: ReadonlyMap<string, string> = new Map()): Candidate[] {
  const out: Candidate[] = [];
  for (const row of rows) {
    if (row.entrySource || !row.enrollmentType || !JOINER_TYPES.has(row.enrollmentType)) continue;
    const entryDate = (row.entryDate ?? row.enrollmentDate ?? '').slice(0, 10);
    if (!entryDate) continue;
    const written = (row.createdAt ?? '').slice(0, 10);
    const base = {
      enrollmentId: row.enrollmentId ?? '',
      schoolId: row.schoolId,
      studentId: row.studentId,
      academicYearId: row.academicYearId,
      entryDate,
    };
    if (row.enrollmentType === 'new' && written && written === entryDate) {
      out.push({ ...base, finding: 'LIKELY_IMPORT', detail: `entry date ${entryDate} is the day the row was written` });
      continue;
    }
    const start = row.academicYearId ? yearStarts.get(row.academicYearId) : undefined;
    if (start && entryDate <= start) continue;
    out.push({
      ...base,
      finding: 'UNMARKED_JOINER',
      detail: start
        ? `${row.enrollmentType} row entered ${entryDate}, after the year began ${start}; now billed in full`
        : `${row.enrollmentType} row entered ${entryDate}; year start unknown; now billed in full`,
    });
  }
  return out;
}

export function csvRow(values: (string | undefined)[]): string {
  return values
    .map(v => {
      const s = v ?? '';
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    })
    .join(',');
}

export const CSV_HEADER = ['finding', 'enrollmentId', 'schoolId', 'studentId', 'academicYearId', 'entryDate', 'detail', 'disposition'];

export function candidateToCsv(c: Candidate): string {
  return csvRow([c.finding, c.enrollmentId, c.schoolId, c.studentId, c.academicYearId, c.entryDate, c.detail, '']);
}

export interface Args {
  table: string;
  region: string;
  tenant: string;
  yearStarts: Map<string, string>;
}

export function parseArgs(argv: string[]): Args {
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
  const yearStarts = new Map<string, string>();
  argv.forEach((a, i) => {
    if (a !== '--year-start') return;
    const v = argv[i + 1] ?? '';
    const m = /^([^=]+)=(\d{4}-\d{2}-\d{2})$/.exec(v);
    if (!m) throw new Error('--year-start must be <yearId>=YYYY-MM-DD');
    yearStarts.set(m[1], m[2]);
  });
  return { table, region, tenant, yearStarts };
}

async function loadEnrollments(doc: DynamoDBDocumentClient, args: Args): Promise<EnrollmentRow[]> {
  const rows: EnrollmentRow[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new QueryCommand({
        TableName: args.table,
        KeyConditionExpression: 'tenantId = :tenant AND begins_with(entityKey, :prefix)',
        FilterExpression: 'entityType = :type',
        ExpressionAttributeValues: { ':tenant': args.tenant, ':prefix': 'ENROLLMENT#', ':type': 'ENROLLMENT' },
        ExclusiveStartKey: startKey,
      }),
    );
    rows.push(...((page.Items ?? []) as EnrollmentRow[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return rows;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  process.stderr.write(`[unmarked-enrollments] table=${args.table} region=${args.region}\n`);
  const rows = await loadEnrollments(doc, args);
  const candidates = classify(rows, args.yearStarts);
  console.log(csvRow(CSV_HEADER));
  for (const c of candidates) console.log(candidateToCsv(c));
  const count = (f: Finding) => candidates.filter(c => c.finding === f).length;
  process.stderr.write(
    `[unmarked-enrollments] enrollments=${rows.length} LIKELY_IMPORT=${count('LIKELY_IMPORT')} `
      + `UNMARKED_JOINER=${count('UNMARKED_JOINER')}\n`,
  );
  process.exit(candidates.length === 0 ? 0 : 2);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[unmarked-enrollments] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
