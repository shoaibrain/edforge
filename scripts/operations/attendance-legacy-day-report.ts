/// <reference types="node" />
/**
 * ATT-S1.04 (#1660): which school-day attendance rows the day-state cutover
 * cannot take over as they stand. Read-only: it Queries one tenant's
 * partition and never Scans or writes.
 *
 * Each student-day (one student, one school, one date) lands in exactly one
 * bucket:
 *
 *   DERIVED_OK            derived from section roll call and consistent with it
 *   DERIVED_INCONSISTENT  derived, but no section row backs it, or its status
 *                         contradicts every policy (present with nobody
 *                         attending, or not present with every section attending)
 *   DIRECT_ONLY           written by the retired direct routes, no section rows
 *   DIRECT_WITH_SECTIONS  written directly while section rows exist: derivation
 *                         skips it, so the school level needs a decision
 *   SECTIONS_NO_DAY       section rows with no school-day row (derivation missed)
 *   RESOLVED              a direct day a school leader already decided (#1660)
 *
 * Two flags count across buckets, per #1654: MULTI_ATTENDING (two or more
 * sections marked the student attending) and EMPTY_YEAR (a row with no
 * academic year). Nothing is rewritten or deleted.
 *
 * Usage (needs the owner's approval for a pilot tenant):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/attendance-legacy-day-report.ts \
 *     --table <academics table> --region <region> --tenant <tenantId> [--school <schoolId>] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
 *
 * Output: counts only on stdout (no student, school or tenant ids), so the
 * report can be pasted into an issue. Exit 0 when every student-day is
 * DERIVED_OK with no flags, 2 when anything needs a decision, 1 on error.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';

export const BUCKETS = ['DERIVED_OK', 'DERIVED_INCONSISTENT', 'DIRECT_ONLY', 'DIRECT_WITH_SECTIONS', 'SECTIONS_NO_DAY', 'RESOLVED'] as const;
export type Bucket = (typeof BUCKETS)[number];
export const FLAGS = ['MULTI_ATTENDING', 'EMPTY_YEAR'] as const;
export type Flag = (typeof FLAGS)[number];

export interface DayRow {
  studentId?: string;
  schoolId?: string;
  date?: string;
  status?: string;
  derivedFrom?: string;
  academicYearId?: string;
  resolution?: unknown;
}

export interface SectionRow extends DayRow {
  sectionId?: string;
}

const NON_ATTENDING = new Set(['absent', 'excused']);

export function classifyDay(day: DayRow | undefined, sections: SectionRow[]): { bucket: Bucket; flags: Flag[] } {
  const attending = sections.filter((s) => !NON_ATTENDING.has(s.status ?? '')).length;
  const flags: Flag[] = [];
  if (new Set(sections.filter((s) => !NON_ATTENDING.has(s.status ?? '')).map((s) => s.sectionId)).size >= 2) flags.push('MULTI_ATTENDING');
  if ([day, ...sections].some((r) => r && !r.academicYearId)) flags.push('EMPTY_YEAR');

  let bucket: Bucket;
  if (!day) bucket = 'SECTIONS_NO_DAY';
  else if (day.resolution) bucket = 'RESOLVED';
  else if (day.derivedFrom !== 'section_attendance') bucket = sections.length ? 'DIRECT_WITH_SECTIONS' : 'DIRECT_ONLY';
  else if (!sections.length) bucket = 'DERIVED_INCONSISTENT';
  else {
    const present = day.status === 'present';
    const contradicts = (present && attending === 0) || (!present && attending === sections.length);
    bucket = contradicts ? 'DERIVED_INCONSISTENT' : 'DERIVED_OK';
  }
  return { bucket, flags };
}

export interface Report {
  studentDays: number;
  buckets: Record<Bucket, number>;
  flags: Record<Flag, number>;
}

export function classifyAll(days: DayRow[], sections: SectionRow[]): Report {
  const key = (r: DayRow) => `${r.schoolId}|${r.date}|${r.studentId}`;
  const byDay = new Map<string, { day?: DayRow; sections: SectionRow[] }>();
  const slot = (k: string) => byDay.get(k) ?? byDay.set(k, { sections: [] }).get(k)!;
  for (const d of days) slot(key(d)).day = d;
  for (const s of sections) slot(key(s)).sections.push(s);

  const report: Report = {
    studentDays: byDay.size,
    buckets: Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Record<Bucket, number>,
    flags: Object.fromEntries(FLAGS.map((f) => [f, 0])) as Record<Flag, number>,
  };
  for (const { day, sections: rows } of byDay.values()) {
    const { bucket, flags } = classifyDay(day, rows);
    report.buckets[bucket]++;
    for (const f of flags) report.flags[f]++;
  }
  return report;
}

export function renderReport(r: Report): string {
  return [
    `student-days ${r.studentDays}`,
    ...BUCKETS.map((b) => `${b} ${r.buckets[b]}`),
    ...FLAGS.map((f) => `${f} ${r.flags[f]}`),
  ].join('\n');
}

export function needsDecision(r: Report): boolean {
  return r.studentDays !== r.buckets.DERIVED_OK + r.buckets.RESOLVED || FLAGS.some((f) => r.flags[f] > 0);
}

export interface Args {
  table: string;
  region: string;
  tenant: string;
  school?: string;
  from?: string;
  to?: string;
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
  const from = get('--from');
  const to = get('--to');
  for (const d of [from, to]) if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error('--from/--to must be YYYY-MM-DD');
  return { table, region, tenant, school: get('--school'), from, to };
}

export function inScope(r: DayRow, args: Pick<Args, 'school' | 'from' | 'to'>): boolean {
  if (args.school && r.schoolId !== args.school) return false;
  if (args.from && (r.date ?? '') < args.from) return false;
  if (args.to && (r.date ?? '') > args.to) return false;
  return true;
}

async function load<T>(doc: DynamoDBDocumentClient, args: Args, prefix: string): Promise<T[]> {
  const rows: T[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new QueryCommand({
        TableName: args.table,
        KeyConditionExpression: 'tenantId = :tenant AND begins_with(entityKey, :prefix)',
        ProjectionExpression: 'studentId, schoolId, sectionId, #date, #status, derivedFrom, academicYearId, isActive, resolution',
        ExpressionAttributeNames: { '#date': 'date', '#status': 'status' },
        ExpressionAttributeValues: { ':tenant': args.tenant, ':prefix': prefix },
        ExclusiveStartKey: startKey,
      }),
    );
    rows.push(...((page.Items ?? []) as T[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return rows;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const live = (r: DayRow & { isActive?: unknown }) => r.isActive !== false && inScope(r, args);
  const days = (await load<DayRow & { isActive?: unknown }>(doc, args, 'SCH_ATTEND#')).filter(live);
  const sections = (await load<SectionRow & { isActive?: unknown }>(doc, args, 'SEC_ATTEND#')).filter(live);
  const report = classifyAll(days, sections);
  console.log(renderReport(report));
  process.exit(needsDecision(report) ? 2 : 0);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[attendance-legacy-days] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
