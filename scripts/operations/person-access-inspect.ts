/// <reference types="node" />
/**
 * Read-only inspection of one school account's people, logins and access.
 *
 * Adds to person-records-compare: staff with no login, parent records against
 * logins, school roles that should not be there, and access left on after a
 * login or a job ended. It only queries DynamoDB and lists Cognito users; any
 * other AWS call is refused before it leaves the machine.
 *
 * The screen shows counts only. The detailed list (record ids, names and
 * emails) goes to a new file readable by its owner alone.
 *
 * Usage (one school per run; run.sh asks before the pilot school):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/person-access-inspect.ts --tenant <id> --region <region> --label <test|pilot> --out <dir> \
 *     [--table <academics>] [--identity-table <identity>]
 *
 * Exit 0 done, 1 error.
 */

import * as fs from 'fs';
import * as path from 'path';
import { CognitoIdentityProviderClient, ListUsersCommand, type UserType } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import type { RoleAssignment } from '../../server/application/microservices/identity/src/common/entities/role-assignment.entity';
import { effectiveGrants, STAFF_SCHOOL_ROLES } from '../../server/application/microservices/identity/src/common/entities/role-assignment.entity';
import type { StaffAssignment } from '../../server/application/microservices/identity/src/common/entities/staff-assignment.entity';
import type { Staff } from '../../server/application/microservices/identity/src/common/entities/staff.entity';
import type { User } from '../../server/application/microservices/identity/src/common/entities/user.entity';
import { queryAll } from './academics-edfi-contacts-backfill';
import { comparePersonRows, loadPersonRows, type PersonRows } from './person-records-compare';

const READS = new Set(['GetCommand', 'QueryCommand', 'ListUsersCommand']);

/** Refuses every command but the reads above, before it is signed or sent. */
export function readOnly<C extends { send: (...args: never[]) => unknown }>(client: C): C {
  const send = (client.send as (...args: unknown[]) => unknown).bind(client);
  return {
    send: (command: { constructor: { name: string } }, ...rest: unknown[]) => {
      if (!READS.has(command.constructor.name)) throw new Error(`Refused: ${command.constructor.name} is not a read`);
      return send(command, ...rest);
    },
  } as unknown as C;
}

export interface Account {
  username: string;
  sub: string;
  email: string;
  enabled: boolean;
  role: string;
}

export interface AccessRows extends PersonRows {
  roles: RoleAssignment[];
  assignments: StaffAssignment[];
  accounts: Account[];
}

export interface AccessFinding {
  kind: string;
  /** A maybe-the-same-person match for someone to check, not proof. */
  possible?: true;
  staffId?: string;
  otherStaffId?: string;
  userId?: string;
  otherUserId?: string;
  contactId?: string;
  studentId?: string;
  guardianId?: string;
  familyId?: string;
  schoolId?: string;
  fields?: string[];
}

const OFF = new Set(['inactive', 'suspended', 'locked']);
const ENDED_JOB = new Set(['terminated', 'retired', 'resigned']);
const lower = (v?: string) => (v ?? '').trim().toLowerCase();
const digits = (v?: string) => {
  const d = (v ?? '').replace(/\D/g, '');
  return d.length >= 7 ? d.slice(-10) : '';
};
const fullName = (first?: string, last?: string) =>
  first?.trim() && last?.trim() ? `${first} ${last}`.trim().replace(/\s+/g, ' ').toLowerCase() : '';

