/**
 * #2357 — every money-request route, the family's plan routes and refund
 * withdraw answer 404
 * FEATURE_DISABLED while `finMoneyApprovals` is off for the tenant, for every
 * role; with it on, the route's own guards decide.
 */
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { createAccessHarness, routesOf, SCHOOL, TENANT, type SchoolRole } from '../../../../test/finance-access-harness';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { MoneyRequestsController } from '../money-requests/money-requests.controller';
import { InstalmentPlansController } from '../instalment-plans/instalment-plans.controller';
import { RefundsController } from '../refunds/refunds.controller';

type Class = new (...args: any[]) => any;
const saved = process.env.CORE_FLAGS_JSON;
const switchOn = (on: boolean) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: on ? { [`finMoneyApprovals@tenant:${TENANT}`]: 'on' } : {} });
};
afterEach(() => {
  if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved;
});

const KNOWN = new Set<unknown>([PermissionGuard, FinanceStaffGuard]);
const guardsOf = (target: object): Class[] => Reflect.getMetadata(GUARDS_METADATA, target) ?? [];

const routes = [
  ...routesOf(MoneyRequestsController).map((r) => ({ ...r, controller: MoneyRequestsController })),
  ...routesOf(InstalmentPlansController)
    .filter((r) => r.name === 'agree' || r.name === 'waiting')
    .map((r) => ({ ...r, controller: InstalmentPlansController })),
  ...routesOf(RefundsController)
    .filter((r) => r.name === 'withdraw')
    .map((r) => ({ ...r, controller: RefundsController })),
].map((r) => ({ ...r, label: `${r.controller.name}.${r.name} (${r.method} ${r.path})` }));

function harness() {
  const guards = new Map<Class, (reflector: any, identity: any) => any>([[FinanceStaffGuard, (_r, identity) => new FinanceStaffGuard(identity)]]);
  for (const r of routes) {
    for (const cls of [...guardsOf(r.controller), ...guardsOf(r.handler)]) {
      if (cls.name !== 'JwtAuthGuard' && !KNOWN.has(cls)) guards.set(cls, () => new cls());
    }
  }
  return createAccessHarness({ service: 'finance', guards, includeClassGuards: true });
}

describe('#2357 money routes behind finMoneyApprovals', () => {
  it('covers the six money-request routes, the two family plan routes and refund withdraw', () => {
    expect(routes).toHaveLength(9);
  });

  describe.each(routes.map((r) => [r.label, r] as const))('%s', (_label, route) => {
    const run = async (roles: SchoolRole[] | 'TenantAdmin') => {
      const h = harness();
      const user = roles === 'TenantAdmin' ? h.tenantAdmin() : await h.user('u-1', roles);
      return h.call(
        user,
        { controller: route.controller, handler: route.handler, params: { schoolId: SCHOOL, id: 'x-1', planId: 'x-1' }, query: { studentId: 'x-1' } },
        async () => undefined,
      );
    };

    it.each([[['Principal']], [['Accountant']], [['Parent']], ['TenantAdmin']] as Array<[SchoolRole[] | 'TenantAdmin']>)(
      'switch off: %j gets 404 FEATURE_DISABLED',
      async (roles) => {
        switchOn(false);
        expect(await run(roles)).toEqual({ allowed: false, status: 404, code: 'FEATURE_DISABLED' });
      },
    );

    it('switch on: the principal passes', async () => {
      switchOn(true);
      expect(await run(['Principal'])).toEqual({ allowed: true });
    });
  });
});
