/// <reference types="node" />
/**
 * Platform Core IAM reconciliation (CORE-0.B09) — read-only.
 *
 * Counts the identity/academics drift the Platform Core audit found, so every
 * later sprint can show its repair took the count to zero.
 *
 *   R1  Cognito tenant-group member without a USER row, or USER row whose user
 *       is not in the tenant group (needs --user-pool-id)
 *   R2  USER status `pending` although the user has signed in (LC-10)
 *   R3  active role row for a user whose linked staff record has ended
 *       employment (LC-01)
 *   R4  STAFF.userId and USER.staffId disagree, or one user backs several
 *       staff records (DATA-07)
 *   R5  guardian portal links (GP-02, CORE-5.B17), split four ways:
 *       - flag without link: hasPortalAccess set, no linked userId
 *       - link without user: the linked userId has no USER row here and no
 *         Cognito user (with --user-pool-id) in any tenant
 *       - link to an other-tenant user: the linked userId is a Cognito user
 *         of another tenant (needs --user-pool-id)
 *       - user not Parent at the school: the linked user has no live role at
 *         the student's school that includes Parent
 *   R6  ended-employment staff whose login is still enabled — Cognito
 *       `Enabled` with --user-pool-id, otherwise the USER row's status
 *   R8  staff assignments (DATA-06, CORE-13.B04): an open embedded entry
 *       with no STAFF_ASSIGNMENT row at that school; an active row the
 *       embedded copy lacks; more than one active primary row; the staff's
 *       primarySchoolId not among its active rows
 *   R12 TenantAdmin accounts (count, how many are linked to staff, and by
 *       creation path — CORE-8.B12: self-heal (the row was made at the user's
 *       own first sign-in, as for the provisioned tenant admin), admin-created,
 *       system, or unknown)
 *
 * Usage (makes NO writes):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/core-iam-reconcile.ts \
 *     --identity-table edforge-identity-basic --academics-table edforge-academics-basic \
 *     --region <region> --tenant <tenantId> [--user-pool-id <id>] [--csv <path>]
 *
 * Counts go to stdout and carry no identifiers, so they can be pasted into a
 * PR. --csv writes one row per finding with opaque ids (tenant, user, staff,
 * student, guardian) — it refuses a path inside the repository. Exit 0 when
 * every count is zero, 2 when any finding exists, 1 on a runtime error.
 */

import * as fs from 'fs';
import * as path from 'path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  CognitoIdentityProviderClient,
  ListUsersCommand,
  ListUsersInGroupCommand,
  type UserType,
} from '@aws-sdk/client-cognito-identity-provider';

export const ENDED_EMPLOYMENT = new Set(['terminated', 'resigned', 'retired']);
const DISABLED_USER_STATUS = new Set(['inactive', 'suspended', 'locked']);

export interface UserRow {
  userId: string;
  globalRole?: string;
  status?: string;
  lastLoginAt?: string;
  staffId?: string;
  createdBy?: string;
}

/** CORE-8.B12 — how a USER row came to exist, from its `createdBy`. */
export function creationPath(u: Pick<UserRow, 'userId' | 'createdBy'>): 'self-heal' | 'admin-created' | 'system' | 'unknown' {
  if (!u.createdBy) return 'unknown';
  if (u.createdBy === u.userId) return 'self-heal';
  if (u.createdBy === 'SYSTEM' || u.createdBy.startsWith('system:')) return 'system';
  return 'admin-created';
}
export interface RoleRow {
  userId: string;
  schoolId: string;
  role?: string;
  roles?: string[];
  isActive?: boolean;
  expiresAt?: string;
}
export interface StaffRow {
  staffId: string;
  userId?: string;
  employmentStatus?: string;
  primarySchoolId?: string;
  schoolAssignments?: Array<{ schoolId: string; endDate?: string; isPrimary?: boolean }>;
}
export interface AssignmentRow {
  staffId: string;
  schoolId: string;
  assignmentStatus?: string;
  isPrimary?: boolean;
}
export interface GuardianRow {
  guardianId?: string;
  hasPortalAccess?: boolean;
  userId?: string;
}
export interface StudentRow {
  studentId: string;
  primarySchoolId?: string;
  guardians?: GuardianRow[];
}
export interface CognitoMember {
  sub: string;
  enabled: boolean;
}

