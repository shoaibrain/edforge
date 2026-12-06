/// <reference types="node" />
/**
 * Read-only post-deploy smoke — `npm run smoke:post-deploy` (#1586).
 *
 * Run by the CodeBuild deploy runner at the end of every MODE=deploy build
 * (scripts/deploy/codebuild-run.sh `smoke`), and by hand the same way.
 *
 * It signs in the internal test tenant's TenantAdmin with USER_PASSWORD_AUTH,
 * refuses a tenant tagged anything but internal-dev (or whose name is not
 * SMOKE_TENANT_NAME), then sends GETs only, across identity, academics and
 * finance, on one school. Output is one line per probe (route template,
 * status, time) and a closing `SMOKE_RESULT passed=<n> total=<m>` line. No id,
 * host, email or token is printed; the output is checked before it is written.
 * Exit 1 when sign-in, the guard or any probe fails.
 *
 * Inputs (environment, never committed):
 *   EDFORGE_API_BASE   API-B invoke URL (shared-infra-stack TenantApiLambdaUrl)
 *   SMOKE_USER_POOL_ID tenant-template-stack-basic TenantUserpoolId
 *   SMOKE_CLIENT_ID    tenant-template-stack-basic UserPoolClientId
 *   SMOKE_USERNAME, SMOKE_PASSWORD, SMOKE_SCHOOL_ID, SMOKE_TENANT_NAME
 */
import { CognitoIdentityProviderClient, InitiateAuthCommand } from '@aws-sdk/client-cognito-identity-provider';
import { Api, assertTestTenant, FetchLike, ok, sanitizationIssues, tenantOfToken } from './lib/qa-harness';

export interface Probe {
  service: 'identity' | 'academics' | 'finance';
  method: 'GET';
  /** Route template; `{schoolId}` is filled from SMOKE_SCHOOL_ID. */
  path: string;
  query?: Record<string, 'schoolId'>;
}

export const PROBES: readonly Probe[] = [
  { service: 'identity', method: 'GET', path: '/users/me' },
  { service: 'identity', method: 'GET', path: '/schools/{schoolId}' },
  { service: 'identity', method: 'GET', path: '/tenants/my/settings' },
  { service: 'academics', method: 'GET', path: '/academics/students', query: { schoolId: 'schoolId' } },
  { service: 'academics', method: 'GET', path: '/academics/sections', query: { schoolId: 'schoolId' } },
  { service: 'finance', method: 'GET', path: '/finance/schools/{schoolId}/fee-structures' },
  { service: 'finance', method: 'GET', path: '/finance/schools/{schoolId}/student-accounts/summary' },
];

export interface SmokeInput {
  fetchImpl: FetchLike;
  base: string;
  token: string;
  schoolId: string;
  tenantName: string;
}

export interface SmokeOutcome {
  lines: string[];
  passed: number;
  total: number;
}

export async function runSmoke(input: SmokeInput): Promise<SmokeOutcome> {
  const api = new Api(input.fetchImpl, input.base, input.token);
  const tenant = await api.get<{ name?: string; tenantTag?: string }>(`/tenants/${tenantOfToken(input.token)}`);
  assertTestTenant(ok(tenant) ? tenant.body : undefined, input.tenantName);

  const lines: string[] = [];
  let passed = 0;
  for (const p of PROBES) {
    const path = p.path.replace('{schoolId}', encodeURIComponent(input.schoolId));
    const query = p.query ? Object.fromEntries(Object.keys(p.query).map((k) => [k, input.schoolId])) : undefined;
    const r = await api.get(path, query);
    if (ok(r)) passed += 1;
    lines.push(`  ${ok(r) ? 'pass' : 'FAIL'} ${p.service.padEnd(9)} ${p.method} ${p.path} ${r.status}${r.code ? ` ${r.code}` : ''} ${r.ms}ms`);
  }
  lines.push(`SMOKE_RESULT passed=${passed} total=${PROBES.length}`);
  return { lines, passed, total: PROBES.length };
}

/** Throws rather than print a line that carries an id, host, email or token. */
export function checkedOutput(lines: string[]): string {
  const text = lines.join('\n');
  const issues = sanitizationIssues(text);
  if (issues.length) throw new Error(`smoke output is not sanitized: it contains ${issues.join(', ')}`);
  return text;
}

/** `ap-south-1_AbC123` → `ap-south-1`. */
export function regionOfPool(poolId: string): string {
  const region = poolId.split('_')[0];
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) throw new Error('SMOKE_USER_POOL_ID is not a user pool id');
  return region;
}

export async function signIn(poolId: string, clientId: string, username: string, password: string): Promise<string> {
  const client = new CognitoIdentityProviderClient({ region: regionOfPool(poolId) });
  const res = await client.send(
    new InitiateAuthCommand({ AuthFlow: 'USER_PASSWORD_AUTH', ClientId: clientId, AuthParameters: { USERNAME: username, PASSWORD: password } }),
  );
  if (res.ChallengeName) throw new Error(`sign-in returned the ${res.ChallengeName} challenge; the smoke user must sign in with a password alone`);
  const token = res.AuthenticationResult?.IdToken;
  if (!token) throw new Error('sign-in returned no id token');
  return token;
}

const REQUIRED = ['EDFORGE_API_BASE', 'SMOKE_USER_POOL_ID', 'SMOKE_CLIENT_ID', 'SMOKE_USERNAME', 'SMOKE_PASSWORD', 'SMOKE_SCHOOL_ID', 'SMOKE_TENANT_NAME'] as const;

async function main(): Promise<number> {
  const missing = REQUIRED.filter((k) => !process.env[k]);
  if (missing.length) {
    console.error(`smoke: missing ${missing.join(', ')}`);
    return 1;
  }
  const env = process.env as Record<(typeof REQUIRED)[number], string>;
  const token = await signIn(env.SMOKE_USER_POOL_ID, env.SMOKE_CLIENT_ID, env.SMOKE_USERNAME, env.SMOKE_PASSWORD);
  const outcome = await runSmoke({
    fetchImpl: fetch as unknown as FetchLike,
    base: env.EDFORGE_API_BASE,
    token,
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
      console.error(`smoke: ${sanitizationIssues(message).length ? 'failed (message withheld: not sanitized)' : message}`);
      console.log('SMOKE_RESULT passed=0 total=' + PROBES.length);
      process.exit(1);
    },
  );
}
