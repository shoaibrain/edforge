/**
 * #2362 — who reaches the billed-twice decisions. Guards run against
 * identity's real role logic (test/finance-access-harness.ts).
 */
import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { accessHarness, routesOf, SCHOOL, type SchoolRole } from '../../../../test/finance-access-harness';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { IDEMPOTENT_METADATA } from '../common/interceptors/idempotent.interceptor';
import { BilledTwiceDecisionsController } from './billed-twice-decisions.controller';
import { BilledTwiceReadGuard, BilledTwiceWriteGuard } from './billed-twice-role.guard';
import * as flags from '../common/flags/finance-flags';

const routes = Object.fromEntries(routesOf(BilledTwiceDecisionsController).map((r) => [r.name, r]));

function run(name: 'list' | 'decide', roles: SchoolRole[] | 'TenantAdmin') {
  const h = accessHarness(
    new Map<any, any>([
      [FinanceStaffGuard, (_r: Reflector, identity: any) => new FinanceStaffGuard(identity)],
      [BilledTwiceReadGuard, (_r: Reflector, identity: any) => new BilledTwiceReadGuard(identity)],
      [BilledTwiceWriteGuard, (_r: Reflector, identity: any) => new BilledTwiceWriteGuard(identity)],
    ]),
  );
  return (async () => {
    const user = roles === 'TenantAdmin' ? h.tenantAdmin() : await h.user('u-1', roles);
    return h.call(user, { controller: BilledTwiceDecisionsController, handler: routes[name].handler, params: { schoolId: SCHOOL } }, async () => undefined);
  })();
}

describe('BilledTwiceDecisionsController access (#2362)', () => {
  it('serves GET and POST at finance/schools/:schoolId/billed-twice/decisions', () => {
    expect(routes.list).toMatchObject({ method: 'GET', action: 'view' });
    expect(routes.decide).toMatchObject({ method: 'POST', action: 'edit' });
    expect(Reflect.getMetadata('path', BilledTwiceDecisionsController)).toBe('finance/schools/:schoolId/billed-twice/decisions');
  });

  it('runs PermissionGuard, FinanceStaffGuard, then the billed-twice role guard', () => {
    expect(routes.list.guards).toEqual([PermissionGuard, FinanceStaffGuard, BilledTwiceReadGuard]);
    expect(routes.decide.guards).toEqual([PermissionGuard, FinanceStaffGuard, BilledTwiceWriteGuard]);
  });

  it('POST requires an Idempotency-Key; GET does not', () => {
    const reflector = new Reflector();
    expect(reflector.get(IDEMPOTENT_METADATA, routes.decide.handler)).toBe(true);
    expect(reflector.get(IDEMPOTENT_METADATA, routes.list.handler)).toBeUndefined();
  });

  it('sits behind the finBilledTwiceDecisions switch, which is off unless set', async () => {
    const classGuards = Reflect.getMetadata(GUARDS_METADATA, BilledTwiceDecisionsController) as any[];
    expect(classGuards).toHaveLength(2);
    const Flag = classGuards[1];
    const spy = jest.spyOn(flags, 'financeFlagOn').mockResolvedValue(false);
    const ctx = { switchToHttp: () => ({ getRequest: () => ({ user: { tenantId: 't-1' } }) }) } as any;
    const err = await new Flag().canActivate(ctx).catch((e: any) => e);
    expect(err.getStatus()).toBe(404);
    expect(spy).toHaveBeenCalledWith('finBilledTwiceDecisions', 't-1');
    spy.mockResolvedValue(true);
    await expect(new Flag().canActivate(ctx)).resolves.toBe(true);
    spy.mockRestore();
  });

  describe('GET list', () => {
    it.each([['TenantAdmin'], [['Principal']], [['Accountant']], [['VicePrincipal', 'Accountant']]] as const)('%j is allowed', async (roles) => {
      expect(await run('list', roles as any)).toEqual({ allowed: true });
    });

    it('VicePrincipal is refused with 403', async () => {
      expect(await run('list', ['VicePrincipal'])).toMatchObject({ allowed: false, status: 403, code: 'BILLED_TWICE_ROLE_REQUIRED' });
    });

    it.each([[['Parent']], [['Student']], [['Teacher']], [['Teacher', 'Parent']]] as SchoolRole[][][])('%j is refused with 403', async (roles) => {
      expect(await run('list', roles)).toMatchObject({ allowed: false, status: 403 });
    });
  });

  describe('POST decide', () => {
    it.each([['TenantAdmin'], [['Accountant']], [['VicePrincipal', 'Accountant']]] as const)('%j is allowed', async (roles) => {
      expect(await run('decide', roles as any)).toEqual({ allowed: true });
    });

    it.each([[['VicePrincipal']], [['Principal']]] as SchoolRole[][][])('%j is refused with 403 (staff ask; the principal approves)', async (roles) => {
      expect(await run('decide', roles)).toMatchObject({ allowed: false, status: 403 });
    });

    it.each([[['Parent']], [['Student']], [['Teacher']]] as SchoolRole[][][])('%j is refused with 403', async (roles) => {
      expect(await run('decide', roles)).toMatchObject({ allowed: false, status: 403 });
    });
  });
});
