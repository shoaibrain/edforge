/// <reference types="node" />
/**
 * Seed the Platform Core synthetic personas on an internal-dev tenant
 * (CORE-0.B06). `core:smoke` (CORE-0.B07) signs in as these personas.
 *
 * Writes THROUGH THE API, like finance-seed-demo-family.ts, so every row is
 * shaped by the services that own it. The one direct AWS write is Cognito
 * AdminSetUserPassword (permanent), because the API cannot set a password.
 *
 * Every persona's address is `success+core-<persona>@simulator.amazonses.com`:
 * the API cannot suppress Cognito's invite, so invites go to the SES mailbox
 * simulator, which accepts and discards them.
 *
 * Personas:
 *   teacher, principal, vp    user + linked staff at school A (POST /users with staffRole)
 *   accountant                user + Accountant role at school A (no accountant staff role exists)
 *   no-role                   user with no school role
 *   terminated                staff + login at school A, then employment status terminated
 *   parent                    guardian of both family children, portal-linked
 *   (guardian-unlinked)       second guardian of both children, no account
 *   teacher-parent            Teacher at school A, then guardian of child A, portal-linked;
 *                             the summary records which roles the API kept (LC-05)
 *   student                   portal account for child A
 * The family: child A at school A, child B at school B.
 *
 * Guardrails (docs/dev-tenant-system/SPRINT-PLAN.md §5):
 *   - Dry-run by default; `--apply --confirm <tenant name>` writes.
 *   - Refused unless identity METADATA tenantTag is internal-dev or
 *     internal-dev-rehearsal, in dry-run as well.
 *   - Idempotent: state is read first and a second run plans nothing.
 *   - stderr carries counts only; no ids, emails or tokens.
 *
 * Usage (run where AWS credentials and a dev-tenant TenantAdmin JWT exist):
 *   export EDFORGE_API_BASE=<api gateway invoke url>     # never committed
 *   export EDFORGE_JWT=<TenantAdmin id token>            # never a CLI arg
 *   export CORE_PERSONA_SECRETS=<path outside the repo>  # {"<persona>": "<password>", …}
 *   AWS_PROFILE=<profile> npm run core:seed-personas -- \
 *     --school-a <schoolId> --school-b <schoolId> --user-pool-id <pool> \
 *     [--grade 5] [--apply --confirm <tenant name>] [--region ap-south-1] \
 *     [--identity-table edforge-identity-basic]
 */

import { readFileSync } from 'fs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  AdminGetUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';

export const PERSONAS = [
  'parent',
  'student',
  'teacher',
  'teacher-parent',
  'principal',
  'vp',
  'accountant',
  'no-role',
  'terminated',
] as const;
export type Persona = (typeof PERSONAS)[number];
export type Child = 'A' | 'B';

export const UNLINKED_GUARDIAN = 'guardian-unlinked';
export const TERMINATED_STAFF_ID = 'CORESEED-TERM';
export const studentNumber = (child: Child) => `CORESEED-${child}`;
export const personaEmail = (key: string) => `success+core-${key}@simulator.amazonses.com`;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const DEV_TAGS = new Set(['internal-dev', 'internal-dev-rehearsal']);
const STAFF_ROLE: Partial<Record<Persona, { staffRole: string; role: string }>> = {
  teacher: { staffRole: 'teacher', role: 'Teacher' },
  'teacher-parent': { staffRole: 'teacher', role: 'Teacher' },
  principal: { staffRole: 'principal', role: 'Principal' },
  vp: { staffRole: 'vice_principal', role: 'VicePrincipal' },
};
const NAMES: Record<string, [string, string]> = {
  parent: ['Core', 'Parent'],
  student: ['Core', 'Student'],
  teacher: ['Core', 'Teacher'],
  'teacher-parent': ['Core', 'TeacherParent'],
  principal: ['Core', 'Principal'],
  vp: ['Core', 'ViceP'],
  accountant: ['Core', 'Accountant'],
  'no-role': ['Core', 'NoRole'],
  terminated: ['Core', 'Terminated'],
  [UNLINKED_GUARDIAN]: ['Core', 'Unlinked'],
};

