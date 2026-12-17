/**
 * CORE-3.B11 (XM-06): the tenant routes act on the token's tenant; a path that
 * names another tenant is 403 TENANT_MISMATCH, and the service is never called.
 */
import { ForbiddenException } from '@nestjs/common';
import { TenantsController } from './tenants.controller';

const OWN = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER = 'aaaaaaaa-0000-4000-8000-000000000002';
const tenant = { userId: 'u', tenantId: OWN, globalRole: 'TenantAdmin', email: '' };
const req = { headers: { authorization: 'Bearer jwt' } };

function build() {
  const service = new Proxy({} as Record<string, jest.Mock>, {
    get: (target, prop: string) => (target[prop] ??= jest.fn().mockResolvedValue({ ok: true })),
  });
  return { controller: new TenantsController(service as never), service };
}

const CALLS: Array<[string, (c: TenantsController, tenantId: string) => Promise<unknown>, string]> = [
  ['GET /tenants/:tenantId', (c, t) => c.getTenant(t, tenant as never, req as never), 'getTenant'],
  ['PATCH /tenants/:tenantId', (c, t) => c.updateTenant(t, {} as never, tenant as never, req as never), 'updateTenant'],
  ['GET /tenants/:tenantId/settings', (c, t) => c.getWorkspaceSettings(t, tenant as never, req as never), 'getWorkspaceSettings'],
  ['PATCH /tenants/:tenantId/settings', (c, t) => c.updateWorkspaceSettings(t, {} as never, tenant as never, req as never), 'updateWorkspaceSettings'],
  ['PATCH /tenants/:tenantId/settings/confirm', (c, t) => c.confirmWorkspaceSettings(t, tenant as never, req as never), 'confirmWorkspaceSettings'],
  ['POST /tenants/:tenantId/onboarding/complete', (c, t) => c.completeOnboarding(t, tenant as never, req as never), 'completeOnboarding'],
];

describe('tenant routes bound to the token tenant (CORE-3.B11)', () => {
  it.each(CALLS)('%s with another tenant in the path → 403 TENANT_MISMATCH, no service call', async (_n, call, method) => {
    const { controller, service } = build();
    await expect(call(controller, OTHER)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call(controller, OTHER)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'TENANT_MISMATCH' }) });
    expect(service[method]).not.toHaveBeenCalled();
  });

  it.each(CALLS)('%s with the token tenant → reaches the service', async (_n, call, method) => {
    const { controller, service } = build();
    await expect(call(controller, OWN)).resolves.toEqual({ ok: true });
    expect(service[method].mock.calls[0][0]).toBe(OWN);
  });
});

describe('GET /tenants/my/settings ?include=switches (#2200 decision 5)', () => {
  it.each([
    [undefined, false],
    ['', false],
    ['switch', false],
    ['switches', true],
    ['lockHolders, switches', true],
  ])('include=%p → includeSwitches %p, always for the token tenant', async (include, expected) => {
    const { controller, service } = build();
    await controller.getMyWorkspaceSettings(tenant as never, req as never, include as never);
    expect(service.getMyWorkspaceSettings).toHaveBeenCalledWith(OWN, expect.objectContaining({ tenantId: OWN }), expected);
  });
});
