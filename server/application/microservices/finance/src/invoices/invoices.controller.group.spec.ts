/** #1948 — the invoice list filtered by a saved group: staff only, at most 500 students, read from academics under the caller. */
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { classifyFinanceAccess } from '../common/auth/finance-access';
import { InvoicesController } from './invoices.controller';

const SCHOOL = '44444444-4444-4444-8444-444444444444';
const S1 = '55555555-5555-4555-8555-555555555551';
const S2 = '55555555-5555-4555-8555-555555555552';
const GROUP = '66666666-6666-4666-8666-666666666666';
const req = { headers: { authorization: 'Bearer jwt' } } as any;
const tenant = (globalRole: string) => ({ userId: 'caller-1', tenantId: 'tenant-1', email: '', globalRole }) as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);

function build(group: { kind: 'ok'; studentIds: string[] } | { kind: 'not_found' }, schoolRole = 'Accountant') {
  const invoicesService: any = {
    list: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    listForStudents: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    listBySchoolAndGrade: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    studentsMatchingSearch: jest.fn(async (_t: string, ids: string[]) => ids.slice(0, 1)),
  };
  const identityClient: any = {
    getFinanceAccess: jest.fn().mockResolvedValue(classifyFinanceAccess([schoolRole])),
    getLinkedStudentIds: jest.fn().mockResolvedValue([S1]),
    enforceStudentOwnership: jest.fn().mockResolvedValue(undefined),
    getGroupStudentIds: jest.fn().mockResolvedValue(group),
  };
  const controller = new InvoicesController(invoicesService, identityClient, {} as any, {} as any, {} as any, new JobsDispatcherService({}));
  return { controller, invoicesService, identityClient };
}

function callList(controller: InvoicesController, t: any, q: Record<string, string | undefined>) {
  return controller.list(
    SCHOOL, q.status, q.studentId as string, undefined as any, q.gradeLevel as string,
    undefined as any, undefined as any, undefined as any, undefined as any, t, req,
    q.search, undefined, undefined, undefined, undefined, undefined, q.groupId,
  );
}

describe('invoice list by saved group (#1948)', () => {
  it('lists the group members\' invoices through the per-student path, with the other filters', async () => {
    const { controller, invoicesService, identityClient } = build({ kind: 'ok', studentIds: [S1, S2] });
    await callList(controller, tenant('User'), { groupId: GROUP, status: 'overdue', gradeLevel: '8' });
    expect(identityClient.getGroupStudentIds).toHaveBeenCalledWith(GROUP, SCHOOL, undefined, expect.objectContaining({ tenantId: 'tenant-1' }));
    expect(invoicesService.listForStudents).toHaveBeenCalledWith(SCHOOL, [S1, S2], expect.anything(), expect.objectContaining({ status: 'overdue', gradeLevel: '8' }));
    expect(invoicesService.list).not.toHaveBeenCalled();
    expect(invoicesService.listBySchoolAndGrade).not.toHaveBeenCalled();
  });

  it('a name search narrows within the group', async () => {
    const { controller, invoicesService } = build({ kind: 'ok', studentIds: [S1, S2] });
    await callList(controller, tenant('User'), { groupId: GROUP, search: 'Ram' });
    expect(invoicesService.listForStudents.mock.calls[0][1]).toEqual([S1]);
  });

  it('an empty group reads nothing; a missing group is 404; a group over 500 is refused; studentId with groupId is refused', async () => {
    const empty = build({ kind: 'ok', studentIds: [] });
    expect(await callList(empty.controller, tenant('User'), { groupId: GROUP })).toEqual({ items: [], hasMore: false });
    expect(empty.invoicesService.listForStudents).not.toHaveBeenCalled();
    expect(await code(callList(build({ kind: 'not_found' }).controller, tenant('User'), { groupId: GROUP }))).toBe('FEE_GROUP_NOT_FOUND');
    const big = Array.from({ length: 501 }, (_, i) => `s${i}`);
    expect(await code(callList(build({ kind: 'ok', studentIds: big }).controller, tenant('User'), { groupId: GROUP }))).toBe('FEE_GROUP_TOO_LARGE');
    expect(await code(callList(build({ kind: 'ok', studentIds: [S1] }).controller, tenant('User'), { groupId: GROUP, studentId: S1 }))).toBe('STUDENT_OR_GROUP');
  });

  it('a parent never reaches the group path; they see only their own children', async () => {
    const { controller, identityClient, invoicesService } = build({ kind: 'ok', studentIds: [S1, S2] }, 'Parent');
    await callList(controller, tenant('User'), { groupId: GROUP });
    expect(identityClient.getGroupStudentIds).not.toHaveBeenCalled();
    expect(invoicesService.listForStudents.mock.calls[0][1]).toEqual([S1]);
  });
});

describe('invoice CSV export by saved group (#1948)', () => {
  const res = () => ({ setHeader: jest.fn(), on: jest.fn(), once: jest.fn(), emit: jest.fn(), write: jest.fn(), end: jest.fn() }) as any;

  it('resolves the group before any header and passes its students to the export', async () => {
    const { controller, invoicesService } = build({ kind: 'ok', studentIds: [S1] });
    invoicesService.streamInvoicesCsvRows = jest.fn(async function* () { yield 'h\n'; });
    const r = res();
    await controller.exportCsv(SCHOOL, tenant('User'), req, r, GROUP);
    expect(invoicesService.streamInvoicesCsvRows).toHaveBeenCalledWith(SCHOOL, expect.anything(), new Set([S1]));
  });

  it('a missing group is a 404 with no CSV headers sent', async () => {
    const { controller, invoicesService } = build({ kind: 'not_found' });
    invoicesService.streamInvoicesCsvRows = jest.fn();
    const r = res();
    expect(await code(controller.exportCsv(SCHOOL, tenant('User'), req, r, GROUP))).toBe('FEE_GROUP_NOT_FOUND');
    expect(r.setHeader).not.toHaveBeenCalled();
    expect(invoicesService.streamInvoicesCsvRows).not.toHaveBeenCalled();
  });
});