export interface Args {
  schoolA: string;
  schoolB: string;
  userPoolId: string;
  grade: string;
  apply: boolean;
  confirm?: string;
  region: string;
  identityTable: string;
}

export interface RoleRow {
  schoolId: string;
  role: string;
  roles?: string[];
  isActive?: boolean;
}

export interface UserState {
  userId: string;
  schoolRoles: RoleRow[];
  /** Cognito UserStatus; CONFIRMED once a permanent password is set. */
  cognitoStatus?: string;
}

export interface GuardianState {
  guardianId?: string;
  email?: string;
  hasPortalAccess?: boolean;
}

export interface StudentState {
  studentId: string;
  guardians: GuardianState[];
}

export interface StaffState {
  staffId: string;
  userId?: string;
  employmentStatus?: string;
}

export interface SeedState {
  users: Partial<Record<Persona, UserState>>;
  students: Partial<Record<Child, StudentState>>;
  terminatedStaff?: StaffState;
}

export type Action =
  | { kind: 'CREATE_STUDENT'; child: Child }
  | { kind: 'CREATE_USER'; persona: Persona; staffRole?: string }
  | { kind: 'ASSIGN_ROLE'; persona: Persona; school: Child; role: string }
  | { kind: 'CREATE_STAFF_WITH_USER'; persona: 'terminated' }
  | { kind: 'TERMINATE_STAFF' }
  | { kind: 'CREATE_PARENT_ACCOUNT'; persona: 'parent' | 'teacher-parent'; child: Child }
  | { kind: 'LINK_GUARDIAN'; persona: 'parent' | 'teacher-parent'; child: Child }
  | { kind: 'CREATE_STUDENT_ACCOUNT'; child: Child }
  | { kind: 'SET_PASSWORD'; persona: Persona };

export function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const required = (flag: string): string => {
    const v = get(flag);
    if (!v) throw new Error(`Missing required arg: ${flag}`);
    return v;
  };
  const apply = argv.includes('--apply');
  const confirm = get('--confirm');
  if (apply && !confirm) throw new Error('--apply needs --confirm <tenant name>');
  const schoolA = required('--school-a');
  const schoolB = required('--school-b');
  if (schoolA === schoolB) throw new Error('--school-a and --school-b must be different schools');
  return {
    schoolA,
    schoolB,
    userPoolId: required('--user-pool-id'),
    grade: get('--grade') ?? '5',
    apply,
    confirm,
    region: get('--region') ?? 'ap-south-1',
    identityTable: get('--identity-table') ?? 'edforge-identity-basic',
  };
}

/** Claims only — the API verifies the signature; this just learns the tenant. */
export function decodeJwtClaims(jwt: string): Record<string, unknown> {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new Error('EDFORGE_JWT is not a JWT');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

export function assertDevTenant(
  metadata: { name?: string; tenantTag?: string } | undefined,
  args: Pick<Args, 'apply' | 'confirm'>,
): void {
  if (!metadata) throw new Error('Refusing: the JWT tenant has no identity METADATA row');
  if (!metadata.tenantTag) throw new Error('Refusing: tenant has no tenantTag — cannot prove it is not production');
  if (!DEV_TAGS.has(metadata.tenantTag)) {
    throw new Error(`Refusing: tenantTag is '${metadata.tenantTag}'; only internal-dev tenants can be seeded`);
  }
  if (args.apply && args.confirm !== metadata.name) {
    throw new Error(`Refusing --apply: --confirm must be the tenant name exactly ('${metadata.name}')`);
  }
}

/** `{ "<persona>": "<password>" }`; unknown keys are refused so a typo is not silently skipped. */
export function parseSecrets(raw: string): Partial<Record<Persona, string>> {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const out: Partial<Record<Persona, string>> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (!(PERSONAS as readonly string[]).includes(k)) throw new Error(`CORE_PERSONA_SECRETS has an unknown persona key '${k}'`);
    if (typeof v !== 'string' || v.length < 8) throw new Error(`CORE_PERSONA_SECRETS entry '${k}' must be a string of 8+ characters`);
    out[k as Persona] = v;
  }
  return out;
}

