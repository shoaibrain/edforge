import { runBusHostel } from './post-deploy-bus-hostel';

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
