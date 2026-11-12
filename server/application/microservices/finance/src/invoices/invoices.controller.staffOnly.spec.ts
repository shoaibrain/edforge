/**
 * Creating, previewing, bulk-generating and bulk-exporting invoices is
 * finance-staff work (FIN-1.1). Run through the routes' declared guards with
 * identity's real role logic (test/finance-access-harness.ts).
 *
 * Parent and Student hold `billing:create` (it lets them start an online
 * payment for their own invoices), so the route permission alone would let
 * them create invoices for any student in the school.
 */
import { accessHarness, SCHOOL, type SchoolRole } from '../../../../test/finance-access-harness';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { InvoicesController } from './invoices.controller';

const single = { studentId: 's-1', feeStructureIds: ['fs-1'], academicYear: '2082-83', dueDate: '2026-08-15' } as any;
const bulk = { ...single, studentIds: ['s-1'], selectionMode: 'students' } as any;
const exportDto = { format: 'zip', invoiceIds: ['inv-1'] } as any;
const res = { status: jest.fn().mockReturnThis(), setHeader: jest.fn() } as any;

function setup() {
  const h = accessHarness(new Map([[FinanceStaffGuard, (_r, identity) => new FinanceStaffGuard(identity)]]));
  const invoicesService = {
    generate: jest.fn().mockResolvedValue({ id: 'inv-1' }),
    previewInvoice: jest.fn().mockResolvedValue({ lines: [], blockers: [] }),
    generateBulk: jest.fn().mockResolvedValue({ created: [], skipped: [] }),
    assertAdHocLinesBillable: jest.fn(),
    resolveStudentIdsForBulkGenerate: jest.fn().mockResolvedValue(['s-1']),
  };
  const controller = new InvoicesController(
    invoicesService as any,
    h.identityClient,
    { create: jest.fn().mockResolvedValue({ jobId: 'job-1' }) } as any,
    {} as any,
    { run: jest.fn().mockResolvedValue(undefined) } as any,
    new JobsDispatcherService({}),
  );
  const route = (handler: (...args: any[]) => unknown) => ({
    controller: InvoicesController,
    handler,
    params: { schoolId: SCHOOL },
  });
  const routes = {
    generate: (u: any) =>
      h.call(u, route(InvoicesController.prototype.generate), (t, req) => controller.generate(SCHOOL, single, t, req)),
    preview: (u: any) =>
      h.call(u, route(InvoicesController.prototype.preview), (t, req) => controller.preview(SCHOOL, single, t as any, req)),
    bulkGenerate: (u: any) =>
      h.call(u, route(InvoicesController.prototype.bulkGenerate), (t, req) =>
        controller.bulkGenerate(SCHOOL, bulk, '', t, req, res),
      ),
    bulkPdfExport: (u: any) =>
      h.call(u, route(InvoicesController.prototype.bulkPdfExport), (t, req) =>
        controller.bulkPdfExport(SCHOOL, exportDto, t, req, res),
      ),
  };
  return { h, routes, invoicesService };
}

type Route = 'generate' | 'preview' | 'bulkGenerate' | 'bulkPdfExport';
const ROUTES: Route[] = ['generate', 'preview', 'bulkGenerate', 'bulkPdfExport'];

describe('InvoicesController — invoice creation and bulk export are finance-staff only', () => {
  const allowed: SchoolRole[][] = [['Principal'], ['VicePrincipal'], ['Accountant'], ['Parent', 'Accountant']];
  const refused: SchoolRole[][] = [['Parent'], ['Student'], ['Teacher', 'Parent'], ['Staff'], ['Teacher']];

  describe.each(ROUTES)('%s', (name) => {
    it.each(allowed.map((roles) => [roles.join('+'), roles] as const))('%s reaches the handler', async (_label, roles) => {
      const { h, routes } = setup();
      const user = await h.user('u-1', [...roles]);
      expect(await routes[name](user)).toEqual({ allowed: true });
    });

    it.each(refused.map((roles) => [roles.join('+'), roles] as const))('%s is refused', async (_label, roles) => {
      const { h, routes, invoicesService } = setup();
      const user = await h.user('u-1', [...roles]);
      const outcome = await routes[name](user);
      expect(outcome).toMatchObject({ allowed: false, status: 403 });
      expect(invoicesService.generate).not.toHaveBeenCalled();
      expect(invoicesService.previewInvoice).not.toHaveBeenCalled();
      expect(invoicesService.generateBulk).not.toHaveBeenCalled();
    });

    it('TenantAdmin reaches the handler', async () => {
      const { h, routes } = setup();
      expect(await routes[name](h.tenantAdmin())).toEqual({ allowed: true });
    });
  });

  it('a parent who holds billing:create is refused by the staff guard, with its code', async () => {
    const { h, routes } = setup();
    const parent = await h.user('u-p', ['Parent']);
    expect(await routes.generate(parent)).toEqual({ allowed: false, status: 403, code: 'FINANCE_STAFF_REQUIRED' });
  });
});
