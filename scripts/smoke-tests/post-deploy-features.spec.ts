import { FEATURES, parseArgs, QA_TAG, runFeatures, selected } from './post-deploy-features';
import { checkedOutput } from './post-deploy-readonly';

const SCHOOL = '0b3c7d9e-1f2a-4b5c-8d6e-7f8091a2b3c4';
const TENANT = '1c4d8e0f-2a3b-4c5d-9e6f-8091a2b3c4d5';
const STUDENT = '2d5e9f10-3b4c-4d5e-8f60-9102b3c4d5e6';
const NEW_ID = '3e6f0a21-4c5d-4e6f-9a71-a213c4d5e6f7';
const STAFF = '4f7a1b32-5d6e-4f70-8b82-b324d5e6f708';
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const TOKEN = `${b64({ alg: 'none' })}.${b64({ 'custom:tenantId': TENANT })}.sig`;
const BASE = 'https://api.example.test/prod';

type Call = { url: string; method: string; body?: unknown; auth?: string };
type Reply = { status: number; body?: unknown };
type Route = (call: Call) => Reply | undefined;

function fakeApi(opts: { tenant?: object; route?: Route } = {}) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const call = { url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers.Authorization };
    calls.push(call);
    const reply = ((): Reply => {
      if (url.endsWith(`/tenants/${TENANT}`)) return { status: 200, body: opts.tenant ?? { name: 'Scoggins', tenantTag: 'internal-dev' } };
      const custom = opts.route?.(call);
      if (custom) return custom;
      if (url.includes('/tenants/sign-in-config')) {
        return url.includes('subdomain=qa-pack-check') ? { status: 200, body: { userPoolId: 'p', appClientId: 'c', region: 'r', migrating: false } } : { status: 400, body: {} };
      }
      if (url.includes('include=documents')) return { status: 200, body: { items: [{ studentId: STUDENT, documentTypes: [] }] } };
      if (url.includes(`/schools/${SCHOOL}/staff?`)) return { status: 200, body: { items: [{ staffId: STAFF }] } };
      if (url.includes('/academics/students?')) return { status: 200, body: { items: [{ studentId: STUDENT }] } };
      if (url.endsWith(`/schools/${SCHOOL}`)) return { status: 200, body: { enabledGradeLevels: ['1', '2'] } };
      if (url.includes('include=setup')) return { status: 200, body: { setup: { steps: new Array(8).fill({ done: true }), doneCount: 8 } } };
      if (url.includes('/import/jobs/')) return { status: 404, body: { code: 'NOT_FOUND' } };
      if (url.includes('/section-attendance/scans')) return { status: 400, body: { code: 'VALIDATION_FAILED' } };
      if (url.includes('/photo')) return { status: call.method === 'POST' ? 400 : 404, body: {} };
      if (url.includes('/grade-sheets')) return { status: 400, body: { code: 'VALIDATION_FAILED' } };
      if (url.includes('/documents/') && url.endsWith('/restore')) return { status: 404, body: { code: 'NOT_FOUND' } };
      if (url.endsWith('/data-exports/latest')) return { status: 404 };
      if (url.includes('/public-inquiries/') || url.includes('/admit?')) return { status: 404, body: { statusCode: 404, errorCode: 'NOT_FOUND' } };
      if (url.includes('/inquiries/public-link') && init.method === 'DELETE') return { status: 204 };
      if (init.method === 'POST') return { status: 201, body: { tagId: NEW_ID, groupId: NEW_ID, vehicleId: NEW_ID, inquiryId: NEW_ID, path: '/public-inquiries/x', noticeId: NEW_ID, ptmId: NEW_ID, version: 1 } };
      if (init.method === 'PATCH' || init.method === 'DELETE') return { status: 200, body: {} };
      return { status: 200, body: { items: [{ tagId: NEW_ID }] } };
    })();
    return { status: reply.status, text: async () => (reply.body === undefined ? '' : JSON.stringify(reply.body)) };
  };
  return { calls, fetchImpl };
}

const run = (fetchImpl: ReturnType<typeof fakeApi>['fetchImpl'], extra: Record<string, unknown> = {}) =>
  runFeatures({ fetchImpl, base: BASE, token: TOKEN, schoolId: SCHOOL, tenantName: 'Scoggins', runId: 'ABC123', today: '2026-12-17', ...extra });