export function inspectAccess(rows: AccessRows, now = new Date()): { findings: AccessFinding[]; totals: Record<string, number> } {
  const today = now.toISOString().slice(0, 10);
  const findings: AccessFinding[] = comparePersonRows(rows).map((f) => (f.kind.startsWith('possible-') || f.kind === 'unjoined-staff-and-login' ? { ...f, possible: true } : f));

  const users = new Map(rows.users.map((u) => [u.userId, u]));
  const staffByUser = new Map<string, Staff[]>();
  for (const s of rows.staff) if (s.userId) staffByUser.set(s.userId, [...(staffByUser.get(s.userId) ?? []), s]);
  const staffById = new Map(rows.staff.map((s) => [s.staffId, s]));
  const jobEnded = (s: Staff) => ENDED_JOB.has(s.employmentStatus) || !!s.archivedAt;

  const accountOf = new Map<string, Account>();
  for (const a of rows.accounts) {
    const user = rows.users.find((u) => u.cognitoUsername === a.username) ?? rows.users.find((u) => (u.cognitoSub ?? u.userId) === a.sub);
    if (!user) {
      findings.push({ kind: 'sign-in-account-without-login-record', userId: a.sub, fields: a.enabled ? ['can-sign-in'] : [] });
      continue;
    }
    accountOf.set(user.userId, a);
  }
  const canSignIn = (u: User) => accountOf.get(u.userId)?.enabled === true;
  const admin = (u?: User) => (u?.globalRole === 'TenantAdmin' || accountOf.get(u?.userId ?? '')?.role === 'TenantAdmin' ? ['tenant-admin'] : []);

  const parents = new Set<string>();
  for (const c of rows.contacts) if (c.isActive !== false && c.loginUserId) parents.add(c.loginUserId);
  for (const s of rows.students) {
    if (s.mergedIntoStudentId) continue;
    for (const g of s.guardians ?? []) if (g.userId) parents.add(g.userId);
  }

  const live = rows.roles.filter((r) => r.isActive && (!r.expiresAt || Date.parse(r.expiresAt) > now.getTime()));
  const rolesOf = new Map<string, RoleAssignment[]>();
  for (const r of live) rolesOf.set(r.userId, [...(rolesOf.get(r.userId) ?? []), r]);

  for (const [userId, held] of rolesOf) {
    const user = users.get(userId);
    const linked = staffByUser.get(userId) ?? [];
    for (const r of held) {
      const grants = effectiveGrants(r);
      const at = { userId, schoolId: r.schoolId };
      const names = [...new Set(grants.map((g) => g.role))];
      if (!user) {
        findings.push({ kind: 'role-without-login-record', ...at, fields: names });
        continue;
      }
      if (OFF.has(user.status)) findings.push({ kind: 'role-on-disabled-login', ...at, fields: names });
      const staffRoles = names.filter((n) => STAFF_SCHOOL_ROLES.has(n));
      if (staffRoles.length && !linked.length) findings.push({ kind: 'staff-role-without-staff-record', ...at, fields: [...staffRoles, ...admin(user)] });
      if (staffRoles.length && linked.length && linked.every(jobEnded)) findings.push({ kind: 'staff-role-after-job-ended', ...at, staffId: linked[0].staffId, fields: [...staffRoles, ...admin(user)] });
      for (const g of grants) {
        if (g.source === 'staff' && g.sourceId && staffById.get(g.sourceId)?.userId !== userId) {
          findings.push({ kind: 'role-from-a-staff-record-not-on-this-login', ...at, staffId: g.sourceId, fields: [g.role] });
        }
      }
      if (names.includes('Parent') && !parents.has(userId)) findings.push({ kind: 'parent-role-without-a-child', ...at });
    }
  }

  for (const user of rows.users) {
    const account = accountOf.get(user.userId);
    // accessEndedAt only ends earlier sign-ins (a role change sets it), so it does not mean disabled.
    const off = OFF.has(user.status);
    if (!account) {
      findings.push({ kind: 'login-record-without-sign-in-account', userId: user.userId });
      continue;
    }
    if (off && account.enabled) findings.push({ kind: 'disabled-login-can-still-sign-in', userId: user.userId, fields: admin(user) });
    // The account-wide admin role lives on the login itself, not in a school role row, and disabling keeps it.
    if (admin(user).length && (off || !account.enabled)) findings.push({ kind: 'admin-role-on-disabled-login', userId: user.userId });
    else if (admin(user).length && !user.lastLoginAt) findings.push({ kind: 'admin-login-never-used', userId: user.userId });
    if (!off && !account.enabled) findings.push({ kind: 'login-shown-active-but-sign-in-off', userId: user.userId });
    if (account.role && account.role !== user.globalRole) findings.push({ kind: 'account-role-differs-from-sign-in', userId: user.userId, fields: [`record:${user.globalRole}`, `sign-in:${account.role}`] });
    if (account.email && lower(account.email) !== lower(user.email)) findings.push({ kind: 'login-email-differs-from-sign-in', userId: user.userId });
  }

  for (const s of rows.staff) {
    if (!jobEnded(s)) continue;
    const user = s.userId ? users.get(s.userId) : undefined;
    if (user && canSignIn(user)) findings.push({ kind: 'ended-staff-can-still-sign-in', staffId: s.staffId, userId: user.userId, fields: admin(user) });
  }
  for (const a of rows.assignments) {
    const s = staffById.get(a.staffId);
    if (a.assignmentStatus === 'active' && (!a.endDate || a.endDate >= today) && s && jobEnded(s)) {
      findings.push({ kind: 'ended-staff-still-assigned', staffId: a.staffId, schoolId: a.schoolId });
    }
  }

  const claimed = new Set(rows.contacts.flatMap((c) => (c.isActive !== false && c.loginUserId ? [c.loginUserId] : [])));
  for (const c of rows.contacts) {
    if (c.isActive === false) continue;
    const user = c.loginUserId ? users.get(c.loginUserId) : undefined;
    if (c.loginUserId && !user) findings.push({ kind: 'parent-login-missing', contactId: c.contactId, userId: c.loginUserId });
    if (user) {
      const fields = [
        ...(fullName(c.firstName, c.lastName) !== fullName(user.firstName, user.lastName) ? ['name'] : []),
        ...(c.email && lower(c.email) !== lower(user.email) ? ['email'] : []),
        ...(c.phone && user.phone && digits(c.phone) !== digits(user.phone) ? ['phone'] : []),
      ];
      if (fields.length) findings.push({ kind: 'parent-differs-from-login', contactId: c.contactId, userId: user.userId, fields });
    }
    if (c.loginUserId) continue;
    for (const u of rows.users) {
      if (claimed.has(u.userId)) continue;
      const fields = [
        ...(lower(c.email) && lower(c.email) === lower(u.email) ? ['email'] : []),
        ...(digits(c.phone) && digits(c.phone) === digits(u.phone) ? ['phone'] : []),
        ...(fullName(c.firstName, c.lastName) && fullName(c.firstName, c.lastName) === fullName(u.firstName, u.lastName) ? ['name'] : []),
      ];
      if (fields.length) findings.push({ kind: 'unjoined-parent-and-login', possible: true, contactId: c.contactId, userId: u.userId, fields });
    }
  }

  return {
    findings,
    totals: {
      logins: rows.users.length,
      'sign-in accounts': rows.accounts.length,
      'tenant admin logins': rows.users.filter((u) => admin(u).length).length,
      'staff records': rows.staff.length,
      'staff records with no login': rows.staff.filter((s) => !s.userId).length,
      'parent records': rows.contacts.filter((c) => c.isActive !== false).length,
      'parent records with no login': rows.contacts.filter((c) => c.isActive !== false && !c.loginUserId).length,
    },
  };
}