export interface ReconcileInput {
  tenantId: string;
  users: UserRow[];
  roles: RoleRow[];
  staff: StaffRow[];
  students: StudentRow[];
  /** STAFF_ASSIGNMENT rows; undefined when they were not loaded (R8 is skipped). */
  assignments?: AssignmentRow[];
  /** Members of the tenant's Cognito group; undefined when the pool was not read. */
  cognitoMembers?: CognitoMember[];
  /**
   * Guardian-linked user ids with no USER row in this tenant, looked up in the
   * Cognito pool: the user's `custom:tenantId`, or null when the pool has no
   * such user. Undefined when the pool was not read.
   */
  linkedUsersInPool?: Record<string, string | null>;
  now?: Date;
}

export type FindingCode =
  | 'R1_GROUP_MEMBER_WITHOUT_USER'
  | 'R1_USER_NOT_IN_GROUP'
  | 'R2_PENDING_AFTER_SIGN_IN'
  | 'R3_ACTIVE_ROLE_ENDED_STAFF'
  | 'R4_STAFF_USER_LINK_MISMATCH'
  | 'R4_USER_BACKS_MULTIPLE_STAFF'
  | 'R5_PORTAL_FLAG_WITHOUT_LINK'
  | 'R5_LINK_WITHOUT_USER'
  | 'R5_LINK_TO_OTHER_TENANT_USER'
  | 'R5_USER_NOT_PARENT_AT_SCHOOL'
  | 'R6_ENDED_STAFF_LOGIN_ENABLED'
  | 'R8_ASSIGN_EMBEDDED_ONLY'
  | 'R8_ASSIGN_ROW_ONLY'
  | 'R8_MULTI_PRIMARY'
  | 'R8_PRIMARY_NOT_ASSIGNED'
  | 'R12_TENANT_ADMIN';

export const INFORMATIONAL: ReadonlySet<FindingCode> = new Set(['R12_TENANT_ADMIN']);

/** Every check, in report order (CORE-10.B05 publishes one metric per code). */
export const FINDING_CODES: readonly FindingCode[] = [
  'R1_GROUP_MEMBER_WITHOUT_USER', 'R1_USER_NOT_IN_GROUP', 'R2_PENDING_AFTER_SIGN_IN', 'R3_ACTIVE_ROLE_ENDED_STAFF',
  'R4_STAFF_USER_LINK_MISMATCH', 'R4_USER_BACKS_MULTIPLE_STAFF', 'R5_PORTAL_FLAG_WITHOUT_LINK',
  'R5_LINK_WITHOUT_USER', 'R5_LINK_TO_OTHER_TENANT_USER', 'R5_USER_NOT_PARENT_AT_SCHOOL',
  'R6_ENDED_STAFF_LOGIN_ENABLED', 'R8_ASSIGN_EMBEDDED_ONLY', 'R8_ASSIGN_ROW_ONLY', 'R8_MULTI_PRIMARY', 'R8_PRIMARY_NOT_ASSIGNED',
  'R12_TENANT_ADMIN',
];

export interface Finding {
  code: FindingCode;
  tenantId: string;
  userId?: string;
  staffId?: string;
  studentId?: string;
  guardianId?: string;
  schoolId?: string;
  detail?: string;
  /** R12 only: how the TenantAdmin's row was created (CORE-8.B12). */
  creationPath?: string;
}

export interface ReconcileResult {
  findings: Finding[];
  counts: Record<string, number>;
  skipped: string[];
}

