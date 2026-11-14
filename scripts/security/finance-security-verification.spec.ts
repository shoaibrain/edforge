import * as fs from 'fs';
import * as path from 'path';
import {
  NO_SUCH_ID,
  SIMULATED_ACTIONS,
  checkCrossSchool,
  checkCrossTenant,
  checkParentWrites,
  evaluateSimulation,
  main,
  parentWriteProbes,
  parseArgs,
  parseMatrix,
  renderTable,
  runIamChecks,
  simulateArgs,
  verdict,
  type CheckResult,
  type Fetch,
  type Simulation,
} from './finance-security-verification';

const jwt = (claims: Record<string, unknown>) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const respond = (status: number, body: unknown = {}) =>
  ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) }) as unknown as Response;

/** A fetch that answers by a rule and records every call. */
function fakeFetch(rule: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return rule(url, init);
  }) as unknown as Fetch;
  return { f, calls };
}

const SCHOOL = 'school-a';
const MATRIX = path.resolve(__dirname, '../audit/finance-access-matrix.txt');

describe('route matrix', () => {
  const routes = parseMatrix(fs.readFileSync(MATRIX, 'utf8'));

  it('reads every line of the real matrix', () => {
    expect(routes.length).toBeGreaterThan(50);
    expect(routes.every((r) => ['staff', 'family', 'permission', 'authn', 'internal'].includes(r.tier))).toBe(true);
  });

  it('probes every staff-only write, never a read or a family route, with no path parameter left', () => {
    const probes = parentWriteProbes(routes, SCHOOL);
    const staffWrites = routes.filter((r) => r.tier === 'staff' && r.method !== 'GET');
    expect(probes).toHaveLength(staffWrites.length);
    expect(probes.some((p) => p.method === 'GET')).toBe(false);
    expect(probes.some((p) => p.path.endsWith('/payments/initiate'))).toBe(false);
    expect(probes.every((p) => !p.path.includes(':'))).toBe(true);
    expect(probes).toContainEqual({ method: 'POST', path: `/finance/schools/${SCHOOL}/payments/${NO_SUCH_ID}/refund` });
    expect(probes).toContainEqual({ method: 'PUT', path: `/finance/schools/${SCHOOL}/payment-gateways/esewa` });
  });
});

describe('cross-tenant check', () => {
  const cfg = {
    base: 'https://api',
    crossTenantToken: jwt({ 'custom:tenantId': 'tenant-a' }),
    otherTenantId: 'tenant-b',
    otherTenantSchoolId: 'school-b',
    otherTenantAccountId: 'acct-b',
  };

  it('passes on 403/404 and fails on any 2xx', async () => {
    const pass = await checkCrossTenant(cfg, fakeFetch(() => respond(404, { code: 'SCHOOL_NOT_FOUND' })).f);
    expect(pass.every((r) => r.status === 'PASS')).toBe(true);
    const { f, calls } = fakeFetch((url) => (url.endsWith('/invoices') ? respond(200, { items: [] }) : respond(403)));
    const out = await checkCrossTenant(cfg, f);
    expect(out.find((r) => r.probe === 'GET invoices')?.status).toBe('FAIL');
    const spoof = calls.find((c) => (c.init.headers as Record<string, string>)['x-tenant-id']);
    expect((spoof!.init.headers as Record<string, string>)['x-tenant-id']).toBe('tenant-b');
  });

  it('refuses a token from the tenant it is meant to probe', async () => {
    const out = await checkCrossTenant({ ...cfg, otherTenantId: 'tenant-a' }, fakeFetch(() => respond(404)).f);
    expect(out[0].status).toBe('FAIL');
  });
});

describe('parent check', () => {
  const cfg = { base: 'https://api', parentToken: jwt({ 'custom:userRole': 'Parent' }), parentSchoolId: 'school-p', matrixPath: MATRIX };

  it('passes only when every write is 403, and sends empty bodies', async () => {
    const { f, calls } = fakeFetch(() => respond(403, { code: 'FINANCE_STAFF_ONLY' }));
    const out = await checkParentWrites(cfg, f);
    expect(out.every((r) => r.status === 'PASS')).toBe(true);
    for (const c of calls) if (c.init.body !== undefined) expect(c.init.body).toBe('{}');
    expect(out.every((r) => !r.probe.includes('school-p') && !r.probe.includes(NO_SUCH_ID))).toBe(true);
  });

  it('a 400 means the guard let the request through: fail', async () => {
    const { f } = fakeFetch((url, init) => (init.method === 'POST' && url.endsWith('/fee-structures') ? respond(400) : respond(403)));
    const out = await checkParentWrites(cfg, f);
    expect(out.filter((r) => r.status === 'FAIL').map((r) => r.probe)).toEqual(['POST /finance/schools/:schoolId/fee-structures']);
  });
});

