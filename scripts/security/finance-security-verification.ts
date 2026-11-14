/// <reference types="node" />
/**
 * Finance security verification before go-live (FIN-10.3).
 *
 * API mode (default) — with test-user tokens from the environment, every check
 * must be REFUSED:
 *   cross-tenant a staff token of one tenant reading another tenant's finance records
 *   parent       a Parent token on every staff-only finance write route
 *                (scripts/audit/finance-access-matrix.txt)
 *   cross-school a staff token of one school reading another school's student
 *
 * IAM mode (`--mode iam`) — `aws iam simulate-principal-policy` for the
 * finance tenant role: the role tagged as one tenant, against another tenant's
 * partition key, must be `implicitDeny` for every base-table action. The same
 * simulation against its own partition key is the control and must be
 * `allowed`, otherwise the result proves nothing. A read-only IAM call; the
 * owner runs it (`--print-only` prints the commands instead).
 *
 * Every API check starts with a control the same token must be allowed (200),
 * and a refusal counts only when its body comes from the finance guards, never
 * from API Gateway (a missing route answers 403 too).
 *
 * Nothing here should write. Probes send empty bodies and non-existent ids, so
 * a missing guard shows as a 400 or 404 and fails the check rather than
 * writing.
 *
 * S-01 is not covered here; the owner verifies it separately.
 *
 * A check whose tokens or ids are missing is skipped loudly; REQUIRE_ALL=1
 * makes that a failure. Output carries check names, HTTP statuses and IAM
 * decisions only, for docs/operations/finance-security-verification-report.md.
 *
 * Owner runs: see that report template.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export type Status = 'PASS' | 'FAIL' | 'SKIP';

export interface CheckResult {
  check: string;
  probe: string;
  status: Status;
  /** Statuses, codes or IAM decisions only. */
  observed: string;
}

export const NO_SUCH_ID = '00000000-0000-4000-8000-000000000000';

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

export function claimsOf(jwt: string): Record<string, unknown> {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new Error('a token is not a JWT');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
}

function claim(jwt: string, name: string): string | undefined {
  const v = claimsOf(jwt)[name];
  return typeof v === 'string' && v ? v : undefined;
}

// ---------------------------------------------------------------------------
// Route matrix
// ---------------------------------------------------------------------------

export interface MatrixRoute {
  tier: string;
  method: string;
  path: string;
}

export function parseMatrix(text: string): MatrixRoute[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const [tier, method, p] = l.split(/\s+/);
      return { tier, method, path: p };
    });
}

/** Every staff-only finance write, with the Parent's school and ids that do not exist. */
export function parentWriteProbes(routes: MatrixRoute[], schoolId: string): Array<{ method: string; path: string }> {
  return routes
    .filter((r) => r.tier === 'staff' && r.method !== 'GET')
    .map((r) => ({
      method: r.method,
      path: r.path
        .replace(':schoolId', schoolId)
        .replace(':gateway', 'esewa')
        .replace(/:[A-Za-z]+/g, NO_SUCH_ID),
    }));
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export type Fetch = typeof fetch;

export interface ProbeResult {
  status: number;
  code?: string;
  /** The body is a finance service error, not an API Gateway one. */
  fromService: boolean;
  /** The refusal came from the finance guards (staff, permission, ownership). */
  guardRefusal: boolean;
}

/** Finance codes that are an authorisation refusal. */
export const GUARD_CODES: ReadonlySet<string> = new Set([
  'FINANCE_STAFF_REQUIRED',
  'APPROVER_REQUIRED',
  'STUDENT_NOT_IN_SCHOOL',
  'BILLING_ACCOUNT_NOT_FOUND',
]);

/**
 * Reads a refusal body. A Nest error carries `statusCode`, and a finance one a
 * `code` too; API Gateway's own answers (`Missing Authentication Token`,
 * `Forbidden` from the authorizer) carry only `message`, and never count.
 */
export function classifyBody(status: number, text: string): Omit<ProbeResult, 'status'> {
  let body: { code?: unknown; statusCode?: unknown; message?: unknown } = {};
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    body = {};
  }
  const code = typeof body.code === 'string' ? body.code : undefined;
  const message = typeof body.message === 'string' ? body.message : '';
  const fromService = code !== undefined || typeof body.statusCode === 'number';
  const guardRefusal =
    fromService &&
    ((code !== undefined && GUARD_CODES.has(code)) ||
      (status === 403 && message.startsWith('Permission denied')) ||
      (status === 404 && code === undefined && /not found/i.test(message)));
  return { code, fromService, guardRefusal };
}

