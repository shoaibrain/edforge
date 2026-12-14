/// <reference types="node" />
/**
 * Read-only post-deploy role retest — `npm run smoke:post-deploy-roles`.
 *
 * Run by the CodeBuild deploy runner in a MODE=retest build, which the webhook
 * bridge starts after every GREEN deploy (scripts/deploy/README.md), and by
 * hand the same way.
 *
 * It signs in the smoke TenantAdmin to prove the tenant is the internal test
 * tenant (same guard as post-deploy-readonly.ts), then signs in the agent
 * personas from SMOKE_PERSONAS_KEY (the EDFORGE_TEST_PERSONAS bundle) and
 * refuses any whose token names another tenant or is not an agent persona
 * address. Then it sends GETs: each route in ROLE_MATRIX must allow (2xx)
 * or deny (403) each role exactly as listed, and scoped lists must not show a
 * narrower role more rows than the principal sees. It also sends a few writes that must be refused before anything changes (REFUSED_WRITES).
 *
 * The matrix is the behaviour recorded on the test tenant on 2026-12-14, not a
 * spec: a failing line means a deploy changed who can read what, which a person
 * must look at before the next deploy.
 *
 * Output is one line per check (role, route template, status, time) and a
 * closing `ROLES_RESULT passed=<n> total=<m>`. No id, host, email or token is
 * printed. Exit 1 when sign-in, a guard or any check fails.
 *
 * Inputs (environment, never committed):
 *   EDFORGE_API_BASE, SMOKE_USER_POOL_ID, SMOKE_CLIENT_ID, SMOKE_USERNAME,
 *   SMOKE_PASSWORD, SMOKE_SCHOOL_ID, SMOKE_TENANT_NAME (as post-deploy-readonly)
 *   SMOKE_PERSONAS_KEY  edfp2.<generation>.<region>.<clientId>.<seed>.<totp>
 */
import { createHmac } from 'crypto';
import { Api, assertTestTenant, claimsOf, FetchLike, itemsOf, ok, tenantOfToken } from './lib/qa-harness';
import { checkedOutput, signIn } from './post-deploy-readonly';

export const ROLES = ['principal', 'vice-principal', 'teacher', 'accountant', 'staff', 'counselor', 'nurse', 'parent', 'student'] as const;
export type Role = (typeof ROLES)[number];
type Access = 'allow' | 'deny';

export interface RoleProbe {
  /** Route template; `{schoolId}` is filled from SMOKE_SCHOOL_ID. */
  path: string;
  schoolQuery?: boolean;
  expect: Record<Role, Access>;
}

const A: Access = 'allow';
const D: Access = 'deny';
const row = (
  principal: Access,
  vicePrincipal: Access,
  teacher: Access,
  accountant: Access,
  staff: Access,
  counselor: Access,
  nurse: Access,
  parent: Access,
  student: Access,
): Record<Role, Access> => ({
  principal,
  'vice-principal': vicePrincipal,
  teacher,
  accountant,
  staff,
  counselor,
  nurse,
  parent,
  student,
});

export const ROLE_MATRIX: readonly RoleProbe[] = [
  { path: '/users/me', expect: row(A, A, A, A, A, A, A, A, A) },
  { path: '/schools/{schoolId}', expect: row(A, A, A, A, A, A, A, A, A) },
  { path: '/tenants/my/settings', expect: row(A, A, A, A, A, A, A, A, A) },
  { path: '/users', expect: row(D, D, D, D, D, D, D, D, D) },
  { path: '/academics/students', schoolQuery: true, expect: row(A, A, A, A, A, A, A, A, A) },
  { path: '/academics/sections', schoolQuery: true, expect: row(A, A, A, D, A, A, D, D, D) },
  { path: '/academics/courses', schoolQuery: true, expect: row(A, A, A, D, D, D, D, A, A) },
  { path: '/academics/exams', schoolQuery: true, expect: row(A, A, A, D, D, D, D, D, D) },
  { path: '/schools/{schoolId}/academic-years', expect: row(A, A, A, A, A, A, A, A, A) },
  { path: '/schools/{schoolId}/staff', expect: row(A, A, A, A, A, A, A, D, D) },
  { path: '/finance/schools/{schoolId}/fee-structures', expect: row(A, A, D, A, A, D, D, A, A) },
  { path: '/finance/schools/{schoolId}/student-accounts/summary', expect: row(A, A, D, A, D, D, D, D, D) },
  { path: '/finance/schools/{schoolId}/invoices', expect: row(A, A, D, A, D, D, D, A, A) },
  { path: '/finance/schools/{schoolId}/student-accounts', expect: row(A, A, D, A, D, D, D, D, D) },
  { path: '/finance/schools/{schoolId}/discount-rules', expect: row(A, A, D, A, D, D, D, D, D) },
  { path: '/finance/schools/{schoolId}/audit', expect: row(A, A, D, A, D, D, D, D, D) },
  { path: '/finance/schools/{schoolId}/payments', expect: row(A, A, D, A, D, D, D, D, D) },
];