function roleIsLive(r: RoleRow, now: Date): boolean {
  if (r.isActive === false) return false;
  if (r.expiresAt && new Date(r.expiresAt).getTime() <= now.getTime()) return false;
  return true;
}

/** Pure: every check over already-loaded rows. */
export function reconcile(input: ReconcileInput): ReconcileResult {
  const { tenantId } = input;
  const now = input.now ?? new Date();
  const findings: Finding[] = [];
  const skipped: string[] = [];
  const usersById = new Map(input.users.map((u) => [u.userId, u]));
  const staffById = new Map(input.staff.map((s) => [s.staffId, s]));

  // R1
  if (input.cognitoMembers) {
    const members = new Map(input.cognitoMembers.map((m) => [m.sub, m]));
    for (const m of input.cognitoMembers) {
      if (!usersById.has(m.sub)) findings.push({ code: 'R1_GROUP_MEMBER_WITHOUT_USER', tenantId, userId: m.sub });
    }
    for (const u of input.users) {
      if (!members.has(u.userId)) findings.push({ code: 'R1_USER_NOT_IN_GROUP', tenantId, userId: u.userId });
    }
  } else {
    skipped.push('R1 (no --user-pool-id)');
  }

  // R2
  for (const u of input.users) {
    if (u.status === 'pending' && u.lastLoginAt) {
      findings.push({ code: 'R2_PENDING_AFTER_SIGN_IN', tenantId, userId: u.userId });
    }
  }

  // R3 + R6
  const endedStaffByUser = new Map<string, StaffRow>();
  for (const s of input.staff) {
    if (s.userId && s.employmentStatus && ENDED_EMPLOYMENT.has(s.employmentStatus)) endedStaffByUser.set(s.userId, s);
  }
  for (const r of input.roles) {
    const s = endedStaffByUser.get(r.userId);
    if (s && roleIsLive(r, now)) {
      findings.push({ code: 'R3_ACTIVE_ROLE_ENDED_STAFF', tenantId, userId: r.userId, staffId: s.staffId, schoolId: r.schoolId, detail: r.role });
    }
  }
  const cognitoBySub = input.cognitoMembers ? new Map(input.cognitoMembers.map((m) => [m.sub, m])) : undefined;
  for (const [userId, s] of endedStaffByUser) {
    let enabled: boolean;
    let source: string;
    if (cognitoBySub?.has(userId)) {
      enabled = cognitoBySub.get(userId)!.enabled;
      source = 'cognito';
    } else {
      const u = usersById.get(userId);
      enabled = !!u && !DISABLED_USER_STATUS.has(u.status ?? '');
      source = 'user-row';
    }
    if (enabled) findings.push({ code: 'R6_ENDED_STAFF_LOGIN_ENABLED', tenantId, userId, staffId: s.staffId, detail: source });
  }

  // R4
  const staffByUser = new Map<string, StaffRow[]>();
  for (const s of input.staff) {
    if (!s.userId) continue;
    staffByUser.set(s.userId, [...(staffByUser.get(s.userId) ?? []), s]);
    const u = usersById.get(s.userId);
    if (!u) findings.push({ code: 'R4_STAFF_USER_LINK_MISMATCH', tenantId, staffId: s.staffId, userId: s.userId, detail: 'staff→missing user' });
    else if (u.staffId && u.staffId !== s.staffId) findings.push({ code: 'R4_STAFF_USER_LINK_MISMATCH', tenantId, staffId: s.staffId, userId: s.userId, detail: 'user points at another staff' });
  }
  for (const u of input.users) {
    if (!u.staffId) continue;
    const s = staffById.get(u.staffId);
    if (!s) findings.push({ code: 'R4_STAFF_USER_LINK_MISMATCH', tenantId, userId: u.userId, staffId: u.staffId, detail: 'user→missing staff' });
    else if (s.userId !== u.userId) findings.push({ code: 'R4_STAFF_USER_LINK_MISMATCH', tenantId, userId: u.userId, staffId: u.staffId, detail: 'staff points at another user' });
  }
  for (const [userId, list] of staffByUser) {
    if (list.length > 1) findings.push({ code: 'R4_USER_BACKS_MULTIPLE_STAFF', tenantId, userId, detail: String(list.length) });
  }

  // R5
  const liveRole = new Map(input.roles.filter((r) => roleIsLive(r, now)).map((r) => [`${r.userId}|${r.schoolId}`, r]));
  const heldRoles = (r: RoleRow) => (Array.isArray(r.roles) && r.role && r.roles.includes(r.role) ? r.roles : r.role ? [r.role] : []);
  const unknownLinks = input.students.some((st) => (st.guardians ?? []).some((g) => g.userId && !usersById.has(g.userId)));
  if (unknownLinks && !input.linkedUsersInPool) skipped.push('R5 other-tenant split (no --user-pool-id): such links count as R5_LINK_WITHOUT_USER');
  for (const st of input.students) {
    for (const g of st.guardians ?? []) {
      const at = { tenantId, studentId: st.studentId, guardianId: g.guardianId };
      if (!g.userId) {
        if (g.hasPortalAccess) findings.push({ code: 'R5_PORTAL_FLAG_WITHOUT_LINK', ...at });
        continue;
      }
      if (!usersById.has(g.userId)) {
        const poolTenant = input.linkedUsersInPool?.[g.userId];
        const other = typeof poolTenant === 'string' && poolTenant !== tenantId;
        findings.push({ code: other ? 'R5_LINK_TO_OTHER_TENANT_USER' : 'R5_LINK_WITHOUT_USER', ...at, userId: g.userId });
        continue;
      }
      const role = st.primarySchoolId ? liveRole.get(`${g.userId}|${st.primarySchoolId}`) : undefined;
      if (!role || !heldRoles(role).includes('Parent')) {
        findings.push({ code: 'R5_USER_NOT_PARENT_AT_SCHOOL', ...at, userId: g.userId, schoolId: st.primarySchoolId, detail: role ? heldRoles(role).join('+') : 'no live role' });
      }
    }
  }

  // R8
  if (input.assignments) {
    const rowsByStaff = new Map<string, AssignmentRow[]>();
    for (const a of input.assignments) rowsByStaff.set(a.staffId, [...(rowsByStaff.get(a.staffId) ?? []), a]);
    for (const s of input.staff) {
      const rows = rowsByStaff.get(s.staffId) ?? [];
      const active = rows.filter((a) => a.assignmentStatus === 'active');
      const activeSchools = new Set(active.map((a) => a.schoolId));
      const rowSchools = new Set(rows.map((a) => a.schoolId));
      const open = (s.schoolAssignments ?? []).filter((e) => !e.endDate);
      const openSchools = new Set(open.map((e) => e.schoolId));
      for (const e of open) {
        if (!rowSchools.has(e.schoolId)) findings.push({ code: 'R8_ASSIGN_EMBEDDED_ONLY', tenantId, staffId: s.staffId, schoolId: e.schoolId });
      }
      for (const a of active) {
        if (!openSchools.has(a.schoolId)) findings.push({ code: 'R8_ASSIGN_ROW_ONLY', tenantId, staffId: s.staffId, schoolId: a.schoolId });
      }
      const primaries = active.filter((a) => a.isPrimary);
      if (primaries.length > 1) findings.push({ code: 'R8_MULTI_PRIMARY', tenantId, staffId: s.staffId, detail: String(primaries.length) });
      if (active.length && s.primarySchoolId && !activeSchools.has(s.primarySchoolId)) {
        findings.push({ code: 'R8_PRIMARY_NOT_ASSIGNED', tenantId, staffId: s.staffId, schoolId: s.primarySchoolId });
      }
    }
  } else {
    skipped.push('R8 (assignment rows not loaded)');
  }

  // R12
  for (const u of input.users) {
    if (u.globalRole === 'TenantAdmin') {
      findings.push({
        code: 'R12_TENANT_ADMIN', tenantId, userId: u.userId, creationPath: creationPath(u),
        detail: `${u.staffId ? 'staff-linked' : 'no-staff'};${u.lastLoginAt ? 'signed-in' : 'never-signed-in'};${u.status ?? 'unknown'}`,
      });
    }
  }

  const counts: Record<string, number> = {};
  for (const f of findings) counts[f.code] = (counts[f.code] ?? 0) + 1;
  return { findings, counts, skipped };
}

