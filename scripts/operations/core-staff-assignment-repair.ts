/// <reference types="node" />
/**
 * CORE-13.B04 (DATA-06; R8) — repair staff whose school assignments drifted
 * between the embedded `schoolAssignments` and the STAFF_ASSIGNMENT rows.
 *
 * Works from an owner-reviewed list: the --csv that core-iam-reconcile.ts
 * writes, with the rows the owner does not want repaired deleted. Only R8 rows
 * are read. For each staff member, from its staff row and its assignment rows:
 *   - an open embedded entry for a school with no row gets a row (active);
 *   - the primary is settled: the active row at `primarySchoolId`, else the
 *     only active primary row. Other active rows lose `isPrimary`, the primary
 *     marker names the kept row, and `primarySchoolId` follows it. With no
 *     such row the staff member is left for review (counted, not changed);
 *   - the embedded list is rewritten from the rows.
 * Roles are not touched: R3/R5 and the 6.B10 repair own them.
 *
 * Usage (DRY RUN by default — counts of what would change, no writes):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/core-staff-assignment-repair.ts \
 *     --tenant <tenantId> --region <region> --list <reviewed csv> \
 *     [--identity-table edforge-identity-basic] [--apply --confirm <tenant name> [--production]]
 *
 * Guards (as core-staff-lifecycle-repair.ts): a METADATA row with a tenantTag;
 * `--apply` needs `--confirm` with the tenant name exactly; a production tenant
 * also needs `--production`; the list is outside the repository and every row
 * names --tenant. Idempotent: a second run finds nothing to change.
 *
 * Output is counts only. Afterwards, run core-iam-reconcile.ts: R8 should be
 * 0. Exit 0 done or nothing to repair, 2 dry run with changes, 1 an error.
 */

import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { assertCsvPathOutsideRepo } from './core-iam-reconcile';
import { assertTenant, parseArgs as parseRepairArgs, readReviewedList, type ReviewedList } from './core-staff-lifecycle-repair';
import {
  createStaffAssignmentEntity,
  embeddedAssignment,
  primaryMarkerKey,
  type StaffAssignment,
} from '../../server/application/microservices/identity/src/common/entities/staff-assignment.entity';
import { StaffKeyBuilder, type StaffSchoolAssignment } from '../../server/application/microservices/identity/src/common/entities/staff.entity';

export const R8_CODES: ReadonlySet<string> = new Set(['R8_ASSIGN_EMBEDDED_ONLY', 'R8_ASSIGN_ROW_ONLY', 'R8_MULTI_PRIMARY', 'R8_PRIMARY_NOT_ASSIGNED']);
const ACTOR = 'system:assignment-repair';

export interface StaffState {
  staff: {
    staffId: string;
    firstName?: string;
    lastSurname?: string;
    primarySchoolId?: string;
    schoolAssignments?: StaffSchoolAssignment[];
  };
  rows: StaffAssignment[];
  markerAssignmentId?: string;
}

export type RepairAction =
  | { kind: 'create-row'; row: StaffAssignment }
  | { kind: 'set-primary'; assignmentId: string; isPrimary: boolean }
  | { kind: 'set-marker'; assignmentId: string }
  | { kind: 'set-primary-school'; schoolId: string }
  | { kind: 'refresh-embedded'; assignments: StaffSchoolAssignment[] };

export interface RepairPlan {
  actions: RepairAction[];
  review?: 'primary-ambiguous';
}

// DynamoDB returns map keys sorted, so compare with sorted keys or a converged row re-plans forever.
const canonical = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canonical)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]))
      : v;