/** Lists whose rows are scoped by role: these roles may never see more rows than the principal. */
export const SCOPED_LISTS: ReadonlyArray<{ path: string; schoolQuery?: boolean; roles: readonly Role[]; strict: boolean }> = [
  { path: '/academics/students', schoolQuery: true, roles: ['teacher'], strict: false },
  { path: '/academics/students', schoolQuery: true, roles: ['parent', 'student'], strict: true },
  { path: '/finance/schools/{schoolId}/invoices', roles: ['parent', 'student'], strict: true },
];

/**
 * Writes that must be refused before anything changes. The invoice one targets an
 * unpaid invoice the accountant can see, so a role that is wrongly allowed would
 * write off a test-tenant invoice and turn this red; a correct deploy changes nothing.
 */
export const REFUSED_WRITES: ReadonlyArray<{ name: string; roles: readonly Role[]; code?: string }> = [
  { name: 'discount-rule create', roles: ['teacher', 'staff', 'counselor', 'nurse', 'parent', 'student'] },
  { name: 'invoice write-off', roles: ['accountant', 'vice-principal'], code: 'APPROVER_REQUIRED' },
  { name: 'invoice write-off', roles: ['teacher', 'staff', 'counselor', 'nurse', 'parent', 'student'] },
];

const EMAIL_PREFIX = 'success+edf-agent-';
const EMAIL_DOMAIN = '@simulator.amazonses.com';

export interface PersonaBundle {
  generation: string;
  region: string;
  clientId: string;
  seed: string;
}

/** Same format as edforge-saas-frontend scripts/test-personas/lib.mjs parseBundle; never echoes the value. */
export function parseBundle(text: string | undefined): PersonaBundle {
  let parts = (text ?? '').trim().split('.');
  let generation = '';
  if (parts.length === 6 && parts[0] === 'edfp2') {
    generation = parts[1];
    if (!/^g[0-9a-z]+$/.test(generation)) throw new Error('persona key generation is malformed');
    parts = ['edfp1', ...parts.slice(2)];
  }
  if (parts.length !== 5 || parts[0] !== 'edfp1') throw new Error('SMOKE_PERSONAS_KEY is missing or malformed');
  const [, region, clientId, seed] = parts;
  if (!/^[a-z]{2}-[a-z]+-\d$/.test(region)) throw new Error('persona key region is malformed');
  if (!/^[a-z0-9]+$/i.test(clientId)) throw new Error('persona key client id is malformed');
  if (Buffer.from(seed, 'base64url').length < 32) throw new Error('persona key seed is too short');
  return { generation, region, clientId, seed };
}

export const personaEmail = (role: Role, generation: string): string =>
  `${EMAIL_PREFIX}${generation ? `${generation}-` : ''}${role}${EMAIL_DOMAIN}`;

export function derivePassword(seed: string, role: Role): string {
  const mac = createHmac('sha256', Buffer.from(seed, 'base64url')).update(`edforge-test-persona:final:${role}`).digest();
  return `Ag7!${mac.toString('base64url').slice(0, 32)}`;
}

/** Throws unless the persona token is an agent persona of the guarded tenant. */
export function assertPersonaToken(token: string, tenantId: string, role: Role): void {
  const claims = claimsOf(token);
  if (claims['custom:tenantId'] !== tenantId) throw new Error(`${role}: token is not for the test tenant`);
  if (!String(claims.email ?? '').startsWith(EMAIL_PREFIX)) throw new Error(`${role}: not an agent persona account`);
}