/** Identifier-free summary lines, safe to paste into a PR. */
export function summarize(res: ReconcileResult): string[] {
  const lines = FINDING_CODES.map((c) => `${c}=${res.counts[c] ?? 0}${INFORMATIONAL.has(c) ? ' (informational)' : ''}`);
  const r12 = res.findings.filter((f) => f.code === 'R12_TENANT_ADMIN');
  if (r12.length) {
    const by: Record<string, number> = {};
    for (const f of r12) by[f.detail ?? ''] = (by[f.detail ?? ''] ?? 0) + 1;
    for (const [k, n] of Object.entries(by).sort()) lines.push(`  R12 ${k}=${n}`);
    const byPath: Record<string, number> = {};
    for (const f of r12) byPath[f.creationPath ?? 'unknown'] = (byPath[f.creationPath ?? 'unknown'] ?? 0) + 1;
    for (const [k, n] of Object.entries(byPath).sort()) lines.push(`  R12 path ${k}=${n}`);
  }
  for (const s of res.skipped) lines.push(`skipped: ${s}`);
  return lines;
}

export function csvRow(values: (string | undefined)[]): string {
  return values.map((v) => {
    const s = v ?? '';
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',');
}
export const CSV_HEADER = ['code', 'tenantId', 'userId', 'staffId', 'studentId', 'guardianId', 'schoolId', 'detail'];
export function findingToCsv(f: Finding): string {
  return csvRow([f.code, f.tenantId, f.userId, f.staffId, f.studentId, f.guardianId, f.schoolId, f.detail]);
}

export function hasFindings(res: ReconcileResult): boolean {
  return res.findings.some((f) => !INFORMATIONAL.has(f.code));
}

/** Refuse to write identifiers into the repository. */
export function assertCsvPathOutsideRepo(csvPath: string, repoRoot: string): void {
  const abs = path.resolve(csvPath);
  const root = path.resolve(repoRoot);
  if (abs === root || abs.startsWith(root + path.sep)) {
    throw new Error(`--csv must be outside the repository (got ${csvPath}); use \${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}`);
  }
}

export interface Args {
  identityTable: string;
  academicsTable: string;
  region: string;
  tenant: string;
  userPoolId?: string;
  csv?: string;
}

export function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const identityTable = get('--identity-table');
  const academicsTable = get('--academics-table');
  const region = get('--region');
  const tenant = get('--tenant');
  if (!identityTable) throw new Error('Missing required arg: --identity-table');
  if (!academicsTable) throw new Error('Missing required arg: --academics-table');
  if (!region) throw new Error('Missing required arg: --region');
  if (!tenant) throw new Error('Missing required arg: --tenant (one tenant per run)');
  return { identityTable, academicsTable, region, tenant, userPoolId: get('--user-pool-id'), csv: get('--csv') };
}

