/**
 * #2361 — who may run the duplicate check on a run's drafts: whoever may
 * bulk-issue (billing:edit, finance staff), only while `finDraftDuplicates`
 * is on for the tenant. Run through the route's declared guards with
 * identity's real role logic (test/finance-access-harness.ts).
 */
import { accessHarness, SCHOOL, TENANT, type SchoolRole } from '../../../../test/finance-access-harness';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { DraftDuplicatesFlagGuard, InvoicesController } from './invoices.controller';

const withFlags = (finance: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance }); };

function setup() {
  const h = accessHarness(new Map<any, any>([
    [FinanceStaffGuard, (_r: unknown, identity: any) => new FinanceStaffGuard(identity)],
    [DraftDuplicatesFlagGuard, () => new DraftDuplicatesFlagGuard()],
  ]));
  const invoicesService = { draftDuplicates: jest.fn().mockResolvedValue({ items: [] }) };
  const controller = new InvoicesController(
    invoicesService as any, h.identityClient, {} as any, {} as any, {} as any, new JobsDispatcherService({}),
  );
  const call = (u: any, grade: any = '4', period: any = 'Mangsir 2083', year?: string) =>
    h.call(u, { controller: InvoicesController, handler: InvoicesController.prototype.draftDuplicates, params: { schoolId: SCHOOL } },
      (t, req) => controller.draftDuplicates(SCHOOL, grade, period, year as any, t as any, req));
  return { h, call, invoicesService };
}

describe('InvoicesController.draftDuplicates — #2361', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  beforeEach(() => withFlags({ [`finDraftDuplicates@tenant:${TENANT}`]: 'on' }));
  afterEach(() => { if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved; });

  const allowed: SchoolRole[][] = [['Principal'], ['Accountant']];
  const refused: SchoolRole[][] = [['VicePrincipal'], ['Parent'], ['Student'], ['Teacher'], ['Staff']];

  it.each(allowed.map((r) => [r.join('+'), r] as const))('%s reaches the handler', async (_l, roles) => {
    const { h, call, invoicesService } = setup();
    expect(await call(await h.user('u-1', [...roles]))).toEqual({ allowed: true });
    expect(invoicesService.draftDuplicates).toHaveBeenCalledWith(SCHOOL, { gradeLevel: '4', billingPeriod: 'Mangsir 2083' }, expect.anything());
  });

  it('the tenant admin reaches the handler', async () => {
    const { h, call } = setup();
    expect(await call(await h.persona('TenantAdmin'))).toEqual({ allowed: true });
  });

  it.each(refused.map((r) => [r.join('+'), r] as const))('%s is refused', async (_l, roles) => {
    const { h, call, invoicesService } = setup();
    expect(await call(await h.user('u-1', [...roles]))).toMatchObject({ allowed: false, status: 403 });
    expect(invoicesService.draftDuplicates).not.toHaveBeenCalled();
  });

  it('answers 404 FEATURE_DISABLED while the switch is off, even for the principal', async () => {
    withFlags({});
    const { h, call, invoicesService } = setup();
    expect(await call(await h.user('u-1', ['Principal']))).toMatchObject({ allowed: false, status: 404, code: 'FEATURE_DISABLED' });
    expect(invoicesService.draftDuplicates).not.toHaveBeenCalled();
  });

  it('refuses a missing grade or period with 400, and trims what it passes on', async () => {
    const { h, call, invoicesService } = setup();
    const u = await h.user('u-1', ['Accountant']);
    expect(await call(u, '')).toMatchObject({ allowed: false, status: 400, code: 'GRADE_LEVEL_REQUIRED' });
    expect(await call(u, '4', '  ')).toMatchObject({ allowed: false, status: 400, code: 'BILLING_PERIOD_REQUIRED' });
    expect(await call(u, ' 4 ', ' Mangsir 2083 ', ' 2083 ')).toEqual({ allowed: true });
    expect(invoicesService.draftDuplicates).toHaveBeenLastCalledWith(
      SCHOOL, { gradeLevel: '4', billingPeriod: 'Mangsir 2083', academicYear: '2083' }, expect.anything(),
    );
  });
});
