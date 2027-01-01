/** #2674 — Collections narrowed to one of the school's terms. */

import { dashboardSummarySchema } from '@aibrains/shared-types';
import { DashboardService } from './dashboard.service';
import type { RequestContext } from '../common/entities/base.entity';

const CTX: RequestContext = { userId: 'u', tenantId: 'tenant-a', email: 'e@example.com', role: 'TenantAdmin', jwtToken: 'jwt' };
const SCHOOL = 'school-a';
const saved = process.env.CORE_FLAGS_JSON;
const pageReads = (on: boolean) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: on ? { 'finPageReads@tenant:tenant-a': 'on' } : {} });
};
afterAll(() => { process.env.CORE_FLAGS_JSON = saved; });

const bill = (invoiceId: string, issuedDate: string, grandTotal: number) => ({
  invoiceId, invoiceNumber: invoiceId, studentId: invoiceId, studentName: invoiceId, academicYear: '2026-27', status: 'issued', grandTotal,
  amountPaid: 0, amountDue: grandTotal, issuedDate, dueDate: '2099-01-01', createdAt: `${issuedDate}T00:00:00Z`, lineItems: [],
});
const money = (paymentId: string, day: string, amount: number) => ({
  paymentId, invoiceId: 'x', studentId: 'x', status: 'completed', amount, gateway: 'cash', paidAt: `${day}T10:00:00Z`, createdAt: `${day}T10:00:00Z`, refunds: [],
});

function service(terms: unknown = [{ termId: 't2', name: 'Spring', sequence: 2, startDate: '2027-01-05', endDate: '2027-03-31' }]) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    batchGetItems: jest.fn().mockResolvedValue([]),
    writeStamp: jest.fn(async () => null),
    queryGSI: jest.fn(async (...args: unknown[]) => ({
      items: args[3] === 'INVOICE' ? [bill('a', '2026-09-01', 100), bill('b', '2027-02-01', 40)]
        : args[3] === 'PAYMENT' ? [money('p1', '2026-09-02', 7), money('p2', '2027-02-02', 9)] : [],
      hasMore: false,
    })),
  };
  const identity = {
    getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
    getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'y1', name: '2026-27', startDate: '2026-08-01', endDate: '2027-06-30' }]),
    getTermsForYear: jest.fn().mockResolvedValue(terms),
    getUserDisplayName: jest.fn().mockResolvedValue(null),
  };
  return new DashboardService(ddb as never, identity as never);
}

const ASK = { academicYearId: 'y1', termId: 't2' };

describe('collections by term (#2674)', () => {
  it('counts only the bills issued and money received in the term, and says which', async () => {
    pageReads(true);
    const r = await service().getSummary(SCHOOL, CTX, ASK);
    expect(r).toMatchObject({ totalInvoiced: 40, totalCollected: 9 });
    expect(r.term).toEqual({ termId: 't2', name: 'Spring', startDate: '2027-01-05', endDate: '2027-03-31' });
    expect(() => dashboardSummarySchema.parse(r)).not.toThrow();
  });

  it('does not serve the term figures to a caller asking for the year, or the reverse', async () => {
    pageReads(true);
    const svc = service();
    await svc.getSummary(SCHOOL, CTX, ASK);
    const year = await svc.getSummary(SCHOOL, CTX, { academicYearId: 'y1', from: '2027-01-05', to: '2027-03-31' });
    expect(year.term).toBeUndefined();
  });

  it.each([
    ['an unknown term', { academicYearId: 'y1', termId: 'nope' }, 'TERM_NOT_FOUND'],
    ['a term with no year', { termId: 't2' }, 'INVALID_TERM'],
    ['a term with a month', { ...ASK, month: '2027-02' }, 'INVALID_TERM'],
    ['a term with dates', { ...ASK, from: '2027-01-01' }, 'INVALID_TERM'],
  ])('refuses %s', async (_name, filters, code) => {
    pageReads(true);
    await expect(service().getSummary(SCHOOL, CTX, filters)).rejects.toMatchObject({ response: { code } });
  });

  it('does not show the year as a term when the terms cannot be read', async () => {
    pageReads(true);
    await expect(service(null).getSummary(SCHOOL, CTX, ASK)).rejects.toMatchObject({ status: 503 });
  });

  it('with the switch off, ignores termId as before', async () => {
    pageReads(false);
    const r = await service().getSummary(SCHOOL, CTX, ASK);
    expect(r).toMatchObject({ totalInvoiced: 140, totalCollected: 16 });
    expect(r.term).toBeUndefined();
  });
});
