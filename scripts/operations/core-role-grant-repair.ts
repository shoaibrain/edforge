/// <reference types="node" />
/**
 * CORE-13.B05 (LC-05) — repair role rows that role sync collapsed before the
 * grants model (CORE-4.B01): a Teacher made Parent-only by a guardian link, a
 * parent who lost Parent when hired, and the like.
 *
 * Works from an owner-reviewed list: the CSV that
 * identity-roles-consistency.ts writes (either report; the tenantId, userId
 * and schoolId columns are read), with the rows the owner does not want
 * repaired deleted. For each row it rebuilds the grants from their sources:
 *   - staff: an active or on-leave staff record of the user with an active
 *     STAFF_ASSIGNMENT at the school (identity table);
 *   - guardian: a GUARDIAN_LINK row of the user at the school (academics);
 *   - student: a current student at the school whose portal login is the user.
 * The row keeps every grant that is not `legacy`, gains the derived ones it
 * lacks, and keeps a legacy grant only for a role nothing else grants. `role`,
 * `roles[]` and the GSI3 sort key follow the grants. An inactive row is a
 * deliberate revocation and is left alone (counted). Each write is
 * conditioned on the row's version.
 *
 * Usage (DRY RUN by default — counts only, no writes):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/core-role-grant-repair.ts \
 *     --tenant <tenantId> --region <region> --list <reviewed csv> \
 *     [--identity-table edforge-identity-basic] [--academics-table edforge-academics-basic] \
 *     [--apply --confirm <tenant name> [--production]]
 *
 * Guards as core-staff-lifecycle-repair.ts. Idempotent. Afterwards, run
 * identity-roles-consistency.ts (both reports): the count should be 0.
 * Exit 0 done or nothing to repair, 2 dry run with changes, 1 an error.
 */

import * as fs from 'fs';
import * as path from 'path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { assertCsvPathOutsideRepo, queryEntity } from './core-iam-reconcile';
import { assertTenant, splitCsvLine } from './core-staff-lifecycle-repair';
import {
  effectiveGrants,
  rolesFromGrants,
  sameGrants,
  type RoleAssignment,
  type RoleGrant,
} from '../../server/application/microservices/identity/src/common/entities/role-assignment.entity';
import { GSIKeyBuilder, type SchoolRole } from '../../server/application/microservices/identity/src/common/entities/base.entity';
import { staffRoleToSchoolRole } from '../../server/application/microservices/identity/src/common/utils/role-mapper';
import type { StaffRole } from '../../server/application/microservices/identity/src/common/entities/staff.entity';

const ACTOR = 'system:role-repair';
const WORKING = new Set(['active', 'on_leave']);
const GONE = new Set(['withdrawn', 'graduated', 'transferred', 'inactive']);

export interface Sources {
  staff: Array<{ staffId: string; userId?: string; employmentStatus?: string }>;
  assignments: Array<{ staffId: string; schoolId: string; role: string; assignmentStatus?: string }>;
  links: Array<{ userId: string; studentId: string; schoolId?: string }>;
  students: Array<{ studentId: string; primarySchoolId?: string; portalUserId?: string; status?: string }>;
}

export interface Target {
  userId: string;
  schoolId: string;
}

/** The grants the sources justify for the user at the school. */
export function derivedGrants(target: Target, src: Sources, at: string): RoleGrant[] {
  const grant = (role: SchoolRole, source: RoleGrant['source'], sourceId: string): RoleGrant => ({ role, source, sourceId, grantedBy: ACTOR, grantedAt: at });
  const staffIds = new Set(src.staff.filter((s) => s.userId === target.userId && WORKING.has(s.employmentStatus ?? '')).map((s) => s.staffId));
  return [
    ...src.assignments
      .filter((a) => staffIds.has(a.staffId) && a.schoolId === target.schoolId && a.assignmentStatus === 'active')
      .map((a) => grant(staffRoleToSchoolRole(a.role as StaffRole), 'staff', a.staffId)),
    ...src.links.filter((l) => l.userId === target.userId && l.schoolId === target.schoolId).map((l) => grant('Parent', 'guardian', l.studentId)),
    ...src.students
      .filter((s) => s.portalUserId === target.userId && s.primarySchoolId === target.schoolId && !GONE.has(s.status ?? ''))
      .map((s) => grant('Student', 'student', s.studentId)),
  ];
}

export type GrantPlan =
  | { outcome: 'missing' | 'inactive' | 'unchanged' | 'no-grants' }
  | { outcome: 'repair'; grants: RoleGrant[]; role: SchoolRole; roles: SchoolRole[] };