export interface RolesInput {
  fetchImpl: FetchLike;
  base: string;
  adminToken: string;
  tokens: Record<Role, string>;
  schoolId: string;
  tenantName: string;
}

export interface RolesOutcome {
  lines: string[];
  passed: number;
  total: number;
}

export async function runRoles(input: RolesInput): Promise<RolesOutcome> {
  const admin = new Api(input.fetchImpl, input.base, input.adminToken);
  const tenantId = tenantOfToken(input.adminToken);
  const tenant = await admin.get<{ name?: string; tenantTag?: string }>(`/tenants/${tenantId}`);
  assertTestTenant(ok(tenant) ? tenant.body : undefined, input.tenantName);
  for (const role of ROLES) assertPersonaToken(input.tokens[role], tenantId, role);

  const lines: string[] = [];
  let passed = 0;
  let total = 0;
  // The persona roles live at one school; when the configured id is not among the principal's schools, probe that school instead of failing every allow.
  let schoolId = input.schoolId;
  const mine = await new Api(input.fetchImpl, input.base, input.tokens.principal).get('/schools');
  const mineIds = itemsOf<{ schoolId?: string; id?: string }>(mine.body).map((s) => s.schoolId ?? s.id).filter((id): id is string => !!id);
  if (mineIds.length && !mineIds.includes(schoolId)) {
    schoolId = mineIds[0];
    lines.push('  note SMOKE_SCHOOL_ID is not one of the principal persona\'s schools; probing the principal\'s first school');
  }
  const target = (p: { path: string; schoolQuery?: boolean }) => ({
    path: p.path.replace('{schoolId}', encodeURIComponent(schoolId)),
    query: p.schoolQuery ? { schoolId } : undefined,
  });
  const record = (pass: boolean, text: string) => {
    total += 1;
    if (pass) passed += 1;
    lines.push(`  ${pass ? 'pass' : 'FAIL'} ${text}`);
  };

  for (const probe of ROLE_MATRIX) {
    const { path, query } = target(probe);
    for (const role of ROLES) {
      const r = await new Api(input.fetchImpl, input.base, input.tokens[role]).get(path, query);
      const want = probe.expect[role];
      const pass = want === 'allow' ? ok(r) : r.status === 403;
      record(pass, `${role.padEnd(10)} GET ${probe.path} ${r.status} (want ${want}) ${r.ms}ms`);
    }
  }

  for (const list of SCOPED_LISTS) {
    const { path, query } = target(list);
    const scoped = { ...query, limit: 500 };
    const base = await new Api(input.fetchImpl, input.base, input.tokens.principal).get(path, scoped);
    const baseRows = itemsOf(base.body).length;
    for (const role of list.roles) {
      const r = await new Api(input.fetchImpl, input.base, input.tokens[role]).get(path, scoped);
      const rows = itemsOf(r.body).length;
      const pass = ok(base) && ok(r) && (list.strict ? rows < baseRows || baseRows === 0 : rows <= baseRows);
      record(pass, `${role.padEnd(10)} GET ${list.path} rows ${rows} ${list.strict ? '<' : '<='} principal's ${baseRows}${baseRows === 0 ? ' (no rows to compare)' : ''}`);
    }
  }

  const unpaid = itemsOf<{ invoiceId?: string; id?: string; status?: string }>(
    (await new Api(input.fetchImpl, input.base, input.tokens.accountant).get(`/finance/schools/${encodeURIComponent(schoolId)}/invoices`, { status: 'overdue', limit: 50 })).body,
  ).find((i) => i.status === 'overdue' || i.status === 'partially_paid');
  const unpaidId = unpaid?.invoiceId ?? unpaid?.id;
  const finance = `/finance/schools/${encodeURIComponent(schoolId)}`;
  for (const write of REFUSED_WRITES) {
    const isInvoice = write.name === 'invoice write-off';
    if (isInvoice && !unpaidId) {
      lines.push('  note no unpaid invoice visible to the accountant; invoice write-off refusals not checked');
      continue;
    }
    for (const role of write.roles) {
      const api = new Api(input.fetchImpl, input.base, input.tokens[role]);
      const r = isInvoice
        ? await api.patch(`${finance}/invoices/${encodeURIComponent(unpaidId as string)}`, { status: 'written_off', reason: 'post-deploy role retest' })
        : await api.post(`${finance}/discount-rules`, {});
      const want = write.code ? ` ${write.code}` : '';
      record(r.status === 403 && (!write.code || r.code === write.code), `${role.padEnd(10)} ${write.name} ${r.status} ${r.code ?? '-'} (want 403${want}) ${r.ms}ms`);
    }
  }

  // A parent reads the statement of the child they are linked to and no other family's; other roles read neither through this route.
  const kids = itemsOf<{ studentId?: string }>((await new Api(input.fetchImpl, input.base, input.tokens.parent).get('/academics/students', { schoolId, limit: 5 })).body);
  const kid = kids.length === 1 ? kids[0].studentId : undefined;
  const accounts = itemsOf<{ id?: string; studentId?: string }>((await new Api(input.fetchImpl, input.base, input.tokens.accountant).get(`${finance}/student-accounts`, { limit: 100 })).body);
  const ownAccount = kid ? itemsOf<{ id?: string }>((await new Api(input.fetchImpl, input.base, input.tokens.accountant).get(`${finance}/student-accounts`, { studentId: kid })).body)[0]?.id : undefined;
  const otherAccount = accounts.find((a) => a.id && a.studentId !== kid)?.id;
  if (ownAccount && otherAccount) {
    const statement = (id: string) => `${finance}/student-accounts/${encodeURIComponent(id)}/statement`;
    const own = await new Api(input.fetchImpl, input.base, input.tokens.parent).get(statement(ownAccount));
    record(ok(own), `parent     GET statement of own child ${own.status} (want 2xx) ${own.ms}ms`);
    for (const role of ['parent', 'teacher', 'staff', 'student'] as const) {
      const r = await new Api(input.fetchImpl, input.base, input.tokens[role]).get(statement(otherAccount));
      record(r.status === 403, `${role.padEnd(10)} GET statement of another family ${r.status} (want 403) ${r.ms}ms`);
    }
  } else {
    lines.push('  note parent persona has no single linked child with an account; statement checks not run');
  }

  lines.push(`ROLES_RESULT passed=${passed} total=${total}`);
  return { lines, passed, total };
}

