/** Every operator route that bills resolves the year first; a client cannot set the year id. */
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { InvoicesController } from './invoices.controller';

const SCHOOL_ID = 'school-uuid';
const tenant = { userId: 'user-1', tenantId: 'tenant-uuid', email: 'op@test.com', globalRole: 'TenantAdmin' } as any;
const req = { headers: { authorization: 'Bearer jwt' }, ip: '10.0.0.1' } as any;
const res = { status: jest.fn() } as any;
const RESOLVED = { academicYear: 'Year now', academicYearId: 'ay-1' };

function makeController() {
  const invoicesService = {
    inBillingYear: jest.fn(async (_s: string, dto: Record<string, unknown>) => ({ ...dto, ...RESOLVED })),
    generate: jest.fn().mockResolvedValue({ id: 'inv-1' }),
    previewInvoice: jest.fn().mockResolvedValue({}),
    generateBulk: jest.fn().mockResolvedValue({}),
    assertAdHocLinesBillable: jest.fn(),
    assertBulkRequestBillable: jest.fn().mockResolvedValue(undefined),
    resolveStudentIdsForBulkGenerate: jest.fn().mockResolvedValue(['s1']),
  };
  const jobs = { create: jest.fn().mockResolvedValue({ jobId: 'job-1' }) };
  const dispatcher = { dispatch: jest.fn().mockResolvedValue(undefined) };
  const controller = new InvoicesController(
    invoicesService as any, {} as any, jobs as any, {} as any, {} as any,
    dispatcher as unknown as JobsDispatcherService,
  );
  return { controller, invoicesService, dispatcher };
}

const dto = () =>
  ({ studentId: 'student-uuid', feeStructureIds: ['fs-1'], academicYear: 'Old name', dueDate: '2026-08-15', academicYearId: 'typed-by-client' }) as any;

describe('InvoicesController — the academic year of a new bill', () => {
  it.each(['generate', 'preview'] as const)('%s: strips a client year id, then bills the resolved year', async (route) => {
    const { controller, invoicesService } = makeController();

    await controller[route](SCHOOL_ID, dto(), tenant, req);

    expect(invoicesService.inBillingYear.mock.calls[0][1].academicYearId).toBeUndefined();
    const service = route === 'generate' ? invoicesService.generate : invoicesService.previewInvoice;
    expect(service).toHaveBeenCalledWith(SCHOOL_ID, expect.objectContaining(RESOLVED), expect.anything());
  });

  it('bulk, run at once: passes the resolved year', async () => {
    const { controller, invoicesService } = makeController();

    await controller.bulkGenerate(SCHOOL_ID, dto(), undefined as any, tenant, req, res);

    expect(invoicesService.generateBulk).toHaveBeenCalledWith(SCHOOL_ID, expect.objectContaining(RESOLVED), expect.anything());
  });

  it('bulk, run as a job: the job carries the resolved year', async () => {
    const { controller, dispatcher } = makeController();

    await controller.bulkGenerate(SCHOOL_ID, dto(), 'true', tenant, req, res);

    expect(dispatcher.dispatch.mock.calls[0][0].input).toMatchObject(RESOLVED);
  });
});
