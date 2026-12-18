import { ExecutionContext } from '@nestjs/common';
import { PublicRoute } from '@app/auth';
import { SessionRevokedGuard } from './session-revoked.guard';
import { PlanGuard } from './plan.guard';
import { TenantsController } from '../../tenants/tenants.controller';
import { DocVerifyController } from '../../doc-verify/doc-verify.controller';
import { CalendarFeedsController } from '../../calendar-feeds/calendar-feeds.controller';

// An unsigned bearer naming any tenant: nothing verifies it on a public route.
const FORGED = `h.${Buffer.from(JSON.stringify({ sub: 'u-1', 'custom:tenantId': 'any-tenant', origin_jti: 'o-1' })).toString('base64')}.s`;

class Public {
  @PublicRoute() open() {}
  closed() {}
}

function ctx(handler: () => void): ExecutionContext {
  const request = { method: 'GET', path: '/x', headers: { authorization: `Bearer ${FORGED}` } };
  return {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => handler,
    getClass: () => Public,
  } as unknown as ExecutionContext;
}

describe('public routes skip the token-derived global guards', () => {
  const ddb = { getClient: jest.fn(), getItem: jest.fn(), queryGSI: jest.fn() };
  beforeEach(() => jest.clearAllMocks());

  it.each([
    ['SessionRevokedGuard', () => new SessionRevokedGuard(ddb as never)],
    ['PlanGuard', () => new PlanGuard(ddb as never)],
  ])('%s: a forged bearer on a public route makes no client or table call', async (_n, make) => {
    const guard = make();
    await expect(guard.canActivate(ctx(Public.prototype.open))).resolves.toBe(true);
    expect(ddb.getClient).not.toHaveBeenCalled();
    expect(ddb.getItem).not.toHaveBeenCalled();
    expect(ddb.queryGSI).not.toHaveBeenCalled();
  });

  it('SessionRevokedGuard still reads on a route that is not public', async () => {
    ddb.getClient.mockResolvedValue({});
    ddb.getItem.mockResolvedValue(null);
    ddb.queryGSI.mockResolvedValue({ items: [] });
    await new SessionRevokedGuard(ddb as never).canActivate(ctx(Public.prototype.closed));
    expect(ddb.getClient).toHaveBeenCalled();
  });
});

describe('the routes served without an authorizer carry the marker', () => {
  it.each([
    ['tenants/lookup', TenantsController.prototype.lookupBySubdomain],
    ['tenants/verify/:token', DocVerifyController.prototype.verify],
    ['calendar-feeds/:token', CalendarFeedsController.prototype.feed],
  ])('%s', (_n, handler) => {
    expect(Reflect.getMetadata('isPublic', handler)).toBe(true);
  });
});