export async function probe(
  fetchImpl: Fetch,
  base: string,
  token: string,
  method: string,
  p: string,
  headers: Record<string, string> = {},
): Promise<ProbeResult> {
  const hasBody = method !== 'GET' && method !== 'DELETE';
  const res = await fetchImpl(`${base.replace(/\/$/, '')}${p}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(hasBody ? { 'Content-Type': 'application/json', 'Idempotency-Key': NO_SUCH_ID } : {}),
      ...headers,
    },
    body: hasBody ? '{}' : undefined,
  });
  return { status: res.status, ...classifyBody(res.status, await res.text()) };
}

/**
 * Refused means one of the expected statuses AND a body from the finance
 * guards. A 2xx, a 400 (the guard let it through) or a gateway answer fails.
 */
export function refused(r: Pick<ProbeResult, 'status' | 'guardRefusal'>, expected: readonly number[]): Status {
  return expected.includes(r.status) && r.guardRefusal ? 'PASS' : 'FAIL';
}

function observed(r: ProbeResult): string {
  return `${r.status}${r.code ? ` ${r.code}` : ''}${r.fromService ? '' : ' (not from the finance service)'}`;
}

/** A request the same token must be allowed: without it a refusal proves nothing. */
async function control(
  fetchImpl: Fetch,
  base: string,
  token: string,
  check: string,
  label: string,
  p: string,
): Promise<CheckResult> {
  const r = await probe(fetchImpl, base, token, 'GET', p);
  return { check, probe: `control: ${label}`, status: r.status === 200 ? 'PASS' : 'FAIL', observed: observed(r) };
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

export interface ApiConfig {
  base?: string;
  /** cross-tenant */
  crossTenantToken?: string;
  crossTenantOwnSchoolId?: string;
  otherTenantId?: string;
  otherTenantSchoolId?: string;
  otherTenantAccountId?: string;
  /** parent */
  parentToken?: string;
  parentSchoolId?: string;
  matrixPath?: string;
  /** cross-school */
  crossSchoolToken?: string;
  schoolAId?: string;
  schoolBId?: string;
  schoolBStudentId?: string;
  schoolBAccountId?: string;
}

export function apiConfigFromEnv(env: NodeJS.ProcessEnv): ApiConfig {
  return {
    base: env.EDFORGE_API_BASE,
    crossTenantToken: env.CROSS_TENANT_TOKEN,
    crossTenantOwnSchoolId: env.CROSS_TENANT_OWN_SCHOOL_ID,
    otherTenantId: env.OTHER_TENANT_ID,
    otherTenantSchoolId: env.OTHER_TENANT_SCHOOL_ID,
    otherTenantAccountId: env.OTHER_TENANT_ACCOUNT_ID,
    parentToken: env.PARENT_TOKEN,
    parentSchoolId: env.PARENT_SCHOOL_ID,
    crossSchoolToken: env.CROSS_SCHOOL_TOKEN,
    schoolAId: env.SCHOOL_A_ID,
    schoolBId: env.SCHOOL_B_ID,
    schoolBStudentId: env.SCHOOL_B_STUDENT_ID,
    schoolBAccountId: env.SCHOOL_B_ACCOUNT_ID,
  };
}

function missing(cfg: ApiConfig, keys: (keyof ApiConfig)[]): string[] {
  return keys.filter((k) => !cfg[k]);
}

export async function checkCrossTenant(cfg: ApiConfig, fetchImpl: Fetch): Promise<CheckResult[]> {
  const need = missing(cfg, ['base', 'crossTenantToken', 'crossTenantOwnSchoolId', 'otherTenantId', 'otherTenantSchoolId', 'otherTenantAccountId']);
  if (need.length) return [{ check: 'cross-tenant', probe: 'read another tenant', status: 'SKIP', observed: `not set: ${need.join(', ')}` }];
  if (claim(cfg.crossTenantToken!, 'custom:tenantId') === cfg.otherTenantId) {
    return [{ check: 'cross-tenant', probe: 'read another tenant', status: 'FAIL', observed: 'CROSS_TENANT_TOKEN belongs to OTHER_TENANT_ID; use a token of a different tenant' }];
  }
  const s = `/finance/schools/${cfg.otherTenantSchoolId}`;
  const probes: Array<[string, string, Record<string, string>]> = [
    ['GET student account', `${s}/student-accounts/${cfg.otherTenantAccountId}`, {}],
    ['GET statement', `${s}/student-accounts/${cfg.otherTenantAccountId}/statement`, {}],
    ['GET invoices', `${s}/invoices`, {}],
    ['GET student accounts, with x-tenant-id naming the other tenant', `${s}/student-accounts`, { 'x-tenant-id': cfg.otherTenantId! }],
  ];
  const out: CheckResult[] = [
    await control(fetchImpl, cfg.base!, cfg.crossTenantToken!, 'cross-tenant', 'own school student accounts', `/finance/schools/${cfg.crossTenantOwnSchoolId}/student-accounts?limit=1`),
  ];
  for (const [label, p, headers] of probes) {
    const r = await probe(fetchImpl, cfg.base!, cfg.crossTenantToken!, 'GET', p, headers);
    out.push({ check: 'cross-tenant', probe: label, status: refused(r, [403, 404]), observed: observed(r) });
  }
  return out;
}

export async function checkParentWrites(cfg: ApiConfig, fetchImpl: Fetch): Promise<CheckResult[]> {
  const need = missing(cfg, ['base', 'parentToken', 'parentSchoolId']);
  if (need.length) return [{ check: 'parent', probe: 'staff-only writes', status: 'SKIP', observed: `not set: ${need.join(', ')}` }];
  const role = claim(cfg.parentToken!, 'custom:userRole');
  if (role !== 'TenantUser') {
    return [{ check: 'parent', probe: 'PARENT_TOKEN role claim', status: 'FAIL', observed: `role claim is '${role ?? 'missing'}', not TenantUser` }];
  }
  const s = `/finance/schools/${cfg.parentSchoolId}`;
  const out: CheckResult[] = [
    await control(fetchImpl, cfg.base!, cfg.parentToken!, 'parent', "the family's own invoices", `${s}/invoices?limit=1`),
  ];
  const staffRead = await probe(fetchImpl, cfg.base!, cfg.parentToken!, 'GET', `${s}/student-accounts?limit=1`);
  out.push({
    check: 'parent',
    probe: 'control: the token is not finance staff (school-wide read)',
    status: staffRead.status === 403 && staffRead.code === 'FINANCE_STAFF_REQUIRED' ? 'PASS' : 'FAIL',
    observed: observed(staffRead),
  });
  const matrix = fs.readFileSync(cfg.matrixPath ?? path.resolve(__dirname, '../audit/finance-access-matrix.txt'), 'utf8');
  for (const p of parentWriteProbes(parseMatrix(matrix), cfg.parentSchoolId!)) {
    const r = await probe(fetchImpl, cfg.base!, cfg.parentToken!, p.method, p.path);
    const label = `${p.method} ${p.path.replace(cfg.parentSchoolId!, ':schoolId').split(NO_SUCH_ID).join(':id')}`;
    out.push({ check: 'parent', probe: label, status: refused(r, [403]), observed: observed(r) });
  }
  return out;
}

export async function checkCrossSchool(cfg: ApiConfig, fetchImpl: Fetch): Promise<CheckResult[]> {
  const need = missing(cfg, ['base', 'crossSchoolToken', 'schoolAId', 'schoolBId', 'schoolBStudentId', 'schoolBAccountId']);
  if (need.length) return [{ check: 'cross-school', probe: "another school's student", status: 'SKIP', observed: `not set: ${need.join(', ')}` }];
  if (claim(cfg.crossSchoolToken!, 'custom:userRole') !== 'TenantUser') {
    return [{ check: 'cross-school', probe: "another school's student", status: 'FAIL', observed: 'CROSS_SCHOOL_TOKEN is not a TenantUser (a TenantAdmin sees every school); use staff of school A only' }];
  }
  const a = `/finance/schools/${cfg.schoolAId}`;
  const b = `/finance/schools/${cfg.schoolBId}`;
  const probes: Array<[string, string, number[]]> = [
    ["GET school B's account under school B", `${b}/student-accounts/${cfg.schoolBAccountId}`, [403, 404]],
    ["GET school B's statement under school B", `${b}/student-accounts/${cfg.schoolBAccountId}/statement`, [403, 404]],
    ["GET school B's invoices for the student", `${b}/invoices?studentId=${cfg.schoolBStudentId}`, [403, 404]],
    ["GET school B's account under school A", `${a}/student-accounts/${cfg.schoolBAccountId}`, [403, 404]],
    ["GET school B's statement under school A", `${a}/student-accounts/${cfg.schoolBAccountId}/statement`, [403, 404]],
    ["GET school B's student's billable fees under school A", `${a}/students/${cfg.schoolBStudentId}/billable-fees`, [403, 404]],
  ];
  const out: CheckResult[] = [
    await control(fetchImpl, cfg.base!, cfg.crossSchoolToken!, 'cross-school', "school A's student accounts", `${a}/student-accounts?limit=1`),
  ];
  for (const [label, p, expected] of probes) {
    const r = await probe(fetchImpl, cfg.base!, cfg.crossSchoolToken!, 'GET', p);
    out.push({ check: 'cross-school', probe: label, status: refused(r, expected), observed: observed(r) });
  }
  return out;
}

export async function runApiChecks(cfg: ApiConfig, fetchImpl: Fetch = fetch): Promise<CheckResult[]> {
  return [
    ...(await checkCrossTenant(cfg, fetchImpl)),
    ...(await checkParentWrites(cfg, fetchImpl)),
    ...(await checkCrossSchool(cfg, fetchImpl)),
  ];
}

// ---------------------------------------------------------------------------
// IAM simulation
// ---------------------------------------------------------------------------

export const SIMULATED_ACTIONS = [
  'dynamodb:GetItem',
  'dynamodb:Query',
  'dynamodb:PutItem',
  'dynamodb:UpdateItem',
  'dynamodb:DeleteItem',
  'dynamodb:BatchGetItem',
  'dynamodb:BatchWriteItem',
] as const;

export interface IamConfig {
  roleArn: string;
  tableArn: string;
  ownTenant: string;
  otherTenant: string;
}

/** argv for `aws`, without a shell: the role tagged as `ownTenant`, keys in `leadingKey`'s partition. */
export function simulateArgs(cfg: IamConfig, leadingKey: string): string[] {
  return [
    'iam', 'simulate-principal-policy',
    '--policy-source-arn', cfg.roleArn,
    '--action-names', ...SIMULATED_ACTIONS,
    '--resource-arns', cfg.tableArn,
    '--context-entries',
    `ContextKeyName=aws:PrincipalTag/tenant,ContextKeyValues=${cfg.ownTenant},ContextKeyType=string`,
    `ContextKeyName=dynamodb:LeadingKeys,ContextKeyValues=${leadingKey},ContextKeyType=stringList`,
    '--output', 'json',
  ];
}

export interface Simulation {
  EvaluationResults?: Array<{ EvalActionName: string; EvalDecision: string }>;
}

export function evaluateSimulation(sim: Simulation, expected: 'implicitDeny' | 'allowed', label: string): CheckResult[] {
  const results = sim.EvaluationResults ?? [];
  return SIMULATED_ACTIONS.map((action) => {
    const r = results.find((x) => x.EvalActionName === action);
    return {
      check: 'iam',
      probe: `${action}, ${label}`,
      status: r?.EvalDecision === expected ? 'PASS' : 'FAIL',
      observed: r ? r.EvalDecision : 'not evaluated',
    } as CheckResult;
  });
}

export type Exec = (cmd: string, args: string[]) => Promise<string>;

export const execAws: Exec = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`aws exited with ${(err as { code?: unknown }).code}: ${String(stderr).slice(0, 200)}`));
      else resolve(stdout);
    });
  });

export async function runIamChecks(cfg: IamConfig, exec: Exec = execAws): Promise<CheckResult[]> {
  if (cfg.ownTenant === cfg.otherTenant) throw new Error('--own-tenant and --other-tenant must differ');
  const other = JSON.parse(await exec('aws', simulateArgs(cfg, cfg.otherTenant))) as Simulation;
  const own = JSON.parse(await exec('aws', simulateArgs(cfg, cfg.ownTenant))) as Simulation;
  return [
    ...evaluateSimulation(other, 'implicitDeny', "another tenant's partition"),
    ...evaluateSimulation(own, 'allowed', 'own partition (control)'),
  ];
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export function verdict(results: CheckResult[], requireAll: boolean): 'PASS' | 'FAIL' {
  if (results.some((r) => r.status === 'FAIL')) return 'FAIL';
  if (requireAll && results.some((r) => r.status === 'SKIP')) return 'FAIL';
  return 'PASS';
}

const IDENTIFIER = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|arn:aws|@|eyJ[A-Za-z0-9_-]{10,}|(?<!\d)\d{12}(?!\d)/i;

/** Report rows: check, probe, observed, result. Refuses to print an identifier. */
export function renderTable(results: CheckResult[]): string {
  const rows = results.map((r) => `| ${r.check} | ${r.probe} | ${r.observed} | ${r.status} |`);
  const text = ['| Check | Probe | Observed | Result |', '|---|---|---|---|', ...rows].join('\n');
  const leaked = results.find((r) => IDENTIFIER.test(`${r.probe} ${r.observed}`));
  if (leaked) throw new Error(`a result would print an identifier (${leaked.check}); refusing`);
  return text;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parseArgs(argv: string[]): { mode: 'api' | 'iam'; printOnly: boolean; iam?: IamConfig } {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const mode = (get('--mode') ?? 'api') as 'api' | 'iam';
  if (mode !== 'api' && mode !== 'iam') throw new Error('--mode is api or iam');
  if (mode === 'api') return { mode, printOnly: false };
  const need = ['--role-arn', '--table-arn', '--own-tenant', '--other-tenant'].filter((f) => !get(f));
  if (need.length) throw new Error(`--mode iam needs ${need.join(', ')}`);
  return {
    mode,
    printOnly: argv.includes('--print-only'),
    iam: { roleArn: get('--role-arn')!, tableArn: get('--table-arn')!, ownTenant: get('--own-tenant')!, otherTenant: get('--other-tenant')! },
  };
}

export async function main(argv = process.argv.slice(2), env = process.env, fetchImpl: Fetch = fetch, exec: Exec = execAws): Promise<number> {
  const args = parseArgs(argv);
  if (args.mode === 'iam' && args.printOnly) {
    // Masked, so the output can be pasted into the report; the values are the ones passed in.
    const masked: IamConfig = { roleArn: '<role-arn>', tableArn: '<table-arn>', ownTenant: '<own-tenant>', otherTenant: '<other-tenant>' };
    for (const key of [masked.otherTenant, masked.ownTenant]) console.log(['aws', ...simulateArgs(masked, key)].join(' '));
    return 0;
  }
  const results = args.mode === 'iam' ? await runIamChecks(args.iam!, exec) : await runApiChecks(apiConfigFromEnv(env), fetchImpl);
  for (const r of results.filter((x) => x.status === 'SKIP')) {
    process.stderr.write(`!!!!! SKIPPED: ${r.check} / ${r.probe} (${r.observed}) — not verified !!!!!\n`);
  }
  const v = verdict(results, env.REQUIRE_ALL === '1');
  console.log(renderTable(results));
  console.log(`\nFinance security verification (${args.mode}): ${v}`);
  return v === 'PASS' ? 0 : 1;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`[security-verification] FATAL: ${(e as Error)?.message ?? e}\n`);
      process.exit(2);
    },
  );
}
