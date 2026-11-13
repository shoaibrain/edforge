/**
 * FIN-1.4 — the finance audit export is tenant-wide, so a non-admin may read
 * it only for a school where they are finance staff, and only that school's
 * events. Guards run against identity's real role logic
 * (test/finance-access-harness.ts).
 */
import { accessHarness, OTHER_SCHOOL, SCHOOL, type Principal } from '../../../../test/finance-access-harness';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { FinanceAuditController } from './audit.controller';

function setup() {
  const h = accessHarness(new Map([[FinanceStaffGuard as any, (_r: any, identity: any) => new FinanceStaffGuard(identity)]]));
  const audit = { list: jest.fn().mockResolvedValue({ items: [], hasMore: false }) };
  const controller = new FinanceAuditController(audit as any);
  const read = (user: Principal, schoolId?: string) =>
    h.call(
      user,
      {
        controller: FinanceAuditController,
        handler: FinanceAuditController.prototype.listBulkExportEvents,
        query: schoolId ? { schoolId } : {},
      },
      (tenant, req) => controller.listBulkExportEvents('', '', schoolId ?? '', '', '', '', '', tenant, req),
    );
  return { h, audit, read };
}

describe('FIN-1.4 GET /finance/audit/bulk-export', () => {
  it.each([['Parent'], ['Student'], ['Staff'], ['Teacher', 'Parent']] as const)('%s at the school is refused', async (...roles) => {
    const { h, audit, read } = setup();
    const user = await h.user('u-1', [...roles]);
    expect(await read(user, SCHOOL)).toMatchObject({ allowed: false, status: 403 });
    expect(audit.list).not.toHaveBeenCalled();
  });

  it('a Parent gets the staff guard code', async () => {
    const { h, read } = setup();
    expect(await read(await h.user('u-p', ['Parent']), SCHOOL)).toEqual({
      allowed: false,
      status: 403,
      code: 'FINANCE_STAFF_REQUIRED',
    });
  });

  it.each(['Accountant', 'Principal', 'VicePrincipal'] as const)('a %s reads their own school, filtered to it', async (role) => {
    const { h, audit, read } = setup();
    const user = await h.user('u-1', [role]);
    expect(await read(user, SCHOOL)).toEqual({ allowed: true });
    expect(audit.list).toHaveBeenCalledWith(expect.objectContaining({ schoolId: SCHOOL }), expect.anything());
  });

  it("an Accountant at another school cannot read this school's events", async () => {
    const { h, read } = setup();
    const user = await h.user('u-1', [[OTHER_SCHOOL, 'Accountant']]);
    expect(await read(user, SCHOOL)).toMatchObject({ allowed: false, status: 403 });
  });

  it('a non-admin must name a school', async () => {
    const { h, audit, read } = setup();
    const user = await h.user('u-1', ['Accountant']);
    expect(await read(user)).toMatchObject({ allowed: false, status: 400 });
    expect(audit.list).not.toHaveBeenCalled();
  });

  it('TenantAdmin reads tenant-wide, with or without a school', async () => {
    const { h, audit, read } = setup();
    expect(await read(h.tenantAdmin())).toEqual({ allowed: true });
    expect(audit.list).toHaveBeenLastCalledWith(expect.objectContaining({ schoolId: undefined }), expect.anything());
    expect(await read(h.tenantAdmin(), SCHOOL)).toEqual({ allowed: true });
  });
});
