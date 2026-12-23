/**
 * FIN-1.2 — the write routes a parent could reach with `billing:create`
 * (discount rules, fee structures, credit notes, refunds, money requests) are finance-staff
 * only. Each route's declared guards run against identity's real role logic
 * (test/finance-access-harness.ts); the handler body is not under test.
 */
import { accessHarness, routesOf, SCHOOL, TENANT, type SchoolRole } from '../../../../test/finance-access-harness';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { DiscountRulesController } from '../discount-rules/discount-rules.controller';
import { FeeStructuresController } from '../fee-structures/fee-structures.controller';
import { CreditNotesController } from '../credit-notes/credit-notes.controller';
import { RefundsController } from '../refunds/refunds.controller';
import { MoneyRequestsController } from '../money-requests/money-requests.controller';

const CONTROLLERS = [DiscountRulesController, FeeStructuresController, CreditNotesController, RefundsController, MoneyRequestsController];

/** A route behind a finance switch also runs that switch's guard first; the switch is on here. */
const STAFF_GUARDS = new Set<unknown>([PermissionGuard, FinanceStaffGuard]);
const savedFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { [`finMoneyApprovals@tenant:${TENANT}`]: 'on' } });
});
afterAll(() => {
  if (savedFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFlags;
});

/** VicePrincipal's default billing grant is view, create, edit (identity role-assignment.entity). */
const VP_ACTIONS = new Set(['view', 'create', 'edit']);

const writeRoutes = CONTROLLERS.flatMap((controller) =>
  routesOf(controller)
    .filter((r) => r.method !== 'GET')
    .map((r) => ({ ...r, controller, label: `${controller.name}.${r.name} (${r.method} ${r.path})` })),
);

describe('FIN-1.2 finance write routes are finance-staff only', () => {
  it('covers every write route: 19 across the five controllers', () => {
    expect(writeRoutes).toHaveLength(19);
  });

  it.each(writeRoutes.map((r) => [r.label, r] as const))('%s runs PermissionGuard then FinanceStaffGuard', (_l, r) => {
    expect(r.guards.slice(-2)).toEqual([PermissionGuard, FinanceStaffGuard]);
    expect(r.guards.slice(0, -2).every((g) => !STAFF_GUARDS.has(g))).toBe(true);
  });

  describe.each(writeRoutes.map((r) => [r.label, r] as const))('%s', (_label, route) => {
    const run = async (roles: SchoolRole[] | 'TenantAdmin') => {
      const guards = new Map<any, any>([[FinanceStaffGuard, (_r: unknown, identity: any) => new FinanceStaffGuard(identity)]]);
      for (const g of route.guards) if (!STAFF_GUARDS.has(g)) guards.set(g, () => new (g as new () => unknown)());
      const h = accessHarness(guards);
      const user = roles === 'TenantAdmin' ? h.tenantAdmin() : await h.user('u-1', roles);
      return h.call(
        user,
        { controller: route.controller, handler: route.handler, params: { schoolId: SCHOOL, id: 'x-1' } },
        async () => undefined,
      );
    };

    it.each([[['Parent']], [['Student']], [['Teacher', 'Parent']], [['Staff']], [['Teacher']]] as SchoolRole[][][])(
      '%j is refused',
      async (roles) => {
        expect(await run(roles)).toMatchObject({ allowed: false, status: 403 });
      },
    );

    it.each([[['Accountant']], [['Principal']], [['Parent', 'Accountant']]] as SchoolRole[][][])(
      '%j is allowed',
      async (roles) => {
        expect(await run(roles)).toEqual({ allowed: true });
      },
    );

    it(`VicePrincipal is ${VP_ACTIONS.has(route.action!) ? 'allowed' : 'refused by the permission check'} (billing:${route.action})`, async () => {
      expect(await run(['VicePrincipal'])).toMatchObject({ allowed: VP_ACTIONS.has(route.action!) });
    });

    it('TenantAdmin is allowed', async () => {
      expect(await run('TenantAdmin')).toEqual({ allowed: true });
    });
  });

  it('a parent granted billing:create by an override is still refused, by the staff guard, with its code', async () => {
    const h = accessHarness(new Map([[FinanceStaffGuard, (_r, identity) => new FinanceStaffGuard(identity)]]));
    const parent = await h.user('u-p', ['Parent']);
    // A Parent granted billing:create by a per-assignment override still is not finance staff.
    for (const row of h.table.rows.values()) {
      if (row.userId === 'u-p') row.permissionOverrides = [{ resource: 'billing', action: 'create', effect: 'allow' }];
    }
    const create = writeRoutes.find((r) => r.controller === DiscountRulesController && r.name === 'create')!;
    expect(
      await h.call(parent, { controller: DiscountRulesController, handler: create.handler, params: { schoolId: SCHOOL } }, async () => undefined),
    ).toEqual({ allowed: false, status: 403, code: 'FINANCE_STAFF_REQUIRED' });
  });
});
