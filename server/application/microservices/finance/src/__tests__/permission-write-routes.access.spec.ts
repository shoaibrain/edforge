/**
 * Review A5 — the finance writes that were decided by @RequirePermission alone
 * (invoice edit and issue, bulk issue and cancel, payment void, refund and
 * reconcile, previous balance, agreements, gateway settings, credit-note
 * create and apply, opt-in fee assignments) are finance-staff
 * only, so a permission override granted to a non-finance role does not reach
 * them. Guards run against identity's real role logic
 * (test/finance-access-harness.ts); the handler body is not under test.
 */
import { accessHarness, routesOf, SCHOOL, TENANT, type SchoolRole } from '../../../../test/finance-access-harness';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { AgreementsController } from '../agreements/agreements.controller';
import { CreditNotesController } from '../credit-notes/credit-notes.controller';
import { FeeAssignmentsController } from '../fee-assignments/fee-assignments.controller';
import { InvoicesController } from '../invoices/invoices.controller';
import { PaymentsController } from '../payments/payments.controller';
import { PaymentGatewaysController } from '../payment-gateways/payment-gateways.controller';
import { StudentAccountsController } from '../student-accounts/student-accounts.controller';

type Controller = abstract new (...args: any[]) => unknown;

const TARGETS: Array<[Controller, string[]]> = [
  [AgreementsController, ['create', 'update', 'cancel', 'activate']],
  [CreditNotesController, ['create', 'apply']],
  [FeeAssignmentsController, ['bulk', 'end']],
  [InvoicesController, ['update', 'issue', 'adjustCharge', 'bulkIssue', 'bulkCancelDrafts']],
  [PaymentsController, ['voidPayment', 'refundPayment', 'reconcilePayment']],
  [PaymentGatewaysController, ['save']],
  [StudentAccountsController, ['setOpeningBalance']],
];

const routes = TARGETS.flatMap(([controller, names]) =>
  routesOf(controller)
    .filter((r) => names.includes(r.name))
    .map((r) => ({ ...r, controller, label: `${controller.name}.${r.name} (${r.method} ${r.path})` })),
);

/** VicePrincipal's default billing grant is view, create, edit (identity role-assignment.entity). */
const VP_ACTIONS = new Set(['view', 'create', 'edit']);

const staffHarness = () => accessHarness(new Map([[FinanceStaffGuard, (_r, identity) => new FinanceStaffGuard(identity)]]));

describe('review A5 — permission-tier finance writes are finance-staff only', () => {
  it('covers the 18 routes', () => {
    expect(routes.map((r) => r.label)).toHaveLength(18);
  });

  it.each(routes.map((r) => [r.label, r] as const))('%s runs PermissionGuard then FinanceStaffGuard', (_l, r) => {
    expect(r.guards).toEqual([PermissionGuard, FinanceStaffGuard]);
  });

  describe.each(routes.map((r) => [r.label, r] as const))('%s', (_label, route) => {
    const run = async (roles: SchoolRole[] | 'TenantAdmin') => {
      const h = staffHarness();
      const user = roles === 'TenantAdmin' ? h.tenantAdmin() : await h.user('u-1', roles);
      return h.call(
        user,
        { controller: route.controller as any, handler: route.handler, params: { schoolId: SCHOOL, id: 'x-1' } },
        async () => undefined,
      );
    };

    it.each([[['Parent']], [['Student']], [['Teacher', 'Parent']], [['Staff']], [['Teacher']]] as SchoolRole[][][])(
      '%j is refused',
      async (roles) => {
        expect(await run(roles)).toMatchObject({ allowed: false, status: 403 });
      },
    );

    it.each([[['Accountant']], [['Principal']]] as SchoolRole[][][])('%j is allowed', async (roles) => {
      expect(await run(roles)).toEqual({ allowed: true });
    });

    it(`VicePrincipal is ${VP_ACTIONS.has(route.action!) ? 'allowed' : 'refused by the permission check'} (billing:${route.action})`, async () => {
      expect(await run(['VicePrincipal'])).toMatchObject({ allowed: VP_ACTIONS.has(route.action!) });
    });

    it('TenantAdmin is allowed', async () => {
      expect(await run('TenantAdmin')).toEqual({ allowed: true });
    });

    it(`a Staff user granted billing:${route.action} by override is still refused by the staff guard`, async () => {
      const h = staffHarness();
      const adminCtx = { ...h.tenantAdmin(), jwtToken: 'admin-jwt' } as any;
      await h.roles.assignRole(
        'u-override',
        {
          schoolId: SCHOOL,
          role: 'Staff',
          permissionOverrides: [{ resource: 'billing', action: route.action, effect: 'allow' }],
        } as any,
        adminCtx,
      );
      const user = { userId: 'u-override', tenantId: TENANT, email: 'u-override@example.com', globalRole: 'User' };
      expect(
        await h.call(user as any, { controller: route.controller as any, handler: route.handler, params: { schoolId: SCHOOL } }, async () => undefined),
      ).toEqual({ allowed: false, status: 403, code: 'FINANCE_STAFF_REQUIRED' });
    });
  });
});
