/**
 * FIN-1.3 — school-wide finance reads (and the payment-recording and export
 * routes that used a Parent/Student denylist) are finance-staff only, while a
 * parent still reads their own child's statement. Guards run against
 * identity's real role logic (test/finance-access-harness.ts).
 */
import { accessHarness, routesOf, SCHOOL, type SchoolRole } from '../../../../test/finance-access-harness';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { StudentAccountsController } from '../student-accounts/student-accounts.controller';
import { InvoicesController } from '../invoices/invoices.controller';
import { BillableFeesController } from '../invoices/billable-fees.controller';
import { DashboardController } from '../dashboard/dashboard.controller';
import { CreditNotesController } from '../credit-notes/credit-notes.controller';
import { RefundsController } from '../refunds/refunds.controller';
import { PaymentsController } from '../payments/payments.controller';
import { FamilyBillingController } from '../family-billing/family-billing.controller';
import { StudentAgreementsController } from '../agreements/agreements.controller';
import { ApprovalsController } from '../approvals/approvals.controller';
import { FinanceSearchController } from '../common/search/finance-search.controller';

const GUARDED: Array<[any, string[]]> = [
  [StudentAccountsController, ['list', 'summary']],
  [InvoicesController, ['bulkPreview', 'exportCsv']],
  [DashboardController, ['getSummary']],
  [CreditNotesController, ['list', 'get']],
  [RefundsController, ['list', 'get']],
  [PaymentsController, ['recordManualPayment', 'listSchoolPayments', 'exportPaymentsCsv', 'getPaymentsSummary', 'bulkReceiptPdfExport']],
  [BillableFeesController, ['getBillableFees']],
  [FamilyBillingController, ['getFamilyOpenInvoices', 'getFamilySummary']],
  // FIN-AG.10 (AG-D7) — the redacted student agreement summary.
  [StudentAgreementsController, ['summaryForStudent']],
  // #2200 decision 4 — the combined waiting-for-approval read.
  [ApprovalsController, ['waiting']],
  // #2401 — the school search's invoices and receipts.
  [FinanceSearchController, ['search']],
];

const routes = GUARDED.flatMap(([controller, names]) =>
  routesOf(controller)
    .filter((r) => names.includes(r.name))
    .map((r) => ({ ...r, controller, label: `${controller.name}.${r.name} (${r.method} ${r.path})` })),
);

const VP_ACTIONS = new Set(['view', 'create', 'edit']);
const staffGuard = new Map([[FinanceStaffGuard as any, (_r: any, identity: any) => new FinanceStaffGuard(identity)]]);

describe('FIN-1.3 school-wide finance reads are finance-staff only', () => {
  it('finds every listed route', () => {
    expect(routes).toHaveLength(GUARDED.reduce((n, [, names]) => n + names.length, 0));
  });

  it.each(routes.map((r) => [r.label, r] as const))('%s runs PermissionGuard then FinanceStaffGuard', (_l, r) => {
    expect(r.guards).toEqual([PermissionGuard, FinanceStaffGuard]);
  });

  describe.each(routes.map((r) => [r.label, r] as const))('%s', (_label, route) => {
    const run = async (roles: SchoolRole[] | 'TenantAdmin') => {
      const h = accessHarness(staffGuard);
      const user = roles === 'TenantAdmin' ? h.tenantAdmin() : await h.user('u-1', roles);
      return h.call(
        user,
        { controller: route.controller, handler: route.handler, params: { schoolId: SCHOOL, id: 'x-1' }, query: { schoolId: SCHOOL } },
        async () => undefined,
      );
    };

    it.each([[['Parent']], [['Student']], [['Teacher', 'Parent']], [['Staff']]] as SchoolRole[][][])(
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

    it(`VicePrincipal follows its billing grant (billing:${route.action})`, async () => {
      expect(await run(['VicePrincipal'])).toMatchObject({ allowed: VP_ACTIONS.has(route.action!) });
    });

    it('TenantAdmin is allowed', async () => {
      expect(await run('TenantAdmin')).toEqual({ allowed: true });
    });
  });

  describe("a parent's own child's statement", () => {
    const account = { accountId: 'acc-1', studentId: 'own-child' };
    const setup = () => {
      const h = accessHarness(staffGuard);
      const statements = { getStatement: jest.fn().mockResolvedValue({ lines: [] }) };
      const controller = new StudentAccountsController(
        { getByAccountId: jest.fn().mockResolvedValue(account) } as any,
        statements as any,
        h.identityClient,
      );
      const read = (user: any) =>
        h.call(
          user,
          { controller: StudentAccountsController, handler: StudentAccountsController.prototype.getStatement, params: { schoolId: SCHOOL, accountId: 'acc-1' } },
          (tenant, req) => controller.getStatement(SCHOOL, 'acc-1', '', '', tenant, req),
        );
      return { h, read };
    };

    it('a Parent reads it', async () => {
      const { h, read } = setup();
      const parent = await h.user('u-p', ['Parent']);
      h.linkStudents('u-p', ['own-child']);
      expect(await read(parent)).toEqual({ allowed: true });
    });

    it("a Parent cannot read another family's", async () => {
      const { h, read } = setup();
      const parent = await h.user('u-p', ['Parent']);
      h.linkStudents('u-p', ['other-child']);
      expect(await read(parent)).toMatchObject({ allowed: false, status: 403 });
    });

    it('a Staff user cannot read it (FINANCE_STAFF_REQUIRED)', async () => {
      const { h, read } = setup();
      const staff = await h.user('u-s', ['Staff']);
      expect(await read(staff)).toEqual({ allowed: false, status: 403, code: 'FINANCE_STAFF_REQUIRED' });
    });

    it('an Accountant reads it', async () => {
      const { h, read } = setup();
      expect(await read(await h.user('u-a', ['Accountant']))).toEqual({ allowed: true });
    });
  });
});