describe('post-deploy feature pack', () => {
  it('reads only by default: its POSTs are the built-to-fail probes, and every feature passes', async () => {
    const { calls, fetchImpl } = fakeApi();
    const out = await run(fetchImpl);
    const writes = calls.filter((c) => c.method !== 'GET');
    expect(writes.map((c) => new URL(c.url).pathname.replace(/[0-9a-f-]{36}/g, '{id}'))).toEqual([
      '/prod/public-inquiries/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      '/prod/academics/inquiries/{id}/admit',
      '/prod/academics/students/import/jobs/{id}/undo',
      '/prod/academics/section-attendance/scans',
      '/prod/academics/students/{id}/documents/{id}/restore',
      '/prod/academics/students/{id}/photo',
      '/prod/academics/sections/{id}/grade-sheets',
    ]);
    expect(writes.find((c) => c.url.includes('/import/jobs/'))?.body).toEqual({ schoolId: SCHOOL, dryRun: true });
    expect(out.failed).toBe(0);
    expect(out.checks.filter((c) => c.verdict === 'skip').map((c) => c.detail)).toEqual(['no principal token (SMOKE_PRINCIPAL_*)', 'no principal token (SMOKE_PRINCIPAL_*)']);
    expect(out.lines.at(-1)).toMatch(/^FEATURES_RESULT passed=\d+ failed=0 skipped=2 total=\d+$/);
    expect(new Set(out.checks.map((c) => c.area))).toEqual(new Set(FEATURES.map((f) => f.key)));
  });

  it('a flag that is off is a skip, and a path API Gateway lacks is NOT_DEPLOYED', async () => {
    const { fetchImpl } = fakeApi({
      route: (c) => {
        if (c.url.includes('/academics/library/')) return { status: 409, body: { code: 'LIBRARY_DISABLED' } };
        if (/\/academics\/inquiries(\?|\/summary)/.test(c.url)) return { status: 403, body: { message: 'Missing Authentication Token' } };
        return undefined;
      },
    });
    const out = await run(fetchImpl);
    expect(out.checks.filter((c) => c.area === 'library').every((c) => c.verdict === 'skip' && /flag off/.test(c.detail!))).toBe(true);
    expect(out.checks.filter((c) => c.area === 'inquiries').map((c) => c.detail)).toEqual(['403 NOT_DEPLOYED', '403 NOT_DEPLOYED']);
    expect(out.failed).toBe(2);
  });

  it('fails a setup overview that is not eight steps', async () => {
    const { fetchImpl } = fakeApi({ route: (c) => (c.url.includes('include=setup') ? { status: 200, body: { setup: { steps: [] } } } : undefined) });
    const out = await run(fetchImpl, { only: ['onboarding'] });
    expect(out.checks[0]).toMatchObject({ verdict: 'fail', detail: '200 setup.steps is not 8 steps' });
  });

  it('--writes creates QA records and cleans every one up, even when a check in between fails', async () => {
    const { calls, fetchImpl } = fakeApi({
      route: (c) => (c.method === 'GET' && /\/groups\/[0-9a-f-]{36}\/members/.test(c.url) ? { status: 500, body: { code: 'INTERNAL' } } : undefined),
    });
    const out = await run(fetchImpl, { writes: true });
    const did = (method: string, re: RegExp) => calls.some((c) => c.method === method && re.test(c.url));
    expect(did('PATCH', /\/tags\/[0-9a-f-]{36}$/)).toBe(true);
    expect(did('DELETE', /\/groups\/[0-9a-f-]{36}$/)).toBe(true);
    expect(did('PATCH', /\/transport\/vehicles\/[0-9a-f-]{36}\?/)).toBe(true);
    expect(did('PATCH', /\/inquiries\/[0-9a-f-]{36}\?/)).toBe(true);
    expect(did('PATCH', /\/notices\/[0-9a-f-]{36}\?/)).toBe(true);
    expect(did('PATCH', /\/ptm\/[0-9a-f-]{36}\?/)).toBe(true);
    expect(calls.find((c) => c.method === 'PATCH' && /\/ptm\//.test(c.url))?.body).toMatchObject({ title: expect.stringContaining('retired') });
    expect(calls.find((c) => c.method === 'POST' && /\/ptm\?/.test(c.url))?.body).toMatchObject({ open: false, date: '2027-12-17' });
    const bodies = calls.filter((c) => c.method !== 'GET').map((c) => c.body as Record<string, unknown> | undefined);
    expect(bodies.find((b) => b?.status === 'archived')).toBeDefined();
    expect(bodies.find((b) => b?.stage === 'lost')).toBeDefined();
    expect(bodies.find((b) => b?.action === 'withdraw')).toBeDefined();
    expect(bodies.find((b) => b?.isActive === false)).toBeDefined();
    const notice = bodies.find((b) => b?.audience === 'staff');
    expect(notice).toMatchObject({ publish: true, publishAt: '2027-12-17T00:00:00.000Z' });
    expect(out.checks.find((c) => c.name === 'GET /groups/{groupId}/members')).toMatchObject({ verdict: 'fail' });
    expect(calls.some((c) => c.url.endsWith('/data-exports') && c.method === 'POST')).toBe(false);
    expect(calls.find((c) => c.method === 'POST' && c.url.endsWith('/inquiries/public-link'))?.body).toEqual({ schoolId: SCHOOL });
    expect(did('DELETE', /\/inquiries\/public-link\?/)).toBe(true);
    expect(calls.filter((c) => c.url.includes('/public-inquiries/')).every((c) => c.auth === undefined)).toBe(true);
  });

  it('reuses the one archived QA tag instead of creating a new one each run', async () => {
    const { calls, fetchImpl } = fakeApi({
      route: (c) => (c.method === 'GET' && c.url.includes('/tags?includeArchived=true') ? { status: 200, body: { items: [{ tagId: NEW_ID, name: QA_TAG, status: 'archived' }] } } : undefined),
    });
    await run(fetchImpl, { writes: true, only: ['tags-groups'] });
    expect(calls.some((c) => c.method === 'POST' && /\/tags$/.test(c.url))).toBe(false);
    const patches = calls.filter((c) => c.method === 'PATCH' && c.url.includes('/tags/')).map((c) => (c.body as { status: string }).status);
    expect(patches).toEqual(['active', 'archived']);
  });

  it('sends the public sign-in config read with no token, and principal reads with the principal token', async () => {
    const PRINCIPAL = `${b64({ alg: 'none' })}.${b64({ 'custom:tenantId': TENANT, 'custom:userRole': 'TenantUser' })}.sig`;
    const { calls, fetchImpl } = fakeApi();
    const out = await run(fetchImpl, { only: ['sign-in-config', 'principal-staff'], principalToken: PRINCIPAL });
    expect(out.failed).toBe(0);
    expect(calls.filter((c) => c.url.includes('sign-in-config')).map((c) => c.auth)).toEqual([undefined, undefined]);
    expect(calls.filter((c) => c.url.endsWith(`/staff/${STAFF}`) || c.url.endsWith(`/schools/${SCHOOL}/staff`)).every((c) => c.auth === `Bearer ${PRINCIPAL}`)).toBe(true);
    const OTHER = `${b64({ alg: 'none' })}.${b64({ 'custom:tenantId': NEW_ID, 'custom:userRole': 'TenantUser' })}.sig`;
    await expect(run(fakeApi().fetchImpl, { principalToken: OTHER })).rejects.toThrow(/another tenant/);
  });

  it('fails a sign-in config answer that carries more than the pool', async () => {
    const { fetchImpl } = fakeApi({ route: (c) => (c.url.includes('qa-pack-check') ? { status: 200, body: { userPoolId: 'p', appClientId: 'c', region: 'r', tenantId: TENANT } } : undefined) });
    const out = await run(fetchImpl, { only: ['sign-in-config'] });
    expect(out.checks[0].verdict).toBe('fail');
  });

  it('runs no writes for a feature whose reads did not pass', async () => {
    const { calls, fetchImpl } = fakeApi({ route: (c) => (c.url.includes('/transport/') ? { status: 409, body: { code: 'TRANSPORT_DISABLED' } } : undefined) });
    const out = await run(fetchImpl, { writes: true, only: ['transport'] });
    expect(calls.some((c) => c.method === 'POST' && c.url.includes('/transport/'))).toBe(false);
    expect(out.checks.at(-1)).toMatchObject({ name: 'writes', verdict: 'skip' });
  });

  it('asks for a data export only with --export', async () => {
    const { calls, fetchImpl } = fakeApi();
    await run(fetchImpl, { only: ['data-export'], exportRun: true });
    expect(calls.filter((c) => c.method === 'POST').map((c) => new URL(c.url).pathname)).toEqual(['/prod/data-exports']);
  });

  it('refuses a tenant that is not the named internal-dev tenant', async () => {
    await expect(run(fakeApi({ tenant: { name: 'Pilot', tenantTag: 'production' } }).fetchImpl)).rejects.toThrow(/production/);
    await expect(run(fakeApi({ tenant: { name: 'Other', tenantTag: 'internal-dev' } }).fetchImpl)).rejects.toThrow(/confirm-tenant/);
  });

  it('selects by merge-order step; the no-route features always run', () => {
    expect(selected({ through: '3' }).map((f) => f.key)).toEqual(['library', 'transport', 'inquiries', 'inquiry-public-link', 'student-photo', 'grade-sheet-batch', 'missing-papers', 'principal-staff', 'function-only']);
    expect(selected({ through: '9d' }).map((f) => f.step)).toContain('9c');
    expect(selected({ only: ['notices'] }).map((f) => f.key)).toEqual(['notices']);
    expect(() => selected({ through: '8' as never })).toThrow(/--through/);
    expect(() => selected({ only: ['nope'] })).toThrow(/unknown feature/);
    expect(parseArgs(['--through', '9a', '--writes', '--only', 'tags-groups, notices'])).toEqual({ through: '9a', only: ['tags-groups', 'notices'], writes: true, exportRun: false });
  });

  it('prints no id, host or token', async () => {
    const out = await run(fakeApi().fetchImpl, { writes: true });
    expect(() => checkedOutput(out.lines)).not.toThrow();
    expect(out.lines.join('\n')).not.toMatch(new RegExp(`${SCHOOL}|${STUDENT}|${NEW_ID}|example\\.test`));
  });
});
