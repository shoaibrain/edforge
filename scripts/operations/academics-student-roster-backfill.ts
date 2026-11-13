/// <reference types="node" />
/**
 * Academics student roster backfill — put each student on their current
 * school's roster.
 *
 * The school roster is GSI1 (`gsi1pk = TENANT#{tid}#SCHOOL#{schoolId}`). It was
 * written only when the student was created, while enrollment and transfer
 * moved `primarySchoolId` alone. A student who changed school therefore stayed
 * on the old school's roster and was missing from the new one. New writes keep
 * the two together; this script repairs rows written before that.
 *
 * Usage (DRY RUN by default — makes no writes):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/academics-student-roster-backfill.ts \
 *     --table edforge-academics-basic --region <region> --tenant <tenantId> [--apply]
 *
 * `--apply` rewrites `gsi1pk` on each listed row, conditional on the row still
 * holding the values read, so a concurrent change is skipped, not overwritten.
 * The CSV on stdout records old and new keys for each row (keep it: it is the
 * undo record). Exit 0 nothing to do, 2 rows found (dry run) or skipped
 * (apply), 1 runtime error. Running it against any environment needs the
 * owner's approval; keep the CSV in a private path such as
 * ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

export interface StudentRow {
  tenantId: string;
  entityKey: string;
  studentId: string;
  primarySchoolId?: string;
  gsi1pk?: string;
}

export interface RosterFix {
  tenantId: string;
  entityKey: string;
  studentId: string;
  primarySchoolId: string;
  oldGsi1pk: string;
  newGsi1pk: string;
}

export const schoolScope = (tenantId: string, schoolId: string): string => `TENANT#${tenantId}#SCHOOL#${schoolId}`;

/** Students whose roster key does not name their current school. */
export function findRosterFixes(rows: StudentRow[]): RosterFix[] {
  return rows
    .filter((r) => r.primarySchoolId && r.gsi1pk !== schoolScope(r.tenantId, r.primarySchoolId))
    .map((r) => ({
      tenantId: r.tenantId,
      entityKey: r.entityKey,
      studentId: r.studentId,
      primarySchoolId: r.primarySchoolId as string,
      oldGsi1pk: r.gsi1pk ?? '',
      newGsi1pk: schoolScope(r.tenantId, r.primarySchoolId as string),
    }));
}

/** The conditional write for one fix; skipped if the row changed since it was read. */
export function updateFor(table: string, fix: RosterFix): UpdateCommand {
  return new UpdateCommand({
    TableName: table,
    Key: { tenantId: fix.tenantId, entityKey: fix.entityKey },
    UpdateExpression: 'SET gsi1pk = :new',
    ConditionExpression: fix.oldGsi1pk
      ? 'primarySchoolId = :school AND gsi1pk = :old'
      : 'primarySchoolId = :school AND attribute_not_exists(gsi1pk)',
    ExpressionAttributeValues: {
      ':new': fix.newGsi1pk,
      ':school': fix.primarySchoolId,
      ...(fix.oldGsi1pk ? { ':old': fix.oldGsi1pk } : {}),
    },
  });
}

export function csvRow(values: (string | undefined)[]): string {
  return values
    .map((v) => {
      const s = v ?? '';
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    })
    .join(',');
}

export const CSV_HEADER = ['tenantId', 'studentId', 'primarySchoolId', 'oldGsi1pk', 'newGsi1pk', 'result'];

export interface Args {
  table: string;
  region: string;
  tenant: string;
  apply: boolean;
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
  if (!tenant) throw new Error('Missing required arg: --tenant (one tenant per run)');
  return { table, region, tenant, apply: argv.includes('--apply') };
}

export async function loadStudents(doc: DynamoDBDocumentClient, args: Args): Promise<StudentRow[]> {
  const out: StudentRow[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new QueryCommand({
        TableName: args.table,
        KeyConditionExpression: 'tenantId = :tenant AND begins_with(entityKey, :p)',
        FilterExpression: 'entityType = :t',
        ExpressionAttributeValues: { ':tenant': args.tenant, ':p': 'STUDENT#', ':t': 'STUDENT' },
        ExclusiveStartKey: startKey,
      }),
    );
    out.push(...((page.Items ?? []) as StudentRow[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return out;
}

/** Applies each fix; a failed condition is reported as skipped. */
export async function applyFixes(doc: DynamoDBDocumentClient, table: string, fixes: RosterFix[]): Promise<Map<RosterFix, string>> {
  const results = new Map<RosterFix, string>();
  for (const fix of fixes) {
    try {
      await doc.send(updateFor(table, fix));
      results.set(fix, 'updated');
    } catch (e: unknown) {
      if ((e as { name?: string }).name === 'ConditionalCheckFailedException') results.set(fix, 'skipped-changed');
      else throw e;
    }
  }
  return results;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  process.stderr.write(`[roster-backfill] table=${args.table} region=${args.region} mode=${args.apply ? 'APPLY' : 'dry-run'}\n`);
  const students = await loadStudents(doc, args);
  const fixes = findRosterFixes(students);
  const results = args.apply ? await applyFixes(doc, args.table, fixes) : new Map(fixes.map((f) => [f, 'would-update']));
  console.log(csvRow(CSV_HEADER));
  for (const f of fixes) console.log(csvRow([f.tenantId, f.studentId, f.primarySchoolId, f.oldGsi1pk, f.newGsi1pk, results.get(f)]));
  const skipped = [...results.values()].filter((r) => r === 'skipped-changed').length;
  process.stderr.write(`[roster-backfill] students=${students.length} off-roster=${fixes.length} skipped=${skipped}\n`);
  process.exit(fixes.length === 0 ? 0 : args.apply && skipped === 0 ? 0 : 2);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[roster-backfill] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
