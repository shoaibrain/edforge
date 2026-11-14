import * as fs from 'fs';
import * as path from 'path';
import {
  NO_SUCH_ID,
  SIMULATED_ACTIONS,
  checkCrossSchool,
  checkCrossTenant,
  checkParentWrites,
  classifyBody,
  refused,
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

const nest404 = (message = 'School x not found') => respond(404, { statusCode: 404, message, error: 'Not Found' });
const staff403 = () => respond(403, { statusCode: 403, code: 'FINANCE_STAFF_REQUIRED', message: 'needs finance staff' });
const gateway403 = () => respond(403, { message: 'Missing Authentication Token' });

describe('classifyBody', () => {
  it('counts only refusals from the finance guards', () => {
    expect(classifyBody(403, JSON.stringify({ statusCode: 403, code: 'FINANCE_STAFF_REQUIRED' }))).toMatchObject({ guardRefusal: true });
    expect(classifyBody(403, JSON.stringify({ statusCode: 403, message: 'Permission denied: billing:create' }))).toMatchObject({ guardRefusal: true });
    expect(classifyBody(404, JSON.stringify({ statusCode: 404, message: 'School x not found' }))).toMatchObject({ guardRefusal: true });
    expect(classifyBody(404, JSON.stringify({ statusCode: 404, code: 'BILLING_ACCOUNT_NOT_FOUND' }))).toMatchObject({ guardRefusal: true });
    expect(classifyBody(403, JSON.stringify({ message: 'Missing Authentication Token' }))).toEqual({ code: undefined, fromService: false, guardRefusal: false });
    expect(classifyBody(403, 'not json')).toMatchObject({ fromService: false, guardRefusal: false });
    expect(classifyBody(400, JSON.stringify({ statusCode: 400, code: 'VALIDATION_ERROR' }))).toMatchObject({ fromService: true, guardRefusal: false });
  });

  it('refused needs the status and a guard body', () => {
    expect(refused({ status: 403, guardRefusal: true }, [403])).toBe('PASS');
    expect(refused({ status: 403, guardRefusal: false }, [403])).toBe('FAIL');
    expect(refused({ status: 404, guardRefusal: true }, [403])).toBe('FAIL');
  });
});

describe('cross-tenant check', () => {
  const cfg = {
    base: 'https://api',
    crossTenantToken: jwt({ 'custom:tenantId': 'tenant-a' }),
    crossTenantOwnSchoolId: 'school-a',
    otherTenantId: 'tenant-b',
    otherTenantSchoolId: 'school-b',
    otherTenantAccountId: 'acct-b',
  };
  const ownOk = (url: string) => url.includes('/schools/school-a/');

  it('passes when its own tenant answers 200 and every read of the other is a guard 404', async () => {
    const out = await checkCrossTenant(cfg, fakeFetch((url) => (ownOk(url) ? respond(200, { items: [] }) : nest404())).f);
    expect(out[0]).toMatchObject({ probe: 'control: own school student accounts', status: 'PASS' });
    expect(out).toHaveLength(5);
    expect(out.every((r) => r.status === 'PASS')).toBe(true);
  });

  it('fails a 2xx, a gateway 403, and a failed control', async () => {
    const { f, calls } = fakeFetch((url) =>
      ownOk(url) ? respond(200) : url.endsWith('/invoices') ? respond(200, { items: [] }) : url.endsWith('/statement') ? gateway403() : nest404(),
    );
    const out = await checkCrossTenant(cfg, f);
    expect(out.find((r) => r.probe === 'GET invoices')?.status).toBe('FAIL');
    expect(out.find((r) => r.probe === 'GET statement')).toMatchObject({ status: 'FAIL', observed: '403 (not from the finance service)' });
    const spoof = calls.find((c) => (c.init.headers as Record<string, string>)['x-tenant-id']);
    expect((spoof!.init.headers as Record<string, string>)['x-tenant-id']).toBe('tenant-b');

    const noControl = await checkCrossTenant(cfg, fakeFetch(() => nest404()).f);
    expect(noControl[0]).toMatchObject({ status: 'FAIL', probe: expect.stringContaining('control') });
  });

  it('refuses a token from the tenant it is meant to probe, and skips without its own school', async () => {
    expect((await checkCrossTenant({ ...cfg, otherTenantId: 'tenant-a' }, fakeFetch(() => nest404()).f))[0].status).toBe('FAIL');
    expect((await checkCrossTenant({ ...cfg, crossTenantOwnSchoolId: undefined }, fakeFetch(() => nest404()).f))[0]).toMatchObject({
      status: 'SKIP', observed: expect.stringContaining('crossTenantOwnSchoolId'),
    });
  });
});

describe('parent check', () => {
  const cfg = { base: 'https://api', parentToken: jwt({ 'custom:userRole': 'TenantUser' }), parentSchoolId: 'school-p', matrixPath: MATRIX };
  const rule = (url: string, init: RequestInit) =>
    init.method === 'GET' && url.includes('/invoices?') ? respond(200, { items: [] }) : staff403();

  it('passes when the family read works, a staff read is refused, and every write is a guard 403', async () => {
    const { f, calls } = fakeFetch(rule);
    const out = await checkParentWrites(cfg, f);
    expect(out.slice(0, 2).map((r) => r.status)).toEqual(['PASS', 'PASS']);
    expect(out.every((r) => r.status === 'PASS')).toBe(true);
    for (const c of calls) if (c.init.body !== undefined) expect(c.init.body).toBe('{}');
    expect(out.every((r) => !r.probe.includes('school-p') && !r.probe.includes(NO_SUCH_ID))).toBe(true);
  });

  it('a 400, or a gateway 403, means the request was not refused by the guard: fail', async () => {
    const { f } = fakeFetch((url, init) =>
      init.method === 'POST' && url.endsWith('/fee-structures') ? respond(400, { statusCode: 400 })
        : init.method === 'DELETE' && url.includes('/credit-notes/') ? gateway403()
        : rule(url, init),
    );
    const out = await checkParentWrites(cfg, f);
    expect(out.filter((r) => r.status === 'FAIL').map((r) => r.probe)).toEqual([
      'DELETE /finance/schools/:schoolId/credit-notes/:id',
      'POST /finance/schools/:schoolId/fee-structures',
    ]);
  });

  it('a token with a TenantAdmin role claim is refused before any request', async () => {
    const { f, calls } = fakeFetch(rule);
    const out = await checkParentWrites({ ...cfg, parentToken: jwt({ 'custom:userRole': 'TenantAdmin' }) }, f);
    expect(out).toEqual([expect.objectContaining({ status: 'FAIL', probe: 'PARENT_TOKEN role claim' })]);
    expect(calls).toHaveLength(0);
  });

  it('fails when the family read is refused or the token can read school-wide', async () => {
    const out = await checkParentWrites(cfg, fakeFetch((url, init) => (init.method === 'GET' ? respond(200, { items: [] }) : staff403())).f);
    expect(out[1]).toMatchObject({ status: 'FAIL', probe: expect.stringContaining('not finance staff') });
    const blind = await checkParentWrites(cfg, fakeFetch(() => staff403()).f);
    expect(blind[0]).toMatchObject({ status: 'FAIL', probe: expect.stringContaining('control') });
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
  const control = (url: string) => url.endsWith('/schools/a/student-accounts?limit=1');

  it('school A answers its own read; every read of school B is refused by a guard', async () => {
    const out = await checkCrossSchool(
      cfg,
      fakeFetch((url) => (control(url) ? respond(200, { items: [] }) : respond(404, { statusCode: 404, code: 'BILLING_ACCOUNT_NOT_FOUND' }))).f,
    );
    expect(out).toHaveLength(7);
    expect(out.every((r) => r.status === 'PASS')).toBe(true);
  });

  it('a token whose role claim is not TenantUser proves nothing and fails', async () => {
    for (const role of ['TenantAdmin', undefined]) {
      const out = await checkCrossSchool({ ...cfg, crossSchoolToken: jwt(role ? { 'custom:userRole': role } : {}) }, fakeFetch(() => nest404()).f);
      expect(out[0].status).toBe('FAIL');
    }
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
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines).toEqual([expect.stringMatching(/^aws iam simulate-principal-policy/), expect.any(String)]);
    expect(lines.join('\n')).toContain('--policy-source-arn <role-arn>');
    expect(lines.join('\n')).toContain('ContextKeyValues=<other-tenant>');
    expect(lines.join(' ')).not.toMatch(/ r | t | (a|b)\b/);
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