export function hasRole(user: UserState | undefined, schoolId: string, role: string): boolean {
  return !!user?.schoolRoles.some(
    (r) => r.schoolId === schoolId && r.isActive !== false && (r.role === role || !!r.roles?.includes(role)),
  );
}

function guardianLinked(student: StudentState | undefined, key: string): boolean {
  const email = personaEmail(key).toLowerCase();
  return !!student?.guardians.some((g) => g.email?.toLowerCase() === email && g.hasPortalAccess);
}

/**
 * Everything still to do, in execution order. Students come first because the
 * parent and student accounts need their ids; passwords come last because they
 * need every Cognito user to exist.
 */
export function planSeed(state: SeedState, args: Pick<Args, 'schoolA' | 'schoolB'>, secrets: Partial<Record<Persona, string>>): Action[] {
  const school = (c: Child) => (c === 'A' ? args.schoolA : args.schoolB);
  const actions: Action[] = [];

  for (const child of ['A', 'B'] as Child[]) {
    if (!state.students[child]) actions.push({ kind: 'CREATE_STUDENT', child });
  }

  for (const persona of ['teacher', 'teacher-parent', 'principal', 'vp'] as Persona[]) {
    const { staffRole, role } = STAFF_ROLE[persona]!;
    const user = state.users[persona];
    if (!user) {
      actions.push({ kind: 'CREATE_USER', persona, staffRole });
    } else if (persona !== 'teacher-parent' && !hasRole(user, args.schoolA, role)) {
      // teacher-parent is left as the API made it: whether the Parent link kept
      // the Teacher role is what the seed records, not something it repairs.
      actions.push({ kind: 'ASSIGN_ROLE', persona, school: 'A', role });
    }
  }

  if (!state.users.accountant) actions.push({ kind: 'CREATE_USER', persona: 'accountant' });
  if (!hasRole(state.users.accountant, args.schoolA, 'Accountant')) {
    actions.push({ kind: 'ASSIGN_ROLE', persona: 'accountant', school: 'A', role: 'Accountant' });
  }
  if (!state.users['no-role']) actions.push({ kind: 'CREATE_USER', persona: 'no-role' });

  const staff = state.terminatedStaff;
  if (staff && !staff.userId) {
    throw new Error('Refusing: the terminated persona has a staff record with no login; fix it by hand');
  }
  if (!staff) actions.push({ kind: 'CREATE_STAFF_WITH_USER', persona: 'terminated' });
  if (staff?.employmentStatus !== 'terminated') actions.push({ kind: 'TERMINATE_STAFF' });

  for (const child of ['A', 'B'] as Child[]) {
    if (!hasRole(state.users.parent, school(child), 'Parent')) {
      actions.push({ kind: 'CREATE_PARENT_ACCOUNT', persona: 'parent', child });
    }
    if (!guardianLinked(state.students[child], 'parent')) actions.push({ kind: 'LINK_GUARDIAN', persona: 'parent', child });
  }
  if (!guardianLinked(state.students.A, 'teacher-parent')) {
    actions.push({ kind: 'CREATE_PARENT_ACCOUNT', persona: 'teacher-parent', child: 'A' });
    actions.push({ kind: 'LINK_GUARDIAN', persona: 'teacher-parent', child: 'A' });
  }

  if (!state.users.student) actions.push({ kind: 'CREATE_STUDENT_ACCOUNT', child: 'A' });

  for (const persona of PERSONAS) {
    if (secrets[persona] && state.users[persona]?.cognitoStatus !== 'CONFIRMED') {
      actions.push({ kind: 'SET_PASSWORD', persona });
    }
  }
  return actions;
}

/** Counts per action kind — the only thing printed about the plan. */
export function summarize(actions: Action[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const a of actions) out[a.kind] = (out[a.kind] ?? 0) + 1;
  return out;
}

