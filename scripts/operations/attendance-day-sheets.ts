/// <reference types="node" />
/**
 * Stored attendance days (`ATTDAYSHEET#`, switch `acadAttendanceDaySheets`):
 * fills one school's days ahead of time, and checks them against the rows.
 *
 * Each date in the range lands in one class:
 *
 *   MATCH       the stored day is current and says what the rows say
 *   MISSING     rows, nothing stored: `fill` stores it
 *   OUTDATED    stored before the date last changed; the app reads the rows instead: `fill` replaces it
 *   DIFFERENT   the app would use a stored day that disagrees with the rows: `fill` replaces it
 *   TOO_NEW     changed in the last 15 minutes: left for a later run
 *   TOO_LARGE   too many rows to store: the app always reads the rows
 *
 * `compare` writes nothing. `fill` writes nothing without `--apply`, and writes
 * only stored days, never attendance. Both can be run again at any time. Output
 * is counts and dates, no student, school or tenant ids.
 *
 * Run it only once the release that writes date marks is live: a day stored
 * before then would not notice a later change.
 *
 * Usage (a pilot tenant needs the owner's approval):
 *   AWS_PROFILE=<profile> npx ts-node --transpile-only --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/attendance-day-sheets.ts compare|fill \
 *     --table <academics table> --region <region> --tenant <tenantId> --school <schoolId> \
 *     --from <first day of the school year> [--to <date, default today>] [--apply]
 *
 * Exit codes: 0 every stored day matches (or was stored); 2 something differs,
 * is missing or was left for later; 1 error.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  dayMarkKey, daySheetKey, encodeSheet, isCurrent, isQuiet, KEPT, sheetContent, sheetItem,
  type DayMark, type DaySheet,
} from '../../server/application/microservices/academics/src/common/services/attendance-day-sheet.format';
import type { SchoolAttendance } from '../../server/application/microservices/academics/src/common/entities/school-attendance.entity';

export const CLASSES = ['MATCH', 'MISSING', 'OUTDATED', 'DIFFERENT', 'TOO_NEW', 'TOO_LARGE'] as const;
export type DayClass = (typeof CLASSES)[number];

export interface Args {
  mode: 'compare' | 'fill';
  table: string;
  region: string;
  tenant: string;
  school: string;
  from: string;
  to: string;
  apply: boolean;
}

export interface Report {
  dates: Array<{ date: string; cls: DayClass }>;
  stored: number;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DATES = 400;
const PARALLEL = 10;

export function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

export function parseArgs(argv: string[], today = new Date().toISOString().slice(0, 10)): Args {
  const mode = argv[0];
  if (mode !== 'compare' && mode !== 'fill') throw new Error('First argument must be compare or fill');
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const need = (flag: string): string => {
    const v = get(flag);
    if (!v) throw new Error(`Missing required arg: ${flag}`);
    return v;
  };
  const args: Args = {
    mode, table: need('--table'), region: need('--region'), tenant: need('--tenant'), school: need('--school'),
    from: need('--from'), to: get('--to') ?? today, apply: argv.includes('--apply'),
  };
  for (const d of [args.from, args.to]) if (!DATE.test(d) || Number.isNaN(Date.parse(d))) throw new Error(`Not a date: ${d}`);
  const days = datesBetween(args.from, args.to).length;
  if (days === 0 || days > MAX_DATES) throw new Error(`--from to --to must cover 1 to ${MAX_DATES} days`);
  if (args.apply && mode === 'compare') throw new Error('compare never writes; --apply is for fill');
  return args;
}

async function readRows(doc: DynamoDBDocumentClient, args: Args, date: string): Promise<SchoolAttendance[]> {
  const fields = [...KEPT, 'date'];
  const rows: SchoolAttendance[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: args.table,
      IndexName: 'GSI3',
      KeyConditionExpression: 'gsi3pk = :pk AND begins_with(gsi3sk, :sk)',
      ExpressionAttributeValues: { ':pk': `TENANT#${args.tenant}#SCHOOL#${args.school}#DATE#${date}`, ':sk': 'SCH_ATTEND#' },
      ProjectionExpression: fields.map((_, i) => `#p${i}`).join(', '),
      ExpressionAttributeNames: Object.fromEntries(fields.map((f, i) => [`#p${i}`, f])),
      ExclusiveStartKey: startKey,
    }));
    rows.push(...((page.Items ?? []) as SchoolAttendance[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return rows;
}

async function getItem<T>(doc: DynamoDBDocumentClient, args: Args, entityKey: string): Promise<T | undefined> {
  const found = await doc.send(new GetCommand({
    TableName: args.table, Key: { tenantId: args.tenant, entityKey }, ConsistentRead: true,
  }));
  return found.Item as T | undefined;
}

/** One date; `undefined` for a date with no attendance and nothing the app would use. */
export async function checkDate(
  doc: DynamoDBDocumentClient, args: Args, date: string, at = Date.now(),
): Promise<{ date: string; cls: DayClass; stored: boolean } | undefined> {
  // The mark first: a change made while this runs then outdates what is stored.
  const mark = await getItem<DayMark>(doc, args, dayMarkKey(date));
  const sheet = await getItem<DaySheet>(doc, args, daySheetKey(args.school, date));
  const rows = await readRows(doc, args, date);
  const current = isCurrent(sheet, mark);
  if (!current && rows.length === 0) return undefined;

  const encoded = encodeSheet(rows);
  if (current && sheetContent(sheet) === encoded) return { date, cls: 'MATCH', stored: false };
  if (!isQuiet(mark, at)) return { date, cls: 'TOO_NEW', stored: false };

  const cls: DayClass = current ? 'DIFFERENT' : sheet ? 'OUTDATED' : 'MISSING';
  const item = sheetItem({ tenantId: args.tenant, schoolId: args.school, date, encoded, mark, builtAt: at });
  if (!item) return { date, cls: 'TOO_LARGE', stored: false };
  if (!args.apply) return { date, cls, stored: false };
  await doc.send(new PutCommand({ TableName: args.table, Item: item }));
  return { date, cls, stored: true };
}

