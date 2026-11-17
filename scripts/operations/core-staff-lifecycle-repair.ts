/// <reference types="node" />
/**
 * CORE-6.B10 (LC-01; R3/R6) — repair staff whose employment has ended but who
 * still hold a staff role (R3) or an enabled login (R6).
 *
 * Works from an owner-reviewed list: the --csv that core-iam-reconcile.ts
 * writes, with the rows the owner does not want repaired deleted. Only R3 and
 * R6 rows are read. For each staff member it invokes the identity jobs
 * function's `repairStaffLifecycle` command, which runs the staff lifecycle
 * command in the service: end the open assignments and the staff roles, end
 * sessions, demote a TenantAdmin, and disable the login unless another grant
 * (a guardian's Parent) remains. The employment status, termination date and
 * reason are left as they are. A staff member who is no longer in an ended
 * status (rehired since the review) is refused and counted as skipped.
 *
 * Usage (DRY RUN by default — each staff member's plan, no writes):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/core-staff-lifecycle-repair.ts \
 *     --tenant <tenantId> --region <region> --list <reviewed csv> \
 *     [--identity-table edforge-identity-basic] [--jobs-function edforge-identity-basic-jobs] \
 *     [--apply --confirm <tenant name> [--production]]
 *
 * Guards:
 *   - the tenant must have an identity METADATA row with a `tenantTag`;
 *   - `--apply` needs `--confirm` with the tenant name exactly as in METADATA;
 *   - a `production`-tagged tenant also needs `--production`;
 *   - the list must be outside the repository, and every row must name --tenant.
 *
 * Output is counts only. Afterwards, run core-iam-reconcile.ts: R3 and R6
 * should be 0. Exit 0 done or nothing to repair, 2 dry run with staff to
 * repair, 1 an error or any staff member that failed.
 */

import * as fs from 'fs';
import * as path from 'path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { assertCsvPathOutsideRepo } from './core-iam-reconcile';
import {
  REPAIR_STAFF_LIFECYCLE,
  type RepairStaffLifecycleJob,
  type RepairStaffLifecycleResult,
} from '../../server/application/microservices/identity/src/staff/staff-lifecycle-repair';

export const REPAIR_CODES = new Set(['R3_ACTIVE_ROLE_ENDED_STAFF', 'R6_ENDED_STAFF_LOGIN_ENABLED']);

export interface Args {
  tenant: string;
  region: string;
  list: string;
  identityTable: string;
  jobsFunction: string;
  apply: boolean;
  confirm?: string;
  production: boolean;
}

export function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const tenant = get('--tenant');
  const region = get('--region');
  const list = get('--list');
  if (!tenant) throw new Error('Missing required arg: --tenant (one tenant per run)');
  if (!region) throw new Error('Missing required arg: --region');
  if (!list) throw new Error('Missing required arg: --list (the reviewed core-iam-reconcile CSV)');
  const apply = argv.includes('--apply');
  const confirm = get('--confirm');
  if (apply && !confirm) throw new Error('--apply needs --confirm <tenant name>');
  return {
    tenant,
    region,
    list,
    identityTable: get('--identity-table') ?? 'edforge-identity-basic',
    jobsFunction: get('--jobs-function') ?? 'edforge-identity-basic-jobs',
    apply,
    confirm,
    production: argv.includes('--production'),
  };
}

export function assertTenant(metadata: { name?: string; tenantTag?: string } | undefined, args: Pick<Args, 'apply' | 'confirm' | 'production'>): void {
  if (!metadata) throw new Error('Refusing: the tenant has no identity METADATA row');
  if (!metadata.tenantTag) throw new Error('Refusing: the tenant has no tenantTag');
  if (!args.apply) return;
  if (args.confirm !== metadata.name) throw new Error('Refusing --apply: --confirm must be the tenant name exactly');
  if (metadata.tenantTag === 'production' && !args.production) throw new Error('Refusing --apply: a production tenant also needs --production');
}

/** One CSV line, with the quoting core-iam-reconcile writes. */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

export interface ReviewedList {
  staffIds: string[];
  rows: number;
  ignored: number;
}

