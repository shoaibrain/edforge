import { BadRequestException } from '@nestjs/common';
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { classifyFinanceAccess } from '../common/auth/finance-access';
import { InvoicesController, parseInvoiceDateRange, parseInvoiceStatusQuery } from './invoices.controller';

const SCHOOL = '44444444-4444-4444-8444-444444444444';
const STUDENT = '55555555-5555-4555-8555-555555555555';
const req = { headers: { authorization: 'Bearer jwt' } } as any;
const tenant = (globalRole: string) => ({ userId: 'caller-1', tenantId: 'tenant-1', email: '', globalRole }) as any;

function build(schoolRole = 'Accountant') {
  const invoicesService: any = {
    list: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    listForStudents: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    listBySchoolAndGrade: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    totals: jest.fn().mockResolvedValue({ count: 0 }),
  };
  const identityClient: any = {
    getFinanceAccess: jest.fn().mockResolvedValue(classifyFinanceAccess([schoolRole])),
    getLinkedStudentIds: jest.fn().mockResolvedValue([STUDENT]),
    enforceStudentOwnership: jest.fn().mockResolvedValue(undefined),
  };
  const controller = new InvoicesController(
    invoicesService, identityClient, {} as any, {} as any, {} as any, new JobsDispatcherService({}),
  );
  return { controller, invoicesService };
}

function callList(controller: InvoicesController, t: any, q: Record<string, unknown>) {
  return controller.list(
    SCHOOL, q.status, q.studentId as string, q.academicYear as string, q.gradeLevel as string,
    q.billingSource as string, q.invoiceNumber as string, undefined as any, undefined as any, t, req,
    q.search as string, undefined, q.dueFrom as string, q.dueTo as string, q.issuedFrom as string, q.issuedTo as string,
  );
}

function callTotals(controller: InvoicesController, q: Record<string, string | undefined>) {
  return controller.totals(
    SCHOOL, q.status, q.studentId, q.academicYear, q.gradeLevel, q.billingSource, q.invoiceNumber, q.search,
    q.agreementChainId, q.dueFrom, q.dueTo, q.issuedFrom, q.issuedTo, q.monthBy, tenant('TenantAdmin'), req,
  );
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(BadRequestException);
    return ((err as BadRequestException).getResponse() as { code?: string }).code;
  }
  throw new Error('expected a 400');
};

describe('parseInvoiceStatusQuery', () => {
  it('a comma list or repeated parameter becomes a list of known statuses', () => {
    expect(parseInvoiceStatusQuery('issued, partially_paid,overdue')).toEqual(['issued', 'partially_paid', 'overdue']);
    expect(parseInvoiceStatusQuery(['issued', 'overdue'])).toEqual(['issued', 'overdue']);
    expect(parseInvoiceStatusQuery(undefined)).toBeUndefined();
  });

  it('refuses an unknown value in a list; a single value is checked only when strict', () => {
    expect(() => parseInvoiceStatusQuery('issued,late')).toThrow(BadRequestException);
    expect(parseInvoiceStatusQuery('late')).toBe('late');
    expect(() => parseInvoiceStatusQuery('late', true)).toThrow(BadRequestException);
    expect(parseInvoiceStatusQuery('draft', true)).toBe('draft');
  });
});

describe('parseInvoiceDateRange', () => {
  it('keeps the bounds given', () => {
    expect(parseInvoiceDateRange({ dueFrom: '2026-04-14', dueTo: '2026-04-14', issuedFrom: '', issuedTo: undefined }))
      .toEqual({ dueFrom: '2026-04-14', dueTo: '2026-04-14' });
  });

  it('400 INVALID_DATE for a bad date, INVALID_DATE_RANGE for from after to', async () => {
    const bad = (raw: Record<string, unknown>) => code((async () => parseInvoiceDateRange(raw as any))());
    expect(await bad({ dueFrom: '2026-02-30' })).toBe('INVALID_DATE');
    expect(await bad({ issuedTo: '14/04/2026' })).toBe('INVALID_DATE');
    expect(await bad({ dueFrom: '2026-05-01', dueTo: '2026-04-30' })).toBe('INVALID_DATE_RANGE');
  });
});

describe('InvoicesController.list — status list and date bounds', () => {
  it('reach every list path', async () => {
    const { controller, invoicesService } = build();
    const q = { status: 'issued,overdue', dueFrom: '2026-04-01', issuedTo: '2026-04-30' };
    const expected = { status: ['issued', 'overdue'], dueFrom: '2026-04-01', issuedTo: '2026-04-30' };

    await callList(controller, tenant('TenantUser'), q);
    await callList(controller, tenant('TenantUser'), { ...q, gradeLevel: '4' });
    const parent = build('Parent');
    await callList(parent.controller, tenant('TenantUser'), q);

    expect(invoicesService.list.mock.calls[0][2]).toMatchObject(expected);
    expect(invoicesService.listBySchoolAndGrade.mock.calls[0][3]).toMatchObject(expected);
    expect(parent.invoicesService.listForStudents.mock.calls[0][3]).toMatchObject(expected);
  });

  it('a bad bound is a 400 before any read', async () => {
    const { controller, invoicesService } = build();
    expect(await code(callList(controller, tenant('TenantAdmin'), { dueFrom: '2026-13-01' }))).toBe('INVALID_DATE');
    expect(await code(callList(controller, tenant('TenantAdmin'), { status: 'issued,unpaid' }))).toBe('INVALID_INVOICE_STATUS');
    expect(invoicesService.list).not.toHaveBeenCalled();
  });
});

describe('InvoicesController.totals', () => {
  it('passes the list filters, normalized as the list normalizes them, and monthBy', async () => {
    const { controller, invoicesService } = build();

    await callTotals(controller, {
      status: 'issued,partially_paid,overdue', gradeLevel: '4', search: '  Sita ', academicYear: '2083',
      dueFrom: '2026-04-14', dueTo: '2026-05-14', monthBy: 'issued',
    });

    expect(invoicesService.totals).toHaveBeenCalledWith(SCHOOL, expect.anything(), {
      status: ['issued', 'partially_paid', 'overdue'],
      studentId: undefined,
      academicYear: '2083',
      gradeLevel: '4',
      billingSource: undefined,
      agreementChainId: undefined,
      invoiceNumber: undefined,
      search: 'sita',
      dueFrom: '2026-04-14',
      dueTo: '2026-05-14',
    }, 'issued');
  });

  it('an invoice-number search narrows by number', async () => {
    const { controller, invoicesService } = build();
    await callTotals(controller, { search: 'inv-420' });
    expect(invoicesService.totals.mock.calls[0][2]).toMatchObject({ invoiceNumber: 'INV-420', search: undefined });
  });

  it('refuses an unknown status, monthBy or date', async () => {
    const { controller, invoicesService } = build();
    expect(await code(callTotals(controller, { status: 'late' }))).toBe('INVALID_INVOICE_STATUS');
    await expect(callTotals(controller, { monthBy: 'paid' })).rejects.toBeInstanceOf(BadRequestException);
    expect(await code(callTotals(controller, { issuedFrom: '2026-04-31' }))).toBe('INVALID_DATE');
    expect(invoicesService.totals).not.toHaveBeenCalled();
  });
});