const keyOf = (g: RoleGrant) => `${g.role}|${g.source}|${g.sourceId ?? ''}`;

/** Pure: the row's grants after the repair, or why nothing changes. */
export function planGrantRepair(row: RoleAssignment | undefined, target: Target, src: Sources, now: Date = new Date()): GrantPlan {
  if (!row) return { outcome: 'missing' };
  if (row.isActive === false) return { outcome: 'inactive' };
  const current = effectiveGrants(row);
  const kept = new Map(current.filter((g) => g.source !== 'legacy').map((g) => [keyOf(g), g]));
  for (const g of derivedGrants(target, src, now.toISOString())) if (!kept.has(keyOf(g))) kept.set(keyOf(g), g);
  const held = new Set([...kept.values()].map((g) => g.role));
  const grants = [...kept.values(), ...current.filter((g) => g.source === 'legacy' && !held.has(g.role))];
  const derived = rolesFromGrants(grants);
  if (!derived) return { outcome: 'no-grants' };
  const rolesNow = Array.isArray(row.roles) && row.roles.includes(row.role) ? row.roles : [row.role];
  const sorted = (xs: readonly string[]) => [...xs].sort().join('|');
  const consistent = derived.role === row.role && sorted(derived.roles) === sorted(rolesNow);
  if (row.grants?.length && sameGrants(row.grants, grants) && consistent) return { outcome: 'unchanged' };
  return { outcome: 'repair', grants, role: derived.role, roles: derived.roles };
}

/** The (user, school) pairs of the reviewed list, once each. Refuses a row for another tenant. */
export function readTargets(text: string, tenantId: string): { targets: Target[]; rows: number } {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) throw new Error('The list is empty');
  const header = splitCsvLine(lines[0]);
  const col = (name: string) => {
    const i = header.indexOf(name);
    if (i === -1) throw new Error(`The list has no "${name}" column (expected the identity-roles-consistency CSV)`);
    return i;
  };
  const [t, u, s] = [col('tenantId'), col('userId'), col('schoolId')];
  const seen = new Map<string, Target>();
  lines.slice(1).forEach((line, n) => {
    const cells = splitCsvLine(line);
    if (cells[t] !== tenantId) throw new Error(`Refusing: list row ${n + 2} is for another tenant`);
    if (!cells[u] || !cells[s]) throw new Error(`Refusing: list row ${n + 2} has no userId or schoolId`);
    seen.set(`${cells[u]}|${cells[s]}`, { userId: cells[u], schoolId: cells[s] });
  });
  return { targets: [...seen.values()], rows: lines.length - 1 };
}

export interface RoleStore {
  load(target: Target): Promise<RoleAssignment | undefined>;
  write(target: Target, row: RoleAssignment, plan: Extract<GrantPlan, { outcome: 'repair' }>): Promise<void>;
}

export function dynamoRoleStore(doc: Pick<DynamoDBDocumentClient, 'send'>, table: string, tenantId: string): RoleStore {
  const key = (t: Target) => ({ tenantId, entityKey: `USER#${t.userId}#ROLE#${t.schoolId}` });
  return {
    async load(t) {
      return (await doc.send(new GetCommand({ TableName: table, Key: key(t), ConsistentRead: true }))).Item as RoleAssignment | undefined;
    },
    async write(t, row, plan) {
      const hasVersion = typeof row.version === 'number';
      await doc.send(new UpdateCommand({
        TableName: table,
        Key: key(t),
        UpdateExpression: 'SET grants = :g, #role = :role, #roles = :roles, gsi3sk = :gsi3sk, updatedAt = :at, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc',
        ConditionExpression: hasVersion ? 'isActive = :active AND #version = :v' : 'isActive = :active AND attribute_not_exists(#version)',
        ExpressionAttributeNames: { '#role': 'role', '#roles': 'roles', '#version': 'version' },
        ExpressionAttributeValues: {
          ':g': plan.grants, ':role': plan.role, ':roles': plan.roles, ':gsi3sk': GSIKeyBuilder.schoolUserRole(plan.role, t.userId),
          ':at': new Date().toISOString(), ':by': ACTOR, ':zero': 0, ':inc': 1, ':active': true, ...(hasVersion && { ':v': row.version }),
        },
      }));
    },
  };
}

export interface GrantRepairSummary {
  rows: number;
  repaired: number;
  unchanged: number;
  inactive: number;
  missing: number;
  noGrants: number;
  failed: number;
  grantsAdded: Record<string, number>;
}

