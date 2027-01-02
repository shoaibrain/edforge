/// <reference types="node" />
/**
 * ATT-S2.05 (#1668): attendance rows saved with no academic year. New writes
 * take the classroom's year (#1712); this sorts the rows written before that.
 *
 * Each blank-year row lands in one class, never guessed:
 *
 *   SECTION_YEAR     a section mark whose classroom has a year: that year
 *   AGREED_SECTIONS  a school-day row whose section marks that day all carry,
 *                    or would carry, the same year: that year
 *   AMBIGUOUS        no year to take (classroom without a year, marks that
 *                    disagree, a school-day row with no marks): left as it is
 *
 * Read-only by default: it Queries one tenant's partition, never Scans, and
 * prints counts only (no student, school or tenant ids), so the output can be
 * pasted into an issue.
 *
 * Usage (DRY RUN by default; a pilot tenant needs the owner's approval):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/attendance-blank-year-backfill.ts \
 *     --table <academics table> --region <region> --tenant <tenantId> [--apply] [--list]
 *
 * `--apply` sets the year on each planned row, conditional on it still being
 * blank, so a year set meanwhile is never overwritten. `--list` prints each
 * planned row as CSV (entityKey,academicYearId,class) to keep as the undo
 * record; keep it in a private path such as ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}.
 * Exit codes: 0 nothing blank; 2 dry run with rows to set or ambiguous rows,
 * or apply with skips; 1 error.
 */

import { randomUUID } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

export const CLASSES = ['SECTION_YEAR', 'AGREED_SECTIONS', 'AMBIGUOUS'] as const;
export type YearClass = (typeof CLASSES)[number];

export interface AttendRow {
  entityKey: string;
  studentId?: string;
  schoolId?: string;
  sectionId?: string;
  date?: string;
  academicYearId?: string;
  isActive?: unknown;
}

export interface SectionYearRow {
  schoolId?: string;
  sectionId?: string;
  academicYearId?: string;
}

export interface Plan {
  entityKey: string;
  academicYearId?: string;
  cls: YearClass;
}

const blank = (r: { academicYearId?: string }) => !r.academicYearId;

export function planBlankYears(marks: AttendRow[], days: AttendRow[], sections: SectionYearRow[]): Plan[] {
  const sectionYear = new Map(sections.filter((s) => s.academicYearId).map((s) => [`${s.schoolId}|${s.sectionId}`, s.academicYearId!]));
  const markYear = (m: AttendRow) => m.academicYearId || sectionYear.get(`${m.schoolId}|${m.sectionId}`);
  const plans: Plan[] = [];
  for (const m of marks.filter(blank)) {
    const year = markYear(m);
    plans.push(year ? { entityKey: m.entityKey, academicYearId: year, cls: 'SECTION_YEAR' } : { entityKey: m.entityKey, cls: 'AMBIGUOUS' });
  }
  const marksOfDay = new Map<string, AttendRow[]>();
  for (const m of marks) {
    const k = `${m.schoolId}|${m.date}|${m.studentId}`;
    (marksOfDay.get(k) ?? marksOfDay.set(k, []).get(k)!).push(m);
  }
  for (const d of days.filter(blank)) {
    const years = new Set((marksOfDay.get(`${d.schoolId}|${d.date}|${d.studentId}`) ?? []).map(markYear));
    const [year] = [...years];
    plans.push(years.size === 1 && year ? { entityKey: d.entityKey, academicYearId: year, cls: 'AGREED_SECTIONS' } : { entityKey: d.entityKey, cls: 'AMBIGUOUS' });
  }
  return plans;
}

export function renderCounts(plans: Plan[]): string {
  return [`blank-year rows ${plans.length}`, ...CLASSES.map((c) => `${c} ${plans.filter((p) => p.cls === c).length}`)].join('\n');
}

export interface Args {
  table: string;
  region: string;
  tenant: string;
  apply: boolean;
  list: boolean;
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
  return { table, region, tenant, apply: argv.includes('--apply'), list: argv.includes('--list') };
}

async function load<T>(doc: DynamoDBDocumentClient, args: Args, prefix: string, projection: string): Promise<T[]> {
  const rows: T[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: args.table,
      KeyConditionExpression: 'tenantId = :tenant AND begins_with(entityKey, :prefix)',
      ProjectionExpression: projection,
      ...(projection.includes('#date') && { ExpressionAttributeNames: { '#date': 'date' } }),
      ExpressionAttributeValues: { ':tenant': args.tenant, ':prefix': prefix },
      ExclusiveStartKey: startKey,
    }));
    rows.push(...((page.Items ?? []) as T[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return rows;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const attendProjection = 'entityKey, studentId, schoolId, sectionId, #date, academicYearId, isActive';
  const live = (r: AttendRow) => r.isActive !== false;
  const marks = (await load<AttendRow>(doc, args, 'SEC_ATTEND#', attendProjection)).filter((r) => live(r) && r.sectionId);
  const days = (await load<AttendRow>(doc, args, 'SCH_ATTEND#', attendProjection)).filter(live);
  const sections = await load<SectionYearRow>(doc, args, 'SECTION#', 'schoolId, sectionId, academicYearId');
  const plans = planBlankYears(marks, days, sections);
  console.log(renderCounts(plans));
  const planned = plans.filter((p) => p.academicYearId);
  if (args.list) for (const p of planned) console.log(`${p.entityKey},${p.academicYearId},${p.cls}`);
  if (!args.apply) process.exit(plans.length ? 2 : 0);

  let set = 0;
  let skipped = 0;
  for (const p of planned) {
    try {
      const date = /^SCH_ATTEND#(\d{4}-\d{2}-\d{2})#/.exec(p.entityKey)?.[1];
      // The service's mark (dynamodb-client.service), so a stored day sheet is rebuilt.
      if (date) await doc.send(new UpdateCommand({
        TableName: args.table,
        Key: { tenantId: args.tenant, entityKey: `ATTDAYMARK#${date}` },
        UpdateExpression: 'ADD seq :one SET markToken = :token, changedAt = :now, entityType = :type',
        ExpressionAttributeValues: { ':one': 1, ':token': randomUUID(), ':now': new Date().toISOString(), ':type': 'ATTENDANCE_DAY_MARK' },
      }));
      await doc.send(new UpdateCommand({
        TableName: args.table,
        Key: { tenantId: args.tenant, entityKey: p.entityKey },
        UpdateExpression: 'SET academicYearId = :year',
        ConditionExpression: 'attribute_exists(entityKey) AND (attribute_not_exists(academicYearId) OR academicYearId = :blank)',
        ExpressionAttributeValues: { ':year': p.academicYearId, ':blank': '' },
      }));
      set++;
    } catch (e) {
      if ((e as { name?: string })?.name !== 'ConditionalCheckFailedException') throw e;
      skipped++;
    }
  }
  console.log(`set ${set}\nskipped ${skipped}`);
  process.exit(skipped || plans.length !== planned.length ? 2 : 0);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[attendance-blank-year] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