const REQUIRED = [
  'EDFORGE_API_BASE',
  'SMOKE_USER_POOL_ID',
  'SMOKE_CLIENT_ID',
  'SMOKE_USERNAME',
  'SMOKE_PASSWORD',
  'SMOKE_SCHOOL_ID',
  'SMOKE_TENANT_NAME',
  'SMOKE_PERSONAS_KEY',
] as const;

async function main(): Promise<number> {
  const missing = REQUIRED.filter((k) => !process.env[k]);
  if (missing.length) {
    console.error(`roles: missing ${missing.join(', ')}`);
    return 1;
  }
  const env = process.env as Record<(typeof REQUIRED)[number], string>;
  const bundle = parseBundle(env.SMOKE_PERSONAS_KEY);
  if (bundle.clientId !== env.SMOKE_CLIENT_ID) throw new Error('persona key is for another app client');
  const adminToken = await signIn(env.SMOKE_USER_POOL_ID, env.SMOKE_CLIENT_ID, env.SMOKE_USERNAME, env.SMOKE_PASSWORD);
  const tokens = {} as Record<Role, string>;
  for (const role of ROLES) {
    tokens[role] = await signIn(env.SMOKE_USER_POOL_ID, env.SMOKE_CLIENT_ID, personaEmail(role, bundle.generation), derivePassword(bundle.seed, role));
  }
  const outcome = await runRoles({
    fetchImpl: fetch as unknown as FetchLike,
    base: env.EDFORGE_API_BASE,
    adminToken,
    tokens,
    schoolId: env.SMOKE_SCHOOL_ID,
    tenantName: env.SMOKE_TENANT_NAME,
  });
  console.log(checkedOutput(outcome.lines));
  return outcome.passed === outcome.total ? 0 : 1;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      const message = err instanceof Error ? err.message : 'unknown error';
      console.error(`roles: ${/[0-9a-f]{8}-|@|eyJ/.test(message) ? 'failed (message withheld)' : message}`);
      console.log('ROLES_RESULT passed=0 total=0');
      process.exit(1);
    },
  );
}