const sameJson = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/** Pure: what one staff member needs. Empty when its rows and embedded copy already agree. */
export function planRepair(tenantId: string, state: StaffState, now: Date = new Date(), newId: () => string = randomUUID): RepairPlan {
  const at = now.toISOString();
  const actions: RepairAction[] = [];
  const rows = state.rows.map((r) => ({ ...r }));
  const rowSchools = new Set(rows.map((r) => r.schoolId));

  for (const e of (state.staff.schoolAssignments ?? []).filter((a) => !a.endDate && !rowSchools.has(a.schoolId))) {
    const row = createStaffAssignmentEntity(tenantId, newId(), {
      staffId: state.staff.staffId, schoolId: e.schoolId, role: e.role, isPrimary: false, beginDate: e.beginDate,
      ...(e.departmentId && { departmentId: e.departmentId }), ...(e.departmentName && { departmentName: e.departmentName }),
      ...(e.positionTitle && { positionTitle: e.positionTitle }), ...(e.fullTimeEquivalency !== undefined && { fullTimeEquivalency: e.fullTimeEquivalency }),
      ...(e.schoolName && { schoolName: e.schoolName }),
      staffName: [state.staff.firstName, state.staff.lastSurname].filter(Boolean).join(' ') || undefined,
      assignmentStatus: 'active', createdAt: at, createdBy: ACTOR, updatedAt: at, updatedBy: ACTOR, version: 1,
    });
    rows.push(row);
    actions.push({ kind: 'create-row', row });
  }

  let review: RepairPlan['review'];
  const active = rows.filter((r) => r.assignmentStatus === 'active');
  if (active.length) {
    const primaries = active.filter((r) => r.isPrimary);
    const atPrimarySchool = active.filter((r) => r.schoolId === state.staff.primarySchoolId);
    const target = atPrimarySchool.find((r) => r.isPrimary) ?? atPrimarySchool[0] ?? (primaries.length === 1 ? primaries[0] : undefined);
    if (!target) {
      review = 'primary-ambiguous';
    } else {
      for (const r of active) {
        const want = r.id === target.id;
        if (!!r.isPrimary === want) continue;
        r.isPrimary = want;
        const created = actions.find((a) => a.kind === 'create-row' && a.row.id === r.id) as Extract<RepairAction, { kind: 'create-row' }> | undefined;
        if (created) created.row.isPrimary = want;
        else actions.push({ kind: 'set-primary', assignmentId: r.id, isPrimary: want });
      }
      if (state.markerAssignmentId !== target.id) actions.push({ kind: 'set-marker', assignmentId: target.id });
      if (state.staff.primarySchoolId !== target.schoolId) actions.push({ kind: 'set-primary-school', schoolId: target.schoolId });
    }
  }

  const derived = rows.map(embeddedAssignment);
  const sortKey = (a: StaffSchoolAssignment) => `${a.schoolId}|${a.beginDate}|${a.endDate ?? ''}`;
  const sorted = (list: StaffSchoolAssignment[]) => [...list].sort((x, y) => sortKey(x).localeCompare(sortKey(y)));
  if (!sameJson(sorted(derived), sorted(state.staff.schoolAssignments ?? []))) actions.push({ kind: 'refresh-embedded', assignments: derived });
  return { actions, ...(review && { review }) };
}

export interface Store {
  load(staffId: string): Promise<StaffState | undefined>;
  apply(staffId: string, actions: RepairAction[]): Promise<void>;
}

export function dynamoStore(doc: Pick<DynamoDBDocumentClient, 'send'>, table: string, tenantId: string): Store {
  return {
    async load(staffId) {
      const staff = (await doc.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: `STAFF#${staffId}` }, ConsistentRead: true }))).Item;
      if (!staff) return undefined;
      const rows: StaffAssignment[] = [];
      let startKey: Record<string, unknown> | undefined;
      do {
        const page = await doc.send(new QueryCommand({
          TableName: table,
          KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
          FilterExpression: 'entityType = :e',
          ExpressionAttributeValues: { ':t': tenantId, ':p': `STAFF#${staffId}#ASSIGN#`, ':e': 'STAFF_ASSIGNMENT' },
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }));
        rows.push(...((page.Items ?? []) as StaffAssignment[]));
        startKey = page.LastEvaluatedKey;
      } while (startKey);
      const marker = (await doc.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: primaryMarkerKey(staffId) }, ConsistentRead: true }))).Item;
      return { staff: staff as StaffState['staff'], rows, markerAssignmentId: marker?.assignmentId as string | undefined };
    },
    async apply(staffId, actions) {
      const at = new Date().toISOString();
      const staffKey = { tenantId, entityKey: StaffKeyBuilder.staff(staffId) };
      for (const a of actions) {
        if (a.kind === 'create-row') {
          await doc.send(new PutCommand({ TableName: table, Item: a.row, ConditionExpression: 'attribute_not_exists(entityKey)' }));
        } else if (a.kind === 'set-primary') {
          await doc.send(new UpdateCommand({
            TableName: table, Key: { tenantId, entityKey: `STAFF#${staffId}#ASSIGN#${a.assignmentId}` },
            UpdateExpression: 'SET isPrimary = :p, updatedAt = :at, updatedBy = :by', ConditionExpression: 'attribute_exists(entityKey)',
            ExpressionAttributeValues: { ':p': a.isPrimary, ':at': at, ':by': ACTOR },
          }));
        } else if (a.kind === 'set-marker') {
          await doc.send(new PutCommand({ TableName: table, Item: {
            tenantId, entityKey: primaryMarkerKey(staffId), entityType: 'STAFF_PRIMARY_ASSIGNMENT', staffId, assignmentId: a.assignmentId, createdAt: at,
          } }));
        } else if (a.kind === 'set-primary-school') {
          await doc.send(new UpdateCommand({
            TableName: table, Key: staffKey,
            UpdateExpression: 'SET primarySchoolId = :s, gsi1pk = :g, updatedAt = :at', ConditionExpression: 'attribute_exists(entityKey)',
            ExpressionAttributeValues: { ':s': a.schoolId, ':g': StaffKeyBuilder.schoolLookup(tenantId, a.schoolId), ':at': at },
          }));
        } else {
          await doc.send(new UpdateCommand({
            TableName: table, Key: staffKey,
            UpdateExpression: 'SET schoolAssignments = :a, updatedAt = :at', ConditionExpression: 'attribute_exists(entityKey)',
            ExpressionAttributeValues: { ':a': a.assignments, ':at': at },
          }));
        }
      }
    },
  };
}