/** The staff ids of the list's rows with one of `codes` (R3 and R6 by default), once each. Refuses a row for another tenant. */
export function readReviewedList(text: string, tenantId: string, codes: ReadonlySet<string> = REPAIR_CODES): ReviewedList {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) throw new Error('The list is empty');
  const header = splitCsvLine(lines[0]);
  const col = (name: string) => {
    const i = header.indexOf(name);
    if (i === -1) throw new Error(`The list has no "${name}" column (expected the core-iam-reconcile CSV)`);
    return i;
  };
  const [code, tenant, staff] = [col('code'), col('tenantId'), col('staffId')];
  const ids = new Set<string>();
  let ignored = 0;
  lines.slice(1).forEach((line, n) => {
    const cells = splitCsvLine(line);
    if (!codes.has(cells[code])) { ignored++; return; }
    if (cells[tenant] !== tenantId) throw new Error(`Refusing: list row ${n + 2} is for another tenant`);
    if (!cells[staff]) throw new Error(`Refusing: list row ${n + 2} has no staffId`);
    ids.add(cells[staff]);
  });
  return { staffIds: [...ids], rows: lines.length - 1, ignored };
}

export type Invoke = (job: RepairStaffLifecycleJob) => Promise<RepairStaffLifecycleResult>;

export function lambdaInvoke(client: Pick<LambdaClient, 'send'>, functionName: string): Invoke {
  return async (job) => {
    const out = await client.send(new InvokeCommand({ FunctionName: functionName, Payload: Buffer.from(JSON.stringify(job)) }));
    if (out.FunctionError) throw new Error(`repair function error: ${out.FunctionError}`);
    return JSON.parse(Buffer.from(out.Payload ?? []).toString() || 'null') as RepairStaffLifecycleResult;
  };
}

export interface RepairSummary {
  staff: number;
  planned: number;
  applied: number;
  skipped: Record<string, number>;
  failed: number;
  effects: Record<string, number>;
}

/** One staff member at a time; a failure is counted and the run goes on. */
export async function runRepair(tenantId: string, staffIds: string[], dryRun: boolean, invoke: Invoke): Promise<RepairSummary> {
  const sum: RepairSummary = { staff: staffIds.length, planned: 0, applied: 0, skipped: {}, failed: 0, effects: {} };
  for (const staffId of staffIds) {
    let result: RepairStaffLifecycleResult;
    try {
      result = await invoke({ version: 1, command: REPAIR_STAFF_LIFECYCLE, tenantId, staffId, dryRun });
    } catch {
      sum.failed++;
      continue;
    }
    if (!result || result.ok === false) {
      if (!result || result.retryable) sum.failed++;
      else sum.skipped[result.code] = (sum.skipped[result.code] ?? 0) + 1;
      continue;
    }
    if (result.outcome === 'applied') sum.applied++;
    else sum.planned++;
    for (const kind of result.effects) sum.effects[kind] = (sum.effects[kind] ?? 0) + 1;
  }
  return sum;
}

/** Identifier-free lines, safe to paste into a PR. */
export function summarize(sum: RepairSummary, list: ReviewedList, apply: boolean): string[] {
  const lines = [
    `mode=${apply ? 'apply' : 'dry-run'} list-rows=${list.rows} ignored-rows=${list.ignored} staff=${sum.staff}`,
    `${apply ? 'applied' : 'planned'}=${apply ? sum.applied : sum.planned} failed=${sum.failed}`,
  ];
  for (const [code, n] of Object.entries(sum.skipped).sort()) lines.push(`skipped ${code}=${n}`);
  for (const [kind, n] of Object.entries(sum.effects).sort()) lines.push(`effect ${kind}=${n}`);
  return lines;
}

export function exitCode(sum: RepairSummary, apply: boolean): number {
  if (sum.failed) return 1;
  return !apply && sum.planned ? 2 : 0;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  assertCsvPathOutsideRepo(args.list, path.resolve(__dirname, '..', '..'));
  const list = readReviewedList(fs.readFileSync(args.list, 'utf8'), args.tenant);
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const meta = await doc.send(new GetCommand({ TableName: args.identityTable, Key: { tenantId: args.tenant, entityKey: 'METADATA' } }));
  assertTenant(meta.Item as { name?: string; tenantTag?: string } | undefined, args);
  process.stderr.write(`[staff-lifecycle-repair] tag=${meta.Item?.tenantTag} mode=${args.apply ? 'apply' : 'dry-run'}\n`);
  const sum = await runRepair(args.tenant, list.staffIds, !args.apply, lambdaInvoke(new LambdaClient({ region: args.region }), args.jobsFunction));
  for (const line of summarize(sum, list, args.apply)) console.log(line);
  if (!args.apply && sum.planned) process.stderr.write('[staff-lifecycle-repair] dry run — add --apply --confirm <tenant name> to repair\n');
  if (args.apply) process.stderr.write('[staff-lifecycle-repair] now run core-iam-reconcile.ts: R3 and R6 should be 0\n');
  process.exit(exitCode(sum, args.apply));
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[staff-lifecycle-repair] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
