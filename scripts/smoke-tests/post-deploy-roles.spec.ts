import { derivePassword, parseBundle, personaEmail, ROLE_MATRIX, ROLES, runRoles, type Role } from './post-deploy-roles';

const SCHOOL = '0b3c7d9e-1f2a-4b5c-8d6e-7f8091a2b3c4';
const TENANT = '1c4d8e0f-2a3b-4c5d-9e6f-8091a2b3c4d5';
const BASE = 'https://api.example.test/prod';
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims: object) => `${b64({ alg: 'none' })}.${b64(claims)}.sig`;
const ADMIN = jwt({ 'custom:tenantId': TENANT, email: 'admin@example.test' });
const personaToken = (role: Role, tenant = TENANT, email = `success+edf-agent-g1-${role}@simulator.amazonses.com`) =>
  jwt({ 'custom:tenantId': tenant, email, role });

function tokens(over: Partial<Record<Role, string>> = {}): Record<Role, string> {
  return Object.fromEntries(ROLES.map((r) => [r, over[r] ?? personaToken(r)])) as Record<Role, string>;
}

type Call = { url: string; method: string; role?: string; body?: string };

/** Answers each persona exactly as ROLE_MATRIX expects, unless `flip` names a route+role to answer the other way. */
function fakeFetch(opts: { tenantTag?: string; flip?: { path: string; role: Role }; rows?: Partial<Record<Role, number>>; allowWrite?: { method: string; role: Role }; noUnpaid?: boolean; statements?: boolean } = {}) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const token = init.headers.Authorization.replace('Bearer ', '');
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { role?: Role };
    calls.push({ url, method: init.method, role: claims.role, body: init.body });
    if (url.endsWith(`/tenants/${TENANT}`)) {
      return { status: 200, text: async () => JSON.stringify({ name: 'qa-tenant', tenantTag: opts.tenantTag ?? 'internal-dev' }) };
    }
    const path = new URL(url).pathname.replace('/prod', '').replace(SCHOOL, '{schoolId}');
    if (init.method !== 'GET') {
      const refuse = opts.allowWrite?.method === init.method && opts.allowWrite.role === claims.role;
      if (refuse) return { status: 200, text: async () => '{}' };
      const code = path.includes('/invoices/') && (claims.role === 'accountant' || claims.role === 'vice-principal') ? 'APPROVER_REQUIRED' : 'FORBIDDEN';
      return { status: 403, text: async () => JSON.stringify({ code }) };
    }
    if (opts.statements && path === '/academics/students' && claims.role === 'parent') {
      return { status: 200, text: async () => JSON.stringify({ items: [{ studentId: 'kid' }] }) };
    }
    if (opts.statements && path === '/finance/schools/{schoolId}/student-accounts' && claims.role === 'accountant') {
      const mine = new URL(url).searchParams.get('studentId');
      return { status: 200, text: async () => JSON.stringify({ items: mine ? [{ id: 'acc-own', studentId: 'kid' }] : [{ id: 'acc-other', studentId: 'x' }] }) };
    }
    if (opts.statements && path.endsWith('/statement')) {
      const own = path.includes('acc-own');
      const allow = own ? claims.role === 'parent' : false;
      return { status: allow ? 200 : 403, text: async () => '{}' };
    }
    if (path === '/finance/schools/{schoolId}/invoices' && claims.role === 'accountant') {
      return { status: 200, text: async () => JSON.stringify({ items: opts.noUnpaid ? [] : [{ invoiceId: 'inv-1', status: 'overdue' }] }) };
    }
    const probe = ROLE_MATRIX.find((p) => p.path === path);
    const role = claims.role as Role;
    let allow = probe ? probe.expect[role] === 'allow' : true;
    if (opts.flip && opts.flip.path === path && opts.flip.role === role) allow = !allow;
    if (!allow) return { status: 403, text: async () => JSON.stringify({ errorCode: 'FORBIDDEN' }) };
    const n = opts.rows?.[role] ?? (role === 'principal' ? 10 : role === 'teacher' ? 4 : 0);
    return { status: 200, text: async () => JSON.stringify({ items: Array.from({ length: n }, (_, i) => ({ i })) }) };
  };
  return { calls, fetchImpl };
}

const input = (fetchImpl: ReturnType<typeof fakeFetch>['fetchImpl'], t = tokens()) => ({
  fetchImpl,
  base: BASE,
  adminToken: ADMIN,
  tokens: t,
  schoolId: SCHOOL,
  tenantName: 'qa-tenant',
});