export async function run(doc: DynamoDBDocumentClient, args: Args): Promise<Report> {
  const dates = datesBetween(args.from, args.to);
  const report: Report = { dates: [], stored: 0 };
  for (let i = 0; i < dates.length; i += PARALLEL) {
    const batch = await Promise.all(dates.slice(i, i + PARALLEL).map((date) => checkDate(doc, args, date)));
    for (const found of batch) {
      if (!found) continue;
      report.dates.push({ date: found.date, cls: found.cls });
      if (found.stored) report.stored++;
    }
  }
  return report;
}

export function render(args: Args, report: Report): string {
  const count = (c: DayClass) => report.dates.filter((d) => d.cls === c).length;
  const lines = [
    `${args.mode}${args.mode === 'fill' && !args.apply ? ' (dry run)' : ''} ${args.from} to ${args.to}`,
    `days with attendance ${report.dates.length}`,
    ...CLASSES.map((c) => `${c} ${count(c)}`),
  ];
  if (args.mode === 'fill') lines.push(`stored ${report.stored}`);
  for (const c of ['DIFFERENT', 'TOO_NEW', 'TOO_LARGE'] as const) {
    const dates = report.dates.filter((d) => d.cls === c).map((d) => d.date);
    if (dates.length) lines.push(`${c} dates: ${dates.join(' ')}`);
  }
  return lines.join('\n');
}

export function exitCode(args: Args, report: Report): 0 | 2 {
  const matched = report.dates.filter((d) => d.cls === 'MATCH').length;
  return matched + report.stored === report.dates.length ? 0 : 2;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }), {
    marshallOptions: { removeUndefinedValues: true },
  });
  const report = await run(doc, args);
  console.log(render(args, report));
  process.exit(exitCode(args, report));
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[attendance-day-sheets] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