describe('cross-school check', () => {
  const cfg = {
    base: 'https://api',
    crossSchoolToken: jwt({ 'custom:userRole': 'TenantUser' }),
    schoolAId: 'a',
    schoolBId: 'b',
    schoolBStudentId: 'st-b',
    schoolBAccountId: 'acct-b',
  };

  it('every read of school B is refused', async () => {
    const out = await checkCrossSchool(cfg, fakeFetch(() => respond(404, { code: 'BILLING_ACCOUNT_NOT_FOUND' })).f);
    expect(out).toHaveLength(6);
    expect(out.every((r) => r.status === 'PASS')).toBe(true);
  });

  it('a TenantAdmin token proves nothing and fails', async () => {
    const out = await checkCrossSchool({ ...cfg, crossSchoolToken: jwt({ 'custom:userRole': 'TenantAdmin' }) }, fakeFetch(() => respond(404)).f);
    expect(out[0].status).toBe('FAIL');
  });
});

describe('IAM simulation', () => {
  const cfg = { roleArn: 'role', tableArn: 'table', ownTenant: 'tenant-a', otherTenant: 'tenant-b' };
  const sim = (decision: string): Simulation => ({
    EvaluationResults: SIMULATED_ACTIONS.map((EvalActionName) => ({ EvalActionName, EvalDecision: decision })),
  });

  it('tags the role as its own tenant and names the partition key to test', () => {
    const args = simulateArgs(cfg, 'tenant-b');
    expect(args.slice(0, 2)).toEqual(['iam', 'simulate-principal-policy']);
    expect(args).toContain('ContextKeyName=aws:PrincipalTag/tenant,ContextKeyValues=tenant-a,ContextKeyType=string');
    expect(args).toContain('ContextKeyName=dynamodb:LeadingKeys,ContextKeyValues=tenant-b,ContextKeyType=stringList');
    for (const a of SIMULATED_ACTIONS) expect(args).toContain(a);
  });

  it('passes on implicitDeny for the other tenant and allowed for its own', async () => {
    const exec = jest.fn(async (_cmd: string, args: string[]) =>
      JSON.stringify(args.some((a) => a.includes('LeadingKeys,ContextKeyValues=tenant-b')) ? sim('implicitDeny') : sim('allowed')),
    );
    const out = await runIamChecks(cfg, exec);
    expect(out).toHaveLength(2 * SIMULATED_ACTIONS.length);
    expect(out.every((r) => r.status === 'PASS')).toBe(true);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls[0][0]).toBe('aws');
  });

  it('fails when another tenant is allowed, or the control is denied', () => {
    expect(evaluateSimulation(sim('allowed'), 'implicitDeny', 'x').every((r) => r.status === 'FAIL')).toBe(true);
    expect(evaluateSimulation(sim('implicitDeny'), 'allowed', 'x').every((r) => r.status === 'FAIL')).toBe(true);
    expect(evaluateSimulation({}, 'implicitDeny', 'x')[0]).toMatchObject({ status: 'FAIL', observed: 'not evaluated' });
  });

  it('refuses the same tenant on both sides', async () => {
    await expect(runIamChecks({ ...cfg, otherTenant: 'tenant-a' }, jest.fn())).rejects.toThrow(/differ/);
  });

  it('--print-only prints the commands and runs nothing', async () => {
    const exec = jest.fn();
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const code = await main(
      ['--mode', 'iam', '--print-only', '--role-arn', 'r', '--table-arn', 't', '--own-tenant', 'a', '--other-tenant', 'b'],
      {}, jest.fn() as never, exec,
    );
    expect(code).toBe(0);
    expect(exec).not.toHaveBeenCalled();
    expect(log.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/^aws iam simulate-principal-policy/), expect.any(String)]);
    log.mockRestore();
  });
});

describe('output', () => {
  const pass: CheckResult = { check: 'parent', probe: 'POST x', status: 'PASS', observed: '403' };
  const skip: CheckResult = { check: 'cross-tenant', probe: 'y', status: 'SKIP', observed: 'not set' };

  it('a skip passes unless REQUIRE_ALL; a fail always fails', () => {
    expect(verdict([pass, skip], false)).toBe('PASS');
    expect(verdict([pass, skip], true)).toBe('FAIL');
    expect(verdict([{ ...pass, status: 'FAIL' }], false)).toBe('FAIL');
  });

  it('renders a report table and refuses to print an identifier', () => {
    expect(renderTable([pass])).toContain('| parent | POST x | 403 | PASS |');
    expect(() => renderTable([{ ...pass, observed: '12345678-1234-4234-8234-123456789012' }])).toThrow(/identifier/);
    expect(() => renderTable([{ ...pass, observed: 'arn:aws:iam::x' }])).toThrow(/identifier/);
  });

  it('parses the modes', () => {
    expect(parseArgs([])).toEqual({ mode: 'api', printOnly: false });
    expect(() => parseArgs(['--mode', 'iam'])).toThrow(/--role-arn/);
    expect(() => parseArgs(['--mode', 'x'])).toThrow(/api or iam/);
  });

  it('api mode with nothing set skips every check loudly and passes only without REQUIRE_ALL', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const err = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const f = jest.fn();
    expect(await main([], {}, f as never)).toBe(0);
    expect(await main([], { REQUIRE_ALL: '1' }, f as never)).toBe(1);
    expect(f).not.toHaveBeenCalled();
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toMatch(/SKIPPED: cross-tenant/);
    log.mockRestore();
    err.mockRestore();
  });
});
