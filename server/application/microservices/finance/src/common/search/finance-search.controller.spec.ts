import { BadRequestException, NotFoundException } from '@nestjs/common';
import { FinanceSearchController, invoiceRow, receiptRow } from './finance-search.controller';
import { InvoicesService } from '../../invoices/invoices.service';

const SCHOOL = '11111111-1111-4111-8111-111111111111';
const tenant = { userId: 'u-1', tenantId: 't-1', email: 'x@example.test', globalRole: 'TenantAdmin' };
const req = { headers: { authorization: 'Bearer jwt' } };
const invoice = {
  id: 'inv-1', invoiceNumber: 'INV-2026-0042', studentId: 's-1', studentName: 'Maya Okafor', status: 'issued',
  billingPeriod: 'January', amountDue: 4500, currency: 'USD', dueDate: '2027-01-10', isOverdue: true,
};
const invoiceFacts = { studentName: 'Maya Okafor', billingPeriod: 'January', amountDue: 4500, currency: 'USD', dueDate: '2027-01-10', status: 'issued', isOverdue: true, daysLate: 11 };
const payment = { id: 'pay-1', receiptNumber: 'RCP-2026-0007', studentId: 's-1', studentName: 'Maya Okafor', status: 'completed', payerName: 'Ruth Okafor' };

function build() {
  const invoicesService = {
    list: jest.fn().mockResolvedValue({ items: [invoice], hasMore: false }),
    schoolToday: jest.fn().mockResolvedValue('2027-01-21'),
  };
  const paymentsService = { listBySchool: jest.fn().mockResolvedValue({ items: [payment], hasMore: true }) };
  return { controller: new FinanceSearchController(invoicesService as never, paymentsService as never), invoicesService, paymentsService };
}

describe('FinanceSearchController (#2401)', () => {
  it('finds invoices by an INV number prefix on the invoice-number lookup', async () => {
    const { controller, invoicesService, paymentsService } = build();
    const res = await controller.search(SCHOOL, { q: 'inv-2026', limit: '3' }, tenant as never, req as never);
    expect(invoicesService.list).toHaveBeenCalledWith(SCHOOL, expect.anything(), { invoiceNumber: 'INV-2026', limit: 3 });
    expect(paymentsService.listBySchool).not.toHaveBeenCalled();
    expect(res).toEqual({
      schoolId: SCHOOL,
      q: 'inv-2026',
      groups: {
        invoices: { items: [{ id: 'inv-1', kind: 'invoice', schoolId: SCHOOL, title: 'INV-2026-0042', subtitle: 'Maya Okafor · issued', open: { invoiceId: 'inv-1', studentId: 's-1' }, invoice: invoiceFacts }], hasMore: false },
        receipts: { items: [], hasMore: false },
      },
    });
  });

  it('finds receipts by an RCP number prefix', async () => {
    const { controller, invoicesService, paymentsService } = build();
    const res = await controller.search(SCHOOL, { q: 'RCP-2026-0007' }, tenant as never, req as never);
    expect(paymentsService.listBySchool).toHaveBeenCalledWith(SCHOOL, expect.anything(), { search: 'RCP-2026-0007', limit: 5 });
    expect(invoicesService.list).not.toHaveBeenCalled();
    expect(res.groups.receipts).toEqual({
      items: [{ id: 'pay-1', kind: 'receipt', schoolId: SCHOOL, title: 'RCP-2026-0007', subtitle: 'Maya Okafor · completed', open: { paymentId: 'pay-1', studentId: 's-1' } }],
      hasMore: true,
    });
    expect(res.groups.invoices).toEqual({ items: [], hasMore: false });
  });

  it("finds a student's open invoices by name through the invoice list's name search, and no receipts", async () => {
    const { controller, invoicesService, paymentsService } = build();
    invoicesService.list.mockResolvedValueOnce({ items: [invoice], hasMore: true });
    const res = await controller.search(SCHOOL, { q: 'maya' }, tenant as never, req as never);
    expect(invoicesService.list).toHaveBeenCalledWith(SCHOOL, expect.anything(), { search: 'maya', status: ['issued', 'partially_paid', 'overdue'], limit: 5 });
    expect(paymentsService.listBySchool).not.toHaveBeenCalled();
    expect(res.groups).toEqual({
      invoices: { items: [expect.objectContaining({ id: 'inv-1', invoice: invoiceFacts })], hasMore: true },
      receipts: { items: [], hasMore: false },
    });
  });

  it('a receipt number reads no invoices', async () => {
    const { controller, invoicesService } = build();
    await controller.search(SCHOOL, { q: 'RCP-2026' }, tenant as never, req as never);
    expect(invoicesService.list).not.toHaveBeenCalled();
  });

  it('marks a failed group unavailable', async () => {
    const { controller, invoicesService } = build();
    invoicesService.list.mockRejectedValueOnce(new Error('boom'));
    const res = await controller.search(SCHOOL, { q: 'INV-1' }, tenant as never, req as never);
    expect(res.groups.invoices).toEqual({ items: [], hasMore: false, unavailable: true });
  });

  it.each([[{}], [{ q: 'R' }], [{ q: 'RCP', limit: 'x' }]])('refuses %j with 400 SEARCH_QUERY_INVALID', async (query) => {
    const { controller } = build();
    const err = await controller.search(SCHOOL, query, tenant as never, req as never).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'SEARCH_QUERY_INVALID' });
  });

  it('a receipt with no student names the payer', () => {
    expect(receiptRow({ ...payment, studentId: undefined, studentName: undefined } as never, SCHOOL)).toMatchObject({
      subtitle: 'Ruth Okafor · completed', open: { paymentId: 'pay-1' },
    });
  });
});

