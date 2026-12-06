import { checkedOutput, PROBES, regionOfPool, runSmoke } from './post-deploy-readonly';

const SCHOOL = '0b3c7d9e-1f2a-4b5c-8d6e-7f8091a2b3c4';
const TENANT = '1c4d8e0f-2a3b-4c5d-9e6f-8091a2b3c4d5';
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const TOKEN = `${b64({ alg: 'none' })}.${b64({ 'custom:tenantId': TENANT })}.sig`;
const BASE = 'https://api.example.test/prod';

type Call = { url: string; method: string; body?: string };

function fakeFetch(tenant: { name?: string; tenantTag?: string }, failPath?: string) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    calls.push({ url, method: init.method, body: init.body });
    if (url.endsWith(`/tenants/${TENANT}`)) return { status: 200, text: async () => JSON.stringify(tenant) };
    if (failPath && url.includes(failPath)) return { status: 500, text: async () => JSON.stringify({ code: 'INTERNAL' }) };
    return { status: 200, text: async () => JSON.stringify({ items: [] }) };
  };
  return { calls, fetchImpl };
}

describe('post-deploy read-only smoke (#1586)', () => {
  it('declares only GET probes across identity, academics and finance', () => {
    expect(PROBES.every((p) => p.method === 'GET')).toBe(true);
    expect(new Set(PROBES.map((p) => p.service))).toEqual(new Set(['identity', 'academics', 'finance']));
  });

  it('sends GETs only, with no body, and reports every probe as passed', async () => {
    const { calls, fetchImpl } = fakeFetch({ name: 'qa-tenant', tenantTag: 'internal-dev' });
    const out = await runSmoke({ fetchImpl, base: BASE, token: TOKEN, schoolId: SCHOOL, tenantName: 'qa-tenant' });
    expect(calls.every((c) => c.method === 'GET' && c.body === undefined)).toBe(true);
    expect(calls).toHaveLength(PROBES.length + 1);
    expect(out.passed).toBe(PROBES.length);
    expect(out.lines.at(-1)).toBe(`SMOKE_RESULT passed=${PROBES.length} total=${PROBES.length}`);
    expect(calls.some((c) => c.url.includes(`/finance/schools/${SCHOOL}/fee-structures`))).toBe(true);
    expect(calls.some((c) => c.url.includes(`/academics/students?schoolId=${SCHOOL}`))).toBe(true);
  });

  it('counts a non-2xx probe as a failure', async () => {
    const { fetchImpl } = fakeFetch({ name: 'qa-tenant', tenantTag: 'internal-dev' }, '/academics/sections');
    const out = await runSmoke({ fetchImpl, base: BASE, token: TOKEN, schoolId: SCHOOL, tenantName: 'qa-tenant' });
    expect(out.passed).toBe(PROBES.length - 1);
    expect(out.lines.some((l) => l.includes('FAIL') && l.includes('/academics/sections 500 INTERNAL'))).toBe(true);
  });

  it('refuses a production tenant, or a tenant whose name does not match, before any probe', async () => {
    const prod = fakeFetch({ name: 'qa-tenant', tenantTag: 'production' });
    await expect(runSmoke({ fetchImpl: prod.fetchImpl, base: BASE, token: TOKEN, schoolId: SCHOOL, tenantName: 'qa-tenant' })).rejects.toThrow(/production/);
    expect(prod.calls).toHaveLength(1);
    const other = fakeFetch({ name: 'pilot', tenantTag: 'internal-dev' });
    await expect(runSmoke({ fetchImpl: other.fetchImpl, base: BASE, token: TOKEN, schoolId: SCHOOL, tenantName: 'qa-tenant' })).rejects.toThrow(/confirm-tenant|tenant name/);
    expect(other.calls).toHaveLength(1);
  });

  it('prints route templates only, never ids, hosts or tokens', async () => {
    const { fetchImpl } = fakeFetch({ name: 'qa-tenant', tenantTag: 'internal-dev' });
    const out = await runSmoke({ fetchImpl, base: BASE, token: TOKEN, schoolId: SCHOOL, tenantName: 'qa-tenant' });
    const text = checkedOutput(out.lines);
    expect(text).not.toContain(SCHOOL);
    expect(text).toContain('/finance/schools/{schoolId}/fee-structures');
    expect(() => checkedOutput([`GET ${BASE}/users/me 200`])).toThrow(/not sanitized/);
  });

  it('reads the region from the user pool id', () => {
    expect(regionOfPool('ap-south-1_AbC123')).toBe('ap-south-1');
    expect(() => regionOfPool('nonsense')).toThrow(/not a user pool id/);
  });
});
