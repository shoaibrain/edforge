/** A family's list reads every label the asked year is stored under, and shows its current name. */
import { InvoicesController } from './invoices.controller';

const SCHOOL_ID = 'school-uuid';
const tenant = { userId: 'user-1', tenantId: 'tenant-uuid', email: 'p@test.com', globalRole: 'TenantUser' } as any;
const req = { headers: { authorization: 'Bearer jwt' }, ip: '10.0.0.1' } as any;
const LABELS = ['Year now', 'ay-1', 'Old name'];

function makeController() {
  const invoicesService = {
    yearLabels: jest.fn().mockResolvedValue(LABELS),
    inCurrentYearNames: jest.fn(async (_s: string, items: any[]) => items.map((i) => ({ ...i, academicYear: 'Year now' }))),
    listForStudents: jest.fn().mockResolvedValue({ items: [{ id: 'inv-1', academicYear: 'Old name' }], hasMore: false }),
    studentsMatchingSearch: jest.fn(),
  };
  const identity = {
    getFinanceAccess: jest.fn().mockResolvedValue('family'),
    enforceStudentOwnership: jest.fn().mockResolvedValue(undefined),
    getLinkedStudentIds: jest.fn().mockResolvedValue(['s1', 's2']),
  };
  const controller = new InvoicesController(
    invoicesService as any, identity as any, {} as any, {} as any, {} as any, {} as any,
  );
  return { controller, invoicesService };
}

describe("a family's list and the academic year", () => {
  it.each([
    ['one child', 's1', ['s1']],
    ['all their children', undefined, ['s1', 's2']],
  ])('%s', async (_who, studentId, ids) => {
    const { controller, invoicesService } = makeController();

    const none = undefined as any;
    const out = await controller.list(SCHOOL_ID, none, studentId as any, 'Year now', none, none, none, none, none, tenant, req);

    expect(invoicesService.listForStudents).toHaveBeenCalledWith(
      SCHOOL_ID, ids, expect.anything(), expect.objectContaining({ academicYear: 'Year now', academicYearLabels: LABELS }),
    );
    expect(out.items[0].academicYear).toBe('Year now');
  });
});