export interface RepairSummary {
  staff: number;
  changed: number;
  unchanged: number;
  missing: number;
  review: number;
  failed: number;
  actions: Record<string, number>;
}

/** One staff member at a time; a failure is counted and the run goes on. */
export async function runRepair(tenantId: string, staffIds: string[], apply: boolean, store: Store, now: Date = new Date()): Promise<RepairSummary> {
  const sum: RepairSummary = { staff: staffIds.length, changed: 0, unchanged: 0, missing: 0, review: 0, failed: 0, actions: {} };
  for (const staffId of staffIds) {
    try {
      const state = await store.load(staffId);
      if (!state) { sum.missing++; continue; }
      const plan = planRepair(tenantId, state, now);
      if (plan.review) sum.review++;
      if (!plan.actions.length) { if (!plan.review) sum.unchanged++; continue; }
      for (const a of plan.actions) sum.actions[a.kind] = (sum.actions[a.kind] ?? 0) + 1;
      if (apply) await store.apply(staffId, plan.actions);
      sum.changed++;
    } catch {
      sum.failed++;
    }
  }
  return sum;
}

/** Identifier-free lines, safe to paste into a PR. */
export function summarize(sum: RepairSummary, list: ReviewedList, apply: boolean): string[] {
  const lines = [
    `mode=${apply ? 'apply' : 'dry-run'} list-rows=${list.rows} ignored-rows=${list.ignored} staff=${sum.staff}`,
    `${apply ? 'changed' : 'to-change'}=${sum.changed} unchanged=${sum.unchanged} review=${sum.review} missing=${sum.missing} failed=${sum.failed}`,
  ];
  for (const [kind, n] of Object.entries(sum.actions).sort()) lines.push(`action ${kind}=${n}`);
  return lines;
}

export function exitCode(sum: RepairSummary, apply: boolean): number {
  if (sum.failed) return 1;
  return !apply && sum.changed ? 2 : 0;
}

async function main(): Promise<void> {
  const args = parseRepairArgs(process.argv.slice(2));
  assertCsvPathOutsideRepo(args.list, path.resolve(__dirname, '..', '..'));
  const list = readReviewedList(fs.readFileSync(args.list, 'utf8'), args.tenant, R8_CODES);
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }), { marshallOptions: { removeUndefinedValues: true } });
  const meta = await doc.send(new GetCommand({ TableName: args.identityTable, Key: { tenantId: args.tenant, entityKey: 'METADATA' } }));
  assertTenant(meta.Item as { name?: string; tenantTag?: string } | undefined, args);
  process.stderr.write(`[staff-assignment-repair] tag=${meta.Item?.tenantTag} mode=${args.apply ? 'apply' : 'dry-run'}\n`);
  const sum = await runRepair(args.tenant, list.staffIds, args.apply, dynamoStore(doc, args.identityTable, args.tenant));
  for (const line of summarize(sum, list, args.apply)) console.log(line);
  if (!args.apply && sum.changed) process.stderr.write('[staff-assignment-repair] dry run — add --apply --confirm <tenant name> to repair\n');
  if (args.apply) process.stderr.write('[staff-assignment-repair] now run core-iam-reconcile.ts: R8 should be 0\n');
  process.exit(exitCode(sum, args.apply));
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[staff-assignment-repair] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