/** Which roles each persona holds per school letter, for the post-run record. No ids. */
export function roleReport(state: SeedState, args: Pick<Args, 'schoolA' | 'schoolB'>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const persona of PERSONAS) {
    const user = state.users[persona];
    if (!user) {
      out[persona] = 'missing';
      continue;
    }
    const parts: string[] = [];
    for (const [letter, id] of [['A', args.schoolA], ['B', args.schoolB]] as const) {
      const roles = new Set<string>();
      for (const r of user.schoolRoles) {
        if (r.schoolId !== id || r.isActive === false) continue;
        roles.add(r.role);
        r.roles?.forEach((x) => roles.add(x));
      }
      if (roles.size) parts.push(`${letter}:${[...roles].sort().join('+')}`);
    }
    out[persona] = parts.length ? parts.join(' ') : 'no school role';
  }
  return out;
}

// ---------------------------------------------------------------------------
// IO
// ---------------------------------------------------------------------------

export interface HttpResult<T> {
  status: number;
  body: T;
}
export type Http = <T>(method: string, path: string, body?: unknown) => Promise<HttpResult<T>>;

export interface CognitoLike {
  send(command: unknown): Promise<{ UserStatus?: string } | undefined>;
}

function httpClient(base: string, jwt: string): Http {
  return async <T>(method: string, path: string, body?: unknown): Promise<HttpResult<T>> => {
    const res = await fetch(`${base.replace(/\/$/, '')}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
  };
}

/** Status only in the message: response bodies can echo emails or ids. */
async function ok<T>(http: Http, method: string, path: string, body?: unknown): Promise<T> {
  const res = await http<T>(method, path, body);
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`${method} ${path.replace(UUID, '<id>').split('?')[0]} → ${res.status}`);
  }
  return res.body;
}

async function findUser(http: Http, email: string): Promise<{ userId: string } | undefined> {
  let cursor: string | undefined;
  do {
    const page = await ok<{ items: Array<{ userId: string; email: string }>; lastEvaluatedKey?: string; hasMore: boolean }>(
      http,
      'GET',
      `/users?search=${encodeURIComponent(email)}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    const hit = page.items.find((u) => u.email?.toLowerCase() === email.toLowerCase());
    if (hit) return hit;
    cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
  } while (cursor);
  return undefined;
}

async function findStudent(http: Http, schoolId: string, child: Child): Promise<StudentState | undefined> {
  const number = studentNumber(child);
  let cursor: string | undefined;
  do {
    const page = await ok<{ items: Array<{ studentId: string; studentNumber?: string }>; lastEvaluatedKey?: string; hasMore: boolean }>(
      http,
      'GET',
      `/academics/students?schoolId=${schoolId}&search=${encodeURIComponent(number)}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    const hit = page.items.find((s) => s.studentNumber === number);
    if (hit) {
      const detail = await ok<{ guardians?: GuardianState[] }>(http, 'GET', `/academics/students/${hit.studentId}?schoolId=${schoolId}`);
      return { studentId: hit.studentId, guardians: detail.guardians ?? [] };
    }
    cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
  } while (cursor);
  return undefined;
}

async function cognitoStatus(cognito: CognitoLike, userPoolId: string, email: string): Promise<string | undefined> {
  try {
    const res = await cognito.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: email.toLowerCase() }));
    return res?.UserStatus;
  } catch (e) {
    if ((e as { name?: string })?.name === 'UserNotFoundException') return undefined;
    throw e;
  }
}

export async function readState(http: Http, cognito: CognitoLike, args: Pick<Args, 'schoolA' | 'schoolB' | 'userPoolId'>): Promise<SeedState> {
  const state: SeedState = { users: {}, students: {} };
  for (const persona of PERSONAS) {
    const email = personaEmail(persona);
    const user = await findUser(http, email);
    if (!user) continue;
    const roles = await ok<{ schoolRoles: RoleRow[] }>(http, 'GET', `/users/${user.userId}/roles`);
    state.users[persona] = {
      userId: user.userId,
      schoolRoles: roles.schoolRoles ?? [],
      cognitoStatus: await cognitoStatus(cognito, args.userPoolId, email),
    };
  }
  for (const [child, schoolId] of [['A', args.schoolA], ['B', args.schoolB]] as const) {
    const s = await findStudent(http, schoolId, child);
    if (s) state.students[child] = s;
  }
  const staff = await http<StaffState>('GET', `/staff/by-email?email=${encodeURIComponent(personaEmail('terminated'))}`);
  if (staff.status === 200) state.terminatedStaff = staff.body;
  else if (staff.status !== 404) throw new Error(`GET /staff/by-email → ${staff.status}`);
  return state;
}

function guardian(key: string, isPrimary: boolean) {
  const [firstName, lastName] = NAMES[key];
  return { relationship: 'guardian', firstName, lastName, email: personaEmail(key), isPrimary, hasPortalAccess: false };
}

export interface ExecContext {
  state: SeedState;
  secrets: Partial<Record<Persona, string>>;
  today: string;
}

export async function execute(http: Http, cognito: CognitoLike, args: Args, action: Action, ctx: ExecContext): Promise<void> {
  const school = (c: Child) => (c === 'A' ? args.schoolA : args.schoolB);
  const userId = (p: Persona): string => {
    const id = ctx.state.users[p]?.userId;
    if (!id) throw new Error(`No user for persona ${p} yet`);
    return id;
  };
  const studentId = (c: Child): string => {
    const id = ctx.state.students[c]?.studentId;
    if (!id) throw new Error(`No student ${c} yet`);
    return id;
  };
  const remember = (p: Persona, id: string) => {
    ctx.state.users[p] = ctx.state.users[p] ?? { userId: id, schoolRoles: [] };
  };

  switch (action.kind) {
    case 'CREATE_STUDENT': {
      // hasPortalAccess stays false: create-time provisioning runs unawaited and
      // can be cut off on Lambda, so accounts and links are made explicitly below.
      const guardians = [guardian('parent', true), guardian(UNLINKED_GUARDIAN, false)];
      if (action.child === 'A') guardians.push(guardian('teacher-parent', false));
      const created = await ok<{ studentId: string }>(http, 'POST', '/academics/students', {
        firstName: 'Core',
        lastName: action.child === 'A' ? 'ChildAlpha' : 'ChildBeta',
        dateOfBirth: action.child === 'A' ? '2014-04-14' : '2016-05-15',
        gender: 'other',
        schoolId: school(action.child),
        currentGradeLevel: args.grade,
        studentNumber: studentNumber(action.child),
        guardians,
      });
      ctx.state.students[action.child] = { studentId: created.studentId, guardians: [] };
      return;
    }
    case 'CREATE_USER': {
      const [firstName, lastName] = NAMES[action.persona];
      const created = await ok<{ userId: string }>(http, 'POST', '/users', {
        email: personaEmail(action.persona),
        firstName,
        lastName,
        globalRole: 'TenantUser',
        ...(action.staffRole ? { schoolId: args.schoolA, staffRole: action.staffRole } : {}),
      });
      remember(action.persona, created.userId);
      return;
    }
    case 'ASSIGN_ROLE':
      await ok(http, 'POST', `/users/${userId(action.persona)}/roles`, { schoolId: school(action.school), role: action.role });
      return;
    case 'CREATE_STAFF_WITH_USER': {
      const [firstName, lastSurname] = NAMES.terminated;
      const created = await ok<{ staff: { staffId: string }; userId?: string }>(http, 'POST', '/staff/with-user', {
        staffUniqueId: TERMINATED_STAFF_ID,
        firstName,
        lastSurname,
        primarySchoolId: args.schoolA,
        role: 'teacher',
        hireDate: '2024-01-01',
        email: personaEmail('terminated'),
        createUserAccount: true,
      });
      if (!created.userId) throw new Error('POST /staff/with-user created no login for the terminated persona');
      ctx.state.terminatedStaff = { staffId: created.staff.staffId, userId: created.userId, employmentStatus: 'active' };
      remember('terminated', created.userId);
      return;
    }
    case 'TERMINATE_STAFF': {
      const staffId = ctx.state.terminatedStaff?.staffId;
      if (!staffId) throw new Error('No terminated-persona staff record yet');
      await ok(http, 'PATCH', `/staff/${staffId}/employment-status`, {
        employmentStatus: 'terminated',
        effectiveDate: ctx.today,
        reason: 'Synthetic persona (core seed)',
      });
      return;
    }
    case 'CREATE_PARENT_ACCOUNT': {
      const [firstName, lastName] = NAMES[action.persona];
      // An existing user is answered 409 internally and given the Parent role.
      const created = await ok<{ userId: string }>(http, 'POST', '/users/parent-accounts', {
        email: personaEmail(action.persona),
        firstName,
        lastName,
        schoolId: school(action.child),
        studentId: studentId(action.child),
      });
      remember(action.persona, created.userId);
      return;
    }
    case 'LINK_GUARDIAN':
      await ok(http, 'POST', `/academics/students/${studentId(action.child)}/link-guardian?schoolId=${school(action.child)}`, {
        userId: userId(action.persona),
        guardianEmail: personaEmail(action.persona),
      });
      return;
    case 'CREATE_STUDENT_ACCOUNT': {
      const [firstName, lastName] = NAMES.student;
      const created = await ok<{ userId: string }>(http, 'POST', '/users/student-accounts', {
        email: personaEmail('student'),
        firstName,
        lastName,
        schoolId: school(action.child),
        studentId: studentId(action.child),
      });
      remember('student', created.userId);
      return;
    }
    case 'SET_PASSWORD': {
      const password = ctx.secrets[action.persona];
      if (!password) throw new Error(`No secret for persona ${action.persona}`);
      await cognito.send(
        new AdminSetUserPasswordCommand({
          UserPoolId: args.userPoolId,
          Username: personaEmail(action.persona).toLowerCase(),
          Password: password,
          Permanent: true,
        }),
      );
      return;
    }
  }
}

const log = (line: string) => process.stderr.write(`[core-seed-personas] ${line}\n`);

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const base = process.env.EDFORGE_API_BASE;
  const jwt = process.env.EDFORGE_JWT;
  const secretsPath = process.env.CORE_PERSONA_SECRETS;
  if (!base || !jwt) throw new Error('Set EDFORGE_API_BASE and EDFORGE_JWT in the environment');
  if (!secretsPath) throw new Error('Set CORE_PERSONA_SECRETS to a JSON file outside the repo');
  const secrets = parseSecrets(readFileSync(secretsPath, 'utf8'));

  const tenantId = decodeJwtClaims(jwt)['custom:tenantId'];
  if (typeof tenantId !== 'string' || !tenantId) throw new Error('The JWT carries no custom:tenantId claim');

  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const meta = await doc.send(new GetCommand({ TableName: args.identityTable, Key: { tenantId, entityKey: 'METADATA' } }));
  assertDevTenant(meta.Item as { name?: string; tenantTag?: string } | undefined, args);
  log(`tenant tag=${meta.Item?.tenantTag} mode=${args.apply ? 'apply' : 'dry-run'}`);

  const http = httpClient(base, jwt);
  const cognito = new CognitoIdentityProviderClient({ region: args.region });
  const missingSecrets = PERSONAS.filter((p) => !secrets[p]);
  if (missingSecrets.length) log(`no password in CORE_PERSONA_SECRETS for ${missingSecrets.length} persona(s): ${missingSecrets.join(', ')}`);

  const state = await readState(http, cognito, args);
  const actions = planSeed(state, args, secrets);
  log(actions.length ? `plan: ${JSON.stringify(summarize(actions))}` : 'already seeded — nothing to do');
  if (!args.apply) {
    if (actions.length) log('dry run — add --apply --confirm <tenant name> to execute');
    return;
  }

  const ctx: ExecContext = { state, secrets, today: new Date().toISOString().slice(0, 10) };
  for (const a of actions) await execute(http, cognito, args, a, ctx);

  const after = await readState(http, cognito, args);
  const leftover = planSeed(after, args, secrets);
  if (leftover.length) throw new Error(`Seed incomplete: a second plan still has ${JSON.stringify(summarize(leftover))}`);
  log(`done — roles held: ${JSON.stringify(roleReport(after, args))}`);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    log(`FATAL: ${(e as Error)?.message ?? e}`);
    process.exit(1);
  });
}