/** Counts only: no id, name, email or phone. */
export function screenReport(label: string, result: ReturnType<typeof inspectAccess>): string {
  const counts = new Map<string, { n: number; fields: Map<string, number> }>();
  for (const f of result.findings) {
    const key = f.possible ? `${f.kind} (possible)` : f.kind;
    const entry = counts.get(key) ?? { n: 0, fields: new Map<string, number>() };
    entry.n++;
    for (const field of f.fields ?? []) entry.fields.set(field, (entry.fields.get(field) ?? 0) + 1);
    counts.set(key, entry);
  }
  return [
    `== ${label} school ==`,
    ...Object.entries(result.totals).map(([k, v]) => `  ${k}: ${v}`),
    counts.size ? '  to check:' : '  to check: nothing',
    ...[...counts].sort(([a], [b]) => a.localeCompare(b)).map(([k, { n, fields }]) => {
      const extra = [...fields].map(([field, times]) => `${field} ${times}`).join(', ');
      return `    ${k}: ${n}${extra ? ` (${extra})` : ''}`;
    }),
  ].join('\n');
}

/** The private list: each finding with the names and emails behind its ids. */
export function detailReport(rows: AccessRows, result: ReturnType<typeof inspectAccess>) {
  const who = new Map<string, string>();
  for (const u of rows.users) who.set(u.userId, `${u.firstName} ${u.lastName} <${u.email}> (login, ${u.status})`);
  for (const a of rows.accounts) if (!who.has(a.sub)) who.set(a.sub, `<${a.email}> (sign-in account)`);
  for (const s of rows.staff) who.set(s.staffId, `${s.firstName} ${s.lastSurname} <${s.email ?? ''}> (staff, ${s.employmentStatus})`);
  for (const c of rows.contacts) who.set(c.contactId, `${c.firstName} ${c.lastName} <${c.email ?? ''}> (parent)`);
  return {
    totals: result.totals,
    findings: result.findings.map((f) => ({
      ...f,
      who: [f.staffId, f.otherStaffId, f.userId, f.otherUserId, f.contactId].flatMap((id) => (id && who.has(id) ? [who.get(id)] : [])),
    })),
  };
}