export async function queryEntity<T>(doc: DynamoDBDocumentClient, table: string, tenantId: string, entityType: string): Promise<T[]> {
  const out: T[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'tenantId = :tenant',
      FilterExpression: 'entityType = :t',
      ExpressionAttributeValues: { ':tenant': tenantId, ':t': entityType },
      ExclusiveStartKey: startKey,
    }));
    out.push(...((page.Items ?? []) as T[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return out;
}

export function cognitoMember(u: UserType): CognitoMember | undefined {
  // A user moved into a tenant's own pool (#1785) has a new sub; its stable id is the old one.
  const sub = u.Attributes?.find((a) => a.Name === 'custom:edforgeUserId')?.Value || u.Attributes?.find((a) => a.Name === 'sub')?.Value || u.Username;
  return sub ? { sub, enabled: u.Enabled !== false } : undefined;
}

export async function loadCognitoMembers(client: CognitoIdentityProviderClient, userPoolId: string, groupName: string): Promise<CognitoMember[]> {
  const out: CognitoMember[] = [];
  let token: string | undefined;
  do {
    const page = await client.send(new ListUsersInGroupCommand({ UserPoolId: userPoolId, GroupName: groupName, NextToken: token }));
    for (const u of page.Users ?? []) {
      const m = cognitoMember(u);
      if (m) out.push(m);
    }
    token = page.NextToken;
  } while (token);
  return out;
}

/** The guardian-linked user ids with no USER row in this tenant. */
export function linkedUserIdsOutsideTenant(students: StudentRow[], users: UserRow[]): string[] {
  const known = new Set(users.map((u) => u.userId));
  return [...new Set(students.flatMap((s) => (s.guardians ?? []).map((g) => g.userId)).filter((id): id is string => !!id && !known.has(id)))];
}

/** Each id's Cognito `custom:tenantId`, or null when the pool has no user with that sub. */
export async function lookUpInPool(client: CognitoIdentityProviderClient, userPoolId: string, subs: string[]): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const sub of subs) {
    if (!/^[A-Za-z0-9-]+$/.test(sub)) { out[sub] = null; continue; }
    const page = await client.send(new ListUsersCommand({ UserPoolId: userPoolId, Filter: `sub = "${sub}"`, Limit: 1 }));
    const user = page.Users?.[0];
    out[sub] = user ? user.Attributes?.find((a) => a.Name === 'custom:tenantId')?.Value ?? '' : null;
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.csv) assertCsvPathOutsideRepo(args.csv, path.resolve(__dirname, '..', '..'));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  process.stderr.write(`[core-iam-reconcile] region=${args.region} cognito=${args.userPoolId ? 'yes' : 'no'}\n`);
  const [users, roles, staff, students, assignments] = await Promise.all([
    queryEntity<UserRow>(doc, args.identityTable, args.tenant, 'USER'),
    queryEntity<RoleRow>(doc, args.identityTable, args.tenant, 'ROLE_ASSIGNMENT'),
    queryEntity<StaffRow>(doc, args.identityTable, args.tenant, 'STAFF'),
    queryEntity<StudentRow>(doc, args.academicsTable, args.tenant, 'STUDENT'),
    queryEntity<AssignmentRow>(doc, args.identityTable, args.tenant, 'STAFF_ASSIGNMENT'),
  ]);
  const cognito = args.userPoolId ? new CognitoIdentityProviderClient({ region: args.region }) : undefined;
  const cognitoMembers = cognito ? await loadCognitoMembers(cognito, args.userPoolId!, args.tenant) : undefined;
  const linkedUsersInPool = cognito ? await lookUpInPool(cognito, args.userPoolId!, linkedUserIdsOutsideTenant(students, users)) : undefined;
  const res = reconcile({ tenantId: args.tenant, users, roles, staff, students, assignments, cognitoMembers, linkedUsersInPool });
  process.stderr.write(`[core-iam-reconcile] loaded users=${users.length} roles=${roles.length} staff=${staff.length} students=${students.length}\n`);
  for (const line of summarize(res)) console.log(line);
  if (args.csv) {
    fs.mkdirSync(path.dirname(path.resolve(args.csv)), { recursive: true });
    fs.writeFileSync(args.csv, [csvRow(CSV_HEADER), ...res.findings.map(findingToCsv)].join('\n') + '\n', { mode: 0o600 });
    process.stderr.write(`[core-iam-reconcile] wrote ${res.findings.length} rows to the --csv path\n`);
  }
  process.exit(hasFindings(res) ? 2 : 0);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[core-iam-reconcile] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
