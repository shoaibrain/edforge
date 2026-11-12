/**
 * How a user with several roles at one school passes the finance checks.
 * Executed against identity's real role logic (assign, getRole,
 * checkPermission) and finance's real guards and controllers; see
 * test/finance-access-harness.ts and docs/finance/spikes/fin-1.0-multi-role-access.md.
 *
 * Written by the FIN-1.0 spike to record the behaviour it found; each
 * Sprint 1 task that closes a gap updates the expectation it changes.
 */
import { accessHarness, SCHOOL } from '../../../../test/finance-access-harness';
import { InvoicesController } from '../invoices/invoices.controller';
import { DiscountRulesController } from '../discount-rules/discount-rules.controller';
import { StudentAccountsController } from '../student-accounts/student-accounts.controller';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';

describe('multi-role users and the finance checks', () => {
  let h: ReturnType<typeof accessHarness>;
  let invoices: InvoicesController;
  let discountRules: DiscountRulesController;
  let accounts: StudentAccountsController;

  beforeEach(() => {
    h = accessHarness(new Map([[FinanceStaffGuard, (_r, identity) => new FinanceStaffGuard(identity)]]));
    invoices = new InvoicesController(
      { previewInvoice: jest.fn().mockResolvedValue({}) } as any,
      h.identityClient,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    discountRules = new DiscountRulesController({ create: jest.fn().mockResolvedValue({}) } as any);
    accounts = new StudentAccountsController(
      { list: jest.fn().mockResolvedValue({ items: [], hasMore: false }) } as any,
      {} as any,
      h.identityClient,
    );
  });

  const previewInvoice = (user: any) =>
    h.call(
      user,
      { controller: InvoicesController, handler: InvoicesController.prototype.preview, params: { schoolId: SCHOOL } },
      (tenant, req) => invoices.preview(SCHOOL, {} as any, tenant as any, req),
    );
  const createDiscountRule = (user: any) =>
    h.call(
      user,
      { controller: DiscountRulesController, handler: DiscountRulesController.prototype.create, params: { schoolId: SCHOOL } },
      (tenant, req) => discountRules.create(SCHOOL, {} as any, tenant, req),
    );
  const listAccounts = (user: any) =>
    h.call(
      user,
      { controller: StudentAccountsController, handler: StudentAccountsController.prototype.list, params: { schoolId: SCHOOL } },
      (tenant, req) => accounts.list(SCHOOL, '', '', '', '', '', tenant, req),
    );

  it('identity stores a Teacher+Parent user with primary role Teacher; finance reads both roles', async () => {
    await h.user('u-tp', ['Parent', 'Teacher']);
    const ctx = { tenantId: h.tenantAdmin().tenantId, userId: 'u-tp', email: '', role: 'User', jwtToken: 'user-jwt' } as any;
    expect(await h.identityClient.getUserRole('u-tp', SCHOOL, ctx)).toEqual({ role: 'Teacher' });
    expect(await h.identityClient.getSchoolRoles('u-tp', SCHOOL, ctx)).toEqual(['Parent', 'Teacher']);
  });

  it('Parent is the least senior role, so it is never the primary role of a user who holds another', async () => {
    for (const other of ['Teacher', 'Staff', 'Nurse', 'Counselor', 'Student'] as const) {
      await h.user(`u-${other}`, ['Parent', other]);
      const row = await h.roles.getRole(`u-${other}`, SCHOOL, { tenantId: h.tenantAdmin().tenantId } as any);
      expect(row.role).toBe(other);
    }
  });

  describe('a Parent-only user', () => {
    it('is refused invoice preview by FinanceStaffGuard (FIN-1.1)', async () => {
      const parent = await h.user('u-p', ['Parent']);
      expect(await previewInvoice(parent)).toEqual({ allowed: false, status: 403, code: 'FINANCE_STAFF_REQUIRED' });
    });

    it('is refused discount-rule create, although billing:create is a Parent default (FIN-1.2)', async () => {
      const parent = await h.user('u-p', ['Parent']);
      expect(await createDiscountRule(parent)).toEqual({ allowed: false, status: 403, code: 'FINANCE_STAFF_REQUIRED' });
    });

    it('is refused the school-wide student-account list, although it holds billing:view (FIN-1.3)', async () => {
      const parent = await h.user('u-p', ['Parent']);
      expect(await listAccounts(parent)).toEqual({ allowed: false, status: 403, code: 'FINANCE_STAFF_REQUIRED' });
    });
  });

  describe('a Teacher+Parent user', () => {
    it('is refused invoice preview: FinanceStaffGuard reads every role, and neither is finance staff (FIN-1.1)', async () => {
      const user = await h.user('u-tp', ['Parent', 'Teacher']);
      expect(await previewInvoice(user)).toEqual({ allowed: false, status: 403, code: 'FINANCE_STAFF_REQUIRED' });
    });

    it('is refused discount-rule create (FIN-1.2) and the school-wide account list (FIN-1.3)', async () => {
      const user = await h.user('u-tp', ['Parent', 'Teacher']);
      expect(await createDiscountRule(user)).toEqual({ allowed: false, status: 403, code: 'FINANCE_STAFF_REQUIRED' });
      expect(await listAccounts(user)).toEqual({ allowed: false, status: 403, code: 'FINANCE_STAFF_REQUIRED' });
    });
  });

  it('a Teacher-only user is refused at the permission check: Teacher holds no billing permission', async () => {
    const teacher = await h.user('u-t', ['Teacher']);
    expect(await previewInvoice(teacher)).toMatchObject({ allowed: false, status: 403 });
    expect(await listAccounts(teacher)).toMatchObject({ allowed: false, status: 403 });
  });

  it('a Staff user is refused the school-wide account list (FIN-1.3) and invoice preview', async () => {
    const staff = await h.user('u-s', ['Staff']);
    expect(await listAccounts(staff)).toEqual({ allowed: false, status: 403, code: 'FINANCE_STAFF_REQUIRED' });
    expect(await previewInvoice(staff)).toMatchObject({ allowed: false, status: 403 });
  });

  it('an Accountant reaches all three', async () => {
    const accountant = await h.user('u-a', ['Accountant']);
    expect(await previewInvoice(accountant)).toEqual({ allowed: true });
    expect(await createDiscountRule(accountant)).toEqual({ allowed: true });
    expect(await listAccounts(accountant)).toEqual({ allowed: true });
  });
});