export function toAccount(u: UserType): Account & { tenantId?: string } {
  const attr = (name: string) => u.Attributes?.find((a) => a.Name === name)?.Value ?? '';
  return { username: u.Username!, sub: attr('sub'), email: attr('email'), enabled: u.Enabled !== false, role: attr('custom:userRole'), tenantId: attr('custom:tenantId') };
}

async function loadAccounts(cognito: CognitoIdentityProviderClient, pool: string, tenantId: string): Promise<Account[]> {
  const out: Account[] = [];
  let token: string | undefined;
  do {
    const page = await cognito.send(new ListUsersCommand({ UserPoolId: pool, Limit: 60, PaginationToken: token }));
    for (const u of page.Users ?? []) {
      const { tenantId: owner, ...account } = toAccount(u);
      if (owner === tenantId) out.push(account);
    }
    token = page.PaginationToken;
  } while (token);
  return out;
}

export async function loadAccessRows(
  doc: DynamoDBDocumentClient,
  cognito: CognitoIdentityProviderClient,
  args: { tenant: string; pool: string; table: string; identityTable: string },
): Promise<AccessRows> {
  const [people, roles, assignments, accounts] = await Promise.all([
    loadPersonRows(doc, args),
    queryAll<RoleAssignment>(doc, args.identityTable, args.tenant, 'USER#', 'ROLE_ASSIGNMENT'),
    queryAll<StaffAssignment>(doc, args.identityTable, args.tenant, 'STAFF#', 'STAFF_ASSIGNMENT'),
    loadAccounts(cognito, args.pool, args.tenant),
  ]);
  return { ...people, roles, assignments, accounts };
}

export interface Args {
  tenant: string;
  region: string;
  label: string;
  out: string;
  table: string;
  identityTable: string;
}

export function parseArgs(argv: string[]): Args {
  const known = ['--tenant', '--region', '--label', '--out', '--table', '--identity-table'];
  const got = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (!known.includes(argv[i]) || !value || value.startsWith('--')) throw new Error(`Unknown or incomplete argument: ${argv[i]}`);
    got.set(argv[i], value);
  }
  const need = (flag: string) => {
    const v = got.get(flag);
    if (!v) throw new Error(`Missing required arg: ${flag}`);
    return v;
  };
  return {
    tenant: need('--tenant'),
    region: need('--region'),
    label: need('--label'),
    out: need('--out'),
    table: got.get('--table') ?? 'edforge-academics-basic',
    identityTable: got.get('--identity-table') ?? 'edforge-identity-basic',
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = readOnly(DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region })));
  const cognito = readOnly(new CognitoIdentityProviderClient({ region: args.region }));
  const meta = (await doc.send(new GetCommand({ TableName: args.identityTable, Key: { tenantId: args.tenant, entityKey: 'METADATA' } }))).Item;
  if (!meta?.cognitoUserPoolId) throw new Error('The school has no METADATA row with a user pool');
  const rows = await loadAccessRows(doc, cognito, { ...args, pool: meta.cognitoUserPoolId as string });
  const result = inspectAccess(rows);
  const file = path.join(args.out, `${args.label}-private.json`);
  fs.writeFileSync(file, `${JSON.stringify(detailReport(rows, result), null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  process.stdout.write(`${screenReport(args.label, result)}\n`);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    // Error text can quote a record; the name says enough to act on.
    const err = e as { name?: string; message?: string };
    process.stderr.write(`[person-access-inspect] stopped: ${err?.name === 'Error' ? err.message : err?.name}\n`);
    process.exit(1);
  });
}
