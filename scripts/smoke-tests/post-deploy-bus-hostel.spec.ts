import { hostelProration, runBusHostel } from './post-deploy-bus-hostel';
import { Recorder } from './lib/qa-harness';

const jwt = (claims: Record<string, unknown>) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

describe('post-deploy-bus-hostel guard', () => {
  const base = { base: 'https://api.test', busSchoolId: 's', childId: 'c', driverStaffId: 'd', hostelSchoolId: 'h', hostelYearId: 'y', hostelYearLabel: 'L', confirm: 'test-tenant' };

  it('refuses a driver token of another tenant before any write', async () => {
    const calls: string[] = [];
    const fetchImpl = async (url: string, init?: { method?: string }) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      return { status: 200, text: async () => JSON.stringify({ name: 'test-tenant', tenantTag: 'internal-dev' }) };
    };
    const own = jwt({ 'custom:tenantId': 't1', 'custom:userRole': 'Teacher' });
    await expect(runBusHostel({
      ...base,
      fetchImpl,
      tokens: { admin: jwt({ 'custom:tenantId': 't1', 'custom:userRole': 'TenantAdmin' }), driver: jwt({ 'custom:tenantId': 't2', 'custom:userRole': 'Teacher' }), parent: own, student: own },
    })).rejects.toThrow(/driver token belongs to another tenant/);
    expect(calls.filter((c) => !c.startsWith('GET'))).toEqual([]);
  });

  it('refuses an admin-role token used as the parent', async () => {
    const fetchImpl = async () => ({ status: 200, text: async () => JSON.stringify({ name: 'test-tenant', tenantTag: 'internal-dev' }) });
    const admin = jwt({ 'custom:tenantId': 't1', 'custom:userRole': 'TenantAdmin' });
    const ok = jwt({ 'custom:tenantId': 't1', 'custom:userRole': 'Teacher' });
    await expect(runBusHostel({ ...base, fetchImpl, tokens: { admin, driver: ok, parent: admin, student: ok } })).rejects.toThrow(/parent token is a TenantAdmin/);
  });
});

describe('hostel proration step', () => {
  const input = { hostelYearLabel: 'L' } as any;
  const run = async (total: number) => {
    const rec = new Recorder();
    const admin = { post: async () => ({ status: 200, body: { total, blockers: [] } }) } as any;
    // 2027-01-22: 10 of 31 days, a fee of 100 -> 32.26
    await hostelProration(rec, input, admin, { sid: 's', studentId: 'st', feeId: 'f', today: '2027-01-22' });
    return rec.checks.map((c) => c.verdict);
  };

  it('passes for the fee in full (flag off) and for the days of the stay (flag on), and fails for anything else', async () => {
    expect(await run(100)).toEqual(['pass', 'pass']);
    expect(await run(32.26)).toEqual(['pass', 'pass']);
    expect(await run(50)).toEqual(['pass', 'fail']);
  });
});