/** One row at a time; a failure is counted and the run goes on. */
export async function runGrantRepair(targets: Target[], src: Sources, apply: boolean, store: RoleStore, now: Date = new Date()): Promise<GrantRepairSummary> {
  const sum: GrantRepairSummary = { rows: targets.length, repaired: 0, unchanged: 0, inactive: 0, missing: 0, noGrants: 0, failed: 0, grantsAdded: {} };
  for (const target of targets) {
    try {
      const row = await store.load(target);
      const plan = planGrantRepair(row, target, src, now);
      if (plan.outcome !== 'repair') {
        const counter = { missing: 'missing', inactive: 'inactive', unchanged: 'unchanged', 'no-grants': 'noGrants' } as const;
        sum[counter[plan.outcome]]++;
        continue;
      }
      const before = new Set(effectiveGrants(row!).map(keyOf));
      for (const g of plan.grants.filter((x) => !before.has(keyOf(x)))) sum.grantsAdded[`${g.role}/${g.source}`] = (sum.grantsAdded[`${g.role}/${g.source}`] ?? 0) + 1;
      if (apply) await store.write(target, row!, plan);
      sum.repaired++;
    } catch (e: unknown) {
      sum.failed++;
      console.error(`[role-grant-repair] write failed: ${(e as { name?: string })?.name ?? 'Error'}`);
    }
  }
  return sum;
}

/** Identifier-free lines, safe to paste into a PR. */
export function summarize(sum: GrantRepairSummary, apply: boolean): string[] {
  const lines = [
    `mode=${apply ? 'apply' : 'dry-run'} rows=${sum.rows}`,
    `${apply ? 'repaired' : 'to-repair'}=${sum.repaired} unchanged=${sum.unchanged} inactive-left=${sum.inactive} missing=${sum.missing} no-grants=${sum.noGrants} failed=${sum.failed}`,
  ];
  for (const [k, n] of Object.entries(sum.grantsAdded).sort()) lines.push(`grant-added ${k}=${n}`);
  return lines;
}

export function exitCode(sum: GrantRepairSummary, apply: boolean): number {
  if (sum.failed) return 1;
  return !apply && sum.repaired ? 2 : 0;
}

export function parseArgs(argv: string[]) {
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
  if (!list) throw new Error('Missing required arg: --list (the reviewed identity-roles-consistency CSV)');
  const apply = argv.includes('--apply');
  const confirm = get('--confirm');
  if (apply && !confirm) throw new Error('--apply needs --confirm <tenant name>');
  return {
    tenant, region, list, apply, confirm, production: argv.includes('--production'),
    identityTable: get('--identity-table') ?? 'edforge-identity-basic',
    academicsTable: get('--academics-table') ?? 'edforge-academics-basic',
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  assertCsvPathOutsideRepo(args.list, path.resolve(__dirname, '..', '..'));
  const { targets } = readTargets(fs.readFileSync(args.list, 'utf8'), args.tenant);
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }), { marshallOptions: { removeUndefinedValues: true } });
  const meta = await doc.send(new GetCommand({ TableName: args.identityTable, Key: { tenantId: args.tenant, entityKey: 'METADATA' } }));
  assertTenant(meta.Item as { name?: string; tenantTag?: string } | undefined, args);
  process.stderr.write(`[role-grant-repair] tag=${meta.Item?.tenantTag} mode=${args.apply ? 'apply' : 'dry-run'}\n`);
  const [staff, assignments, links, students] = await Promise.all([
    queryEntity<Sources['staff'][number]>(doc, args.identityTable, args.tenant, 'STAFF'),
    queryEntity<Sources['assignments'][number]>(doc, args.identityTable, args.tenant, 'STAFF_ASSIGNMENT'),
    queryEntity<Sources['links'][number]>(doc, args.academicsTable, args.tenant, 'GUARDIAN_LINK'),
    queryEntity<Sources['students'][number]>(doc, args.academicsTable, args.tenant, 'STUDENT'),
  ]);
  const sum = await runGrantRepair(targets, { staff, assignments, links, students }, args.apply, dynamoRoleStore(doc, args.identityTable, args.tenant));
  for (const line of summarize(sum, args.apply)) console.log(line);
  if (!args.apply && sum.repaired) process.stderr.write('[role-grant-repair] dry run — add --apply --confirm <tenant name> to repair\n');
  if (args.apply) process.stderr.write('[role-grant-repair] now run identity-roles-consistency.ts (both reports): the count should be 0\n');
  process.exit(exitCode(sum, args.apply));
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[role-grant-repair] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