describe('FinanceSearchController switch (#2401)', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  afterEach(() => { if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved; });
  const http = { switchToHttp: () => ({ getRequest: () => ({ user: { tenantId: 't-1' } }) }) } as never;
  const switchGuard = () => {
    const guards = Reflect.getMetadata('__guards__', FinanceSearchController) ?? [];
    return guards[1] as new () => { canActivate(c: never): Promise<boolean> };
  };

  it('runs the acadSchoolSearch switch on the controller, after JwtAuthGuard and before the route\'s PermissionGuard and FinanceStaffGuard', () => {
    const guards = Reflect.getMetadata('__guards__', FinanceSearchController) ?? [];
    expect(guards).toHaveLength(2);
    expect(guards[0].name).toBe('JwtAuthGuard');
    const route = Reflect.getMetadata('__guards__', FinanceSearchController.prototype.search) ?? [];
    expect(route.map((g: { name: string }) => g.name)).toEqual(['PermissionGuard', 'FinanceStaffGuard']);
  });

  it('answers 404 FEATURE_DISABLED while acadSchoolSearch is off (the default)', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({});
    const Guard = switchGuard();
    const err = await new Guard().canActivate(http).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect((err as NotFoundException).getResponse()).toMatchObject({ code: 'FEATURE_DISABLED', params: { flag: 'acadSchoolSearch' } });
  });

  it('lets the search through once acadSchoolSearch is on for the tenant in the finance parameter', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { 'acadSchoolSearch@tenant:t-1': 'on' } });
    await expect(new (switchGuard())().canActivate(http)).resolves.toBe(true);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSchoolSearch: 'on' } });
    await expect(new (switchGuard())().canActivate(http).catch((e: unknown) => e)).resolves.toBeInstanceOf(NotFoundException);
  });

  describe('days late comes from the school\'s own day', () => {
    /** The real InvoicesService.schoolToday, with the tenant's time zone. */
    const schoolDay = (timeZone: string) =>
      InvoicesService.prototype.schoolToday.call({ identityClient: { getTenantTimezone: async () => timeZone } }, {} as never);
    const due = { ...invoice, dueDate: '2027-01-10', status: 'issued', isOverdue: undefined };

    afterEach(() => jest.useRealTimers());

    it('is not late on the due date itself, and one day late the day after', () => {
      expect(invoiceRow(due as never, SCHOOL, '2027-01-10').invoice).toMatchObject({ isOverdue: false });
      expect(invoiceRow(due as never, SCHOOL, '2027-01-10').invoice).not.toHaveProperty('daysLate');
      expect(invoiceRow(due as never, SCHOOL, '2027-01-11').invoice).toMatchObject({ isOverdue: true, daysLate: 1 });
    });

    it('a school ahead of UTC is already a day late before midnight UTC', async () => {
      jest.useFakeTimers({ now: new Date('2027-01-10T23:30:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
      const today = await schoolDay('Asia/Kathmandu');
      expect(today).toBe('2027-01-11');
      expect(invoiceRow(due as never, SCHOOL, today).invoice).toMatchObject({ isOverdue: true, daysLate: 1 });
    });

    it('a school behind UTC is not late yet after midnight UTC', async () => {
      jest.useFakeTimers({ now: new Date('2027-01-11T03:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
      const today = await schoolDay('America/New_York');
      expect(today).toBe('2027-01-10');
      expect(invoiceRow(due as never, SCHOOL, today).invoice).toMatchObject({ isOverdue: false });
      expect(invoiceRow(due as never, SCHOOL, today).invoice).not.toHaveProperty('daysLate');
    });

    it('never sends daysLate for a paid invoice, however old', () => {
      const paid = invoiceRow({ ...due, status: 'paid' } as never, SCHOOL, '2027-03-01').invoice;
      expect(paid).toMatchObject({ isOverdue: false });
      expect(paid).not.toHaveProperty('daysLate');
    });

    it('reads the school day once, and not for a receipt number', async () => {
      const { controller, invoicesService } = build();
      await controller.search(SCHOOL, { q: 'maya', limit: '5' } as never, tenant as never, req as never);
      expect(invoicesService.schoolToday).toHaveBeenCalledTimes(1);
      invoicesService.schoolToday.mockClear();
      await controller.search(SCHOOL, { q: 'RCP-2026', limit: '3' } as never, tenant as never, req as never);
      expect(invoicesService.schoolToday).not.toHaveBeenCalled();
    });
  });
});
