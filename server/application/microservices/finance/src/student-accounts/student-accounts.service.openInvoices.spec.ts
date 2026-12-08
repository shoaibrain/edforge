/**
 * #1612 (B9) — each student account in the list carries `overdueAmount` (the
 * part of its open invoices past due today, school day) and
 * `openInvoiceCount`, from a fixed number of reads per page, never one per
 * account.
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { billingAccountResponseSchema } from '@aibrains/shared-types';
import { StudentAccountsService } from './student-accounts.service';
import { openInvoiceTotals } from './open-invoices';

const SCHOOL = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const ctx = { tenantId: 'tenant-x', userId: 'u', role: 'TenantAdmin', jwtToken: 'jwt' } as any;
const sid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

const account = (studentId: string) => ({
  tenantId: 'tenant-x', entityKey: 'x', entityType: 'BILLING_ACCOUNT', accountId: `11111111-1111-4111-8111-11111111111${studentId.slice(-1)}`,
  studentId, schoolId: SCHOOL, studentName: 'S', balance: 500, totalPaid: 0, lastPaymentDate: null,
  createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', createdBy: 'u', updatedBy: 'u', version: 1,
});
const inv = (studentId: string, status: string, amountDue: number, dueDate: string, schoolId = SCHOOL) => ({ studentId, schoolId, status, amountDue, dueDate });

function build(byPrefix: Record<string, unknown[]>, opts: { timeZone?: string | null; failOn?: string; morePages?: string } = {}) {
  const queryGSI = jest.fn<any>(async (...args: unknown[]) => {
    const [, , , sk] = args as string[];
    if (sk === opts.failOn) throw new Error('throttled');
    if (sk === opts.morePages) return { items: [], hasMore: true, lastEvaluatedKey: Buffer.from('{"k":"v"}').toString('base64') };
    return { items: byPrefix[sk] ?? [], hasMore: false };
  });
  const ddb = { getClient: jest.fn<any>().mockResolvedValue({}), getItem: jest.fn<any>().mockResolvedValue(account(sid(1))), queryGSI };
  const identity = {
    getStudentDirectoryBySchool: jest.fn<any>().mockResolvedValue(new Map()),
    getTenantTimezone: jest.fn<any>().mockResolvedValue(opts.timeZone === undefined ? 'Asia/Kathmandu' : opts.timeZone),
  };
  return { svc: new StudentAccountsService(ddb as never, identity as never), queryGSI };
}

afterEach(() => { jest.useRealTimers(); });

describe('openInvoiceTotals', () => {
  it('past-due open invoices count towards overdueAmount; not-yet-due, settled and other schools do not', () => {
    const totals = openInvoiceTotals([
      inv('a', 'overdue', 300, '2026-11-01'),
      inv('a', 'partially_paid', 150.5, '2026-12-04'),
      inv('a', 'issued', 400, '2026-12-05'),
      inv('a', 'issued', 0, '2026-11-01'),
      inv('a', 'paid', 100, '2026-11-01'),
      inv('a', 'issued', 999, '2026-11-01', OTHER),
    ] as never, SCHOOL, '2026-12-05');
    expect(totals.get('a')).toEqual({ overdueAmount: 450.5, openInvoiceCount: 3, oldestDueDate: '2026-11-01', daysLate: 34 });
  });

  it('oldestDueDate is the earliest due date still owing money; daysLate never goes below 0', () => {
    const totals = openInvoiceTotals([
      inv('a', 'issued', 100, '2026-12-20'),
      inv('a', 'issued', 100, '2026-12-10'),
      inv('a', 'issued', 0, '2026-01-01'),
      inv('b', 'partially_paid', 50, '2026-12-05T00:00:00Z'),
    ] as never, SCHOOL, '2026-12-05');
    expect(totals.get('a')).toMatchObject({ overdueAmount: 0, oldestDueDate: '2026-12-10', daysLate: 0 });
    expect(totals.get('b')).toMatchObject({ overdueAmount: 0, oldestDueDate: '2026-12-05', daysLate: 0 });
  });
});

describe('list(): overdueAmount and openInvoiceCount', () => {
  it('a page reads the school open invoices by status prefix, three queries whatever the page size', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-04T20:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    const { svc, queryGSI } = build({
      BILLING_ACCOUNT: [account(sid(1)), account(sid(2)), account(sid(3))],
      'INVOICE#issued#': [inv(sid(1), 'issued', 200, '2026-12-04')], // yesterday in Kathmandu, today in UTC
      'INVOICE#overdue#': [inv(sid(1), 'overdue', 100, '2026-10-01')],
      'INVOICE#partially_paid#': [inv(sid(2), 'partially_paid', 50, '2026-12-20')],
    });
    const res = await svc.list(SCHOOL, ctx, {});
    expect(res.items.map((a) => [a.overdueAmount, a.openInvoiceCount])).toEqual([[300, 2], [0, 1], [0, 0]]);
    const invoiceReads = queryGSI.mock.calls.filter((c) => String(c[3]).startsWith('INVOICE#'));
    expect(invoiceReads.map((c) => c[3]).sort()).toEqual(['INVOICE#issued#', 'INVOICE#overdue#', 'INVOICE#partially_paid#']);
    for (const a of res.items) expect(() => billingAccountResponseSchema.parse(a)).not.toThrow();
  });

  it('measures past due on the school day: in UTC the same invoice is not yet overdue', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-04T20:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    const { svc } = build({ BILLING_ACCOUNT: [account(sid(1))], 'INVOICE#issued#': [inv(sid(1), 'issued', 200, '2026-12-04')] }, { timeZone: null });
    const [a] = (await svc.list(SCHOOL, ctx, {})).items;
    expect([a.overdueAmount, a.openInvoiceCount]).toEqual([0, 1]);
  });

  it('a keyed account reads only that student\'s invoices', async () => {
    const { svc, queryGSI } = build({ 'INVOICE#': [inv(sid(1), 'overdue', 75, '2020-01-01'), inv(sid(1), 'paid', 0, '2020-01-01')] });
    const [a] = (await svc.list(SCHOOL, ctx, { studentId: sid(1) })).items;
    expect([a.overdueAmount, a.openInvoiceCount]).toEqual([75, 1]);
    expect(queryGSI).toHaveBeenCalledTimes(1);
    expect(queryGSI.mock.calls[0][1]).toBe('GSI2');
  });

  it('an empty school reads no invoices; a failed or ceilinged invoice read leaves the fields out, not zero', async () => {
    const empty = build({});
    expect((await empty.svc.list(SCHOOL, ctx, {})).items).toEqual([]);
    expect(empty.queryGSI.mock.calls.some((c) => String(c[3]).startsWith('INVOICE#'))).toBe(false);

    const failed = build({ BILLING_ACCOUNT: [account(sid(1))] }, { failOn: 'INVOICE#overdue#' });
    expect((await failed.svc.list(SCHOOL, ctx, {})).items[0]).not.toHaveProperty('overdueAmount');

    const ceiling = build({ BILLING_ACCOUNT: [account(sid(1))] }, { morePages: 'INVOICE#issued#' });
    const [a] = (await ceiling.svc.list(SCHOOL, ctx, {})).items;
    expect(a).not.toHaveProperty('openInvoiceCount');
    expect(ceiling.queryGSI.mock.calls.filter((c) => c[3] === 'INVOICE#issued#')).toHaveLength(20);
  });
});
