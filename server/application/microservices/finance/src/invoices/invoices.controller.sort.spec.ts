/** `sort` on the invoice list: behind finPageReads, staff only, echoed only when the answer is ordered. */
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { classifyFinanceAccess } from '../common/auth/finance-access';
import * as flags from '../common/flags/finance-flags';
import { InvoicesController } from './invoices.controller';

const SCHOOL = '44444444-4444-4444-8444-444444444444';
const S1 = '55555555-5555-4555-8555-555555555551';
const req = { headers: { authorization: 'Bearer jwt' } } as any;
const tenant = { userId: 'caller-1', tenantId: 'tenant-1', email: '', globalRole: 'User' } as any;

function build(role = 'Accountant', ordered: unknown = { items: [], hasMore: false, sort: 'owed' }) {
  const invoicesService: any = {
    list: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    listBySchoolAndGrade: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    listForStudents: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    listSorted: jest.fn().mockResolvedValue(ordered),
  };
  const identityClient: any = {
    getFinanceAccess: jest.fn().mockResolvedValue(classifyFinanceAccess([role])),
    getLinkedStudentIds: jest.fn().mockResolvedValue([S1]),
    getGroupStudentIds: jest.fn().mockResolvedValue({ kind: 'ok', studentIds: [S1] }),
  };
  const controller = new InvoicesController(invoicesService, identityClient, {} as any, {} as any, {} as any, new JobsDispatcherService({}));
  const call = (q: { sort?: string; gradeLevel?: string; cursor?: string; groupId?: string }) => controller.list(
    SCHOOL, undefined, undefined as any, undefined as any, q.gradeLevel as string,
    undefined as any, undefined as any, undefined as any, q.cursor as string, tenant, req,
    undefined, undefined, undefined, undefined, undefined, undefined, q.groupId, q.sort,
  );
  return { call, invoicesService };
}

describe('invoice list sort', () => {
  let flag: jest.SpyInstance;
  const prevSortEnv = process.env.FINANCE_INVOICE_SERVER_SORT_ENABLED;
  beforeEach(() => {
    flag = jest.spyOn(flags, 'financeFlagOn').mockResolvedValue(true);
    process.env.FINANCE_INVOICE_SERVER_SORT_ENABLED = 'true';
  });
  afterEach(() => {
    flag.mockRestore();
    if (prevSortEnv === undefined) delete process.env.FINANCE_INVOICE_SERVER_SORT_ENABLED;
    else process.env.FINANCE_INVOICE_SERVER_SORT_ENABLED = prevSortEnv;
  });

  it('stays isolated by default even when finPageReads is on, falling back to the unsorted list', async () => {
    delete process.env.FINANCE_INVOICE_SERVER_SORT_ENABLED;
    const { call, invoicesService } = build();
    expect(await call({ sort: 'owed' })).toEqual({ items: [], hasMore: false });
    expect(invoicesService.listSorted).not.toHaveBeenCalled();
    expect(invoicesService.list).toHaveBeenCalledTimes(1);
  });

  it('orders the filtered list when explicitly opted in, grade and group included', async () => {
    const { call, invoicesService } = build();
    expect(await call({ sort: 'owed', gradeLevel: '8' })).toMatchObject({ sort: 'owed' });
    expect(invoicesService.listSorted).toHaveBeenLastCalledWith(SCHOOL, expect.anything(), expect.objectContaining({ gradeLevel: '8' }), 'owed', { limit: 50, cursor: undefined });
    await call({ sort: 'owed', groupId: 'g1' });
    expect(invoicesService.listSorted.mock.calls[1][2]).toMatchObject({ studentIds: [S1] });
    expect(invoicesService.list).not.toHaveBeenCalled();
    expect(invoicesService.listForStudents).not.toHaveBeenCalled();
  });

  it('switched off, the list is the one it was', async () => {
    flag.mockResolvedValue(false);
    const { call, invoicesService } = build();
    expect(await call({ sort: 'owed' })).toEqual({ items: [], hasMore: false });
    expect(invoicesService.listSorted).not.toHaveBeenCalled();
    expect(invoicesService.list).toHaveBeenCalled();
  });

  it('too large to order: the first page is the unsorted list, a later page is partial', async () => {
    const { call, invoicesService } = build('Accountant', null);
    expect(await call({ sort: 'owed' })).toEqual({ items: [], hasMore: false });
    expect(invoicesService.list).toHaveBeenCalledTimes(1);
    expect(await call({ sort: 'owed', cursor: 'c' })).toEqual({ items: [], hasMore: false, partial: true });
    expect(invoicesService.list).toHaveBeenCalledTimes(1);
  });

  it('a parent is never given the school-wide order', async () => {
    const { call, invoicesService } = build('Parent');
    await call({ sort: 'owed' });
    expect(invoicesService.listSorted).not.toHaveBeenCalled();
    expect(invoicesService.listForStudents).toHaveBeenCalled();
  });

  it('refuses an unknown sort', async () => {
    await expect(build().call({ sort: 'name' })).rejects.toMatchObject({ status: 400 });
  });
});