describe('post-deploy role retest', () => {
  it('passes every check when each role is answered as recorded, with only refused writes besides GETs', async () => {
    const { calls, fetchImpl } = fakeFetch();
    const out = await runRoles(input(fetchImpl));
    expect(out.passed).toBe(out.total);
    expect(out.total).toBe(ROLE_MATRIX.length * ROLES.length + 5 + 14);
    expect(calls.filter((c) => c.method !== 'GET').length).toBe(14);
    expect(calls.filter((c) => c.method === 'PATCH').every((c) => c.body?.includes('written_off'))).toBe(true);
    expect(out.lines.at(-1)).toBe(`ROLES_RESULT passed=${out.total} total=${out.total}`);
  });

  it('fails when a deploy lets a role read what it could not before', async () => {
    const { fetchImpl } = fakeFetch({ flip: { path: '/finance/schools/{schoolId}/payments', role: 'parent' } });
    const out = await runRoles(input(fetchImpl));
    expect(out.passed).toBe(out.total - 1);
    expect(out.lines.find((l) => l.includes('FAIL'))).toContain('parent     GET /finance/schools/{schoolId}/payments 200 (want deny)');
  });

  it('fails when a write that must be refused is allowed', async () => {
    const { fetchImpl } = fakeFetch({ allowWrite: { method: 'PATCH', role: 'vice-principal' } });
    const out = await runRoles(input(fetchImpl));
    expect(out.passed).toBe(out.total - 1);
    expect(out.lines.find((l) => l.includes('FAIL'))).toContain('vice-principal invoice write-off 200');
  });

  it('checks that a parent reads the statement of their own child and no other family', async () => {
    const { calls, fetchImpl } = fakeFetch({ statements: true });
    const out = await runRoles(input(fetchImpl));
    expect(out.passed).toBe(out.total);
    expect(out.lines.filter((l) => l.includes('statement'))).toHaveLength(5);
    expect(calls.filter((c) => c.url.endsWith('/statement')).every((c) => c.method === 'GET')).toBe(true);
  });

  it('says so when the parent has no linked child to check statements for', async () => {
    const out = await runRoles(input(fakeFetch().fetchImpl));
    expect(out.lines.some((l) => l.includes('statement checks not run'))).toBe(true);
  });

  it('skips the invoice write-off refusals when no unpaid invoice is visible', async () => {
    const { calls, fetchImpl } = fakeFetch({ noUnpaid: true });
    const out = await runRoles(input(fetchImpl));
    expect(out.passed).toBe(out.total);
    expect(out.lines.some((l) => l.includes('note no unpaid invoice'))).toBe(true);
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('fails when a scoped role sees as many students as the principal', async () => {
    const { fetchImpl } = fakeFetch({ rows: { principal: 10, parent: 10 } });
    const out = await runRoles(input(fetchImpl));
    expect(out.lines.filter((l) => l.includes('FAIL')).join('\n')).toContain('parent     GET /academics/students rows 10 < principal');
  });

  it('probes the principal\'s own school when the configured school id is not theirs', async () => {
    const real = '9d8c7b6a-1111-4222-8333-444455556666';
    const inner = fakeFetch();
    const fetchImpl = async (url: string, init: Parameters<typeof inner.fetchImpl>[1]) => {
      if (new URL(url).pathname === '/prod/schools') return { status: 200, text: async () => JSON.stringify({ items: [{ schoolId: real }] }) };
      return inner.fetchImpl(url, init);
    };
    const out = await runRoles(input(fetchImpl));
    expect(out.lines.some((l) => l.includes('note SMOKE_SCHOOL_ID'))).toBe(true);
    expect(inner.calls.some((c) => c.url.includes(real))).toBe(true);
    expect(inner.calls.some((c) => c.url.includes(SCHOOL))).toBe(false);
  });

  it('refuses a tenant that is not tagged internal-dev before any role probe', async () => {
    const { calls, fetchImpl } = fakeFetch({ tenantTag: 'production' });
    await expect(runRoles(input(fetchImpl))).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it('refuses a persona token from another tenant or a non-agent account', async () => {
    const other = fakeFetch();
    await expect(runRoles(input(other.fetchImpl, tokens({ teacher: personaToken('teacher', 'another-tenant') })))).rejects.toThrow(
      'teacher: token is not for the test tenant',
    );
    const human = fakeFetch();
    await expect(runRoles(input(human.fetchImpl, tokens({ parent: personaToken('parent', TENANT, 'someone@school.example') })))).rejects.toThrow(
      'parent: not an agent persona account',
    );
  });

  it('derives the same persona password and email as the frontend persona scripts', () => {
    // Cross-checked against edforge-saas-frontend scripts/test-personas/lib.mjs derivePassword('A'.repeat(43), 'teacher').
    expect(derivePassword('A'.repeat(43), 'teacher')).toBe('Ag7!yUmZXrPwIliPnTSn0KY3pbr-lqX8JcKG');
    expect(personaEmail('parent', 'g123')).toBe('success+edf-agent-g123-parent@simulator.amazonses.com');
  });

  it('parses the persona key and rejects malformed ones without echoing them', () => {
    const seed = 'A'.repeat(43);
    expect(parseBundle(`edfp2.g123.ap-south-1.abc123.${seed}.TOTP`)).toEqual({ generation: 'g123', region: 'ap-south-1', clientId: 'abc123', seed });
    expect(() => parseBundle('edfp2.G!.ap-south-1.abc.seed.t')).toThrow('generation is malformed');
    expect(() => parseBundle('secret-value')).toThrow('SMOKE_PERSONAS_KEY is missing or malformed');
    expect(() => parseBundle(`edfp2.g1.ap-south-1.abc.short.t`)).toThrow('seed is too short');
  });
});
