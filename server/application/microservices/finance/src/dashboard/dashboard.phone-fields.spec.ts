/**
 * Phone Today and Finance (#1610, #1611, #1612): accounts overdue more than
 * 30 days, account counts per aging bucket, what falls due in the next 7
 * days, the money taken per gateway and the payer's grade on recent payments.
 * Every day boundary is the school's day (tenant timezone).
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { dashboardSummarySchema } from '@aibrains/shared-types';
import { DashboardService, overdueAccounts30 } from './dashboard.service';
import type { RequestContext } from '../common/entities/base.entity';

const SCHOOL = 'ssssssss-ssss-ssss-ssss-ssssssssssss';
const CTX: RequestContext = { userId: 'u', tenantId: 't', email: 'e@example.com', role: 'TenantAdmin', jwtToken: 'jwt' };

const inv = (studentId: string, dueDate: string, overrides: Record<string, unknown> = {}) => ({
  entityType: 'INVOICE',
  invoiceId: `inv-${Math.random().toString(36).slice(2, 8)}`,
  invoiceNumber: 'INV-1',
  studentId,
  studentName: studentId,
  lineItems: [],
  grandTotal: 1000,
  amountPaid: 0,
  amountDue: 1000,
  status: 'issued',
  dueDate,
  issuedDate: '2026-06-01',
  createdAt: '2026-06-01T00:00:00Z',
  ...overrides,
});

function service(timeZone: string | null, rows: { invoices?: unknown[]; payments?: unknown[] }) {
  const ddb = {
    getClient: jest.fn<any>().mockResolvedValue({}),
    writeStamp: jest.fn(async () => null),
    queryGSI: jest.fn<any>(async (...args: unknown[]) => {
      const prefix = args[3];
      if (prefix === 'INVOICE') return { items: rows.invoices ?? [], hasMore: false };
      if (prefix === 'PAYMENT') return { items: rows.payments ?? [], hasMore: false };
      return { items: [], hasMore: false };
    }),
  };
  const identity = { getTenantTimezone: jest.fn<any>().mockResolvedValue(timeZone) };
  return new DashboardService(ddb as never, identity as never);
}

const at = (iso: string) => jest.useFakeTimers({ now: new Date(iso), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });

afterEach(() => { jest.useRealTimers(); });

describe('overdueAccounts.over30 (#1610)', () => {
  it('counts distinct accounts; paid, cancelled, draft and nothing-owed invoices never count', () => {
    const today = '2026-12-05';
    expect(overdueAccounts30([
      inv('a', '2026-10-01'), inv('a', '2026-10-15', { status: 'overdue' }),
      inv('b', '2026-11-01', { status: 'partially_paid', amountDue: 200 }),
      inv('c', '2026-11-05'),
      inv('d', '2026-01-01', { status: 'paid', amountDue: 0 }),
      inv('e', '2026-01-01', { status: 'cancelled' }),
      inv('f', '2026-01-01', { status: 'draft' }),
      inv('g', '2026-01-01', { amountDue: 0 }),
    ] as never, today)).toBe(2);
  });

  it('is measured on the school day: in Kathmandu it is already the 31st day while UTC is on the 30th', async () => {
    at('2026-12-04T20:00:00Z'); // 01:45 on 5 Dec in Asia/Kathmandu
    const invoices = [inv('a', '2026-11-04')];
    const ktm = await service('Asia/Kathmandu', { invoices }).getSummary(SCHOOL, CTX);
    expect(ktm.overdueAccounts).toEqual({ over30: 1, asOf: '2026-12-05', scope: {} });
    const utc = await service(null, { invoices }).getSummary(SCHOOL, CTX);
    expect(utc.overdueAccounts).toEqual({ over30: 0, asOf: '2026-12-04', scope: {} });
  });

  it('counts over the same filtered invoices as the invoice counts, and echoes the filters applied', async () => {
    at('2026-12-05T06:00:00Z');
    const invoices = [
      inv('a', '2026-09-01', { academicYear: '2082', issuedDate: '2026-08-01' }),
      inv('b', '2026-09-01', { academicYear: '2082', issuedDate: '2026-08-01', status: 'overdue' }),
      inv('c', '2026-09-01', { academicYear: '2083', issuedDate: '2026-08-01' }),
      inv('c', '2026-12-01', { academicYear: '2083', issuedDate: '2026-11-01' }),
    ];
    const all = await service('UTC', { invoices }).getSummary(SCHOOL, CTX);
    expect(all.overdueAccounts).toEqual({ over30: 3, asOf: '2026-12-05', scope: {} });

    const y2083 = await service('UTC', { invoices }).getSummary(SCHOOL, CTX, { academicYear: '2083' });
    expect(y2083.invoicesByStatus.issued + y2083.invoicesByStatus.overdue).toBe(2);
    expect(y2083.overdueAccounts).toEqual({ over30: 1, asOf: '2026-12-05', scope: { academicYear: '2083' } });

    const y2082 = await service('UTC', { invoices }).getSummary(SCHOOL, CTX, { academicYear: '2082' });
    expect(y2082.invoicesByStatus.issued + y2082.invoicesByStatus.overdue).toBe(2);
    expect(y2082.overdueAccounts.over30).toBe(2);

    const dec = await service('UTC', { invoices }).getSummary(SCHOOL, CTX, { from: '2026-11-01', to: '2026-11-30' });
    expect(dec.overdueAccounts).toEqual({ over30: 0, asOf: '2026-12-05', scope: { from: '2026-11-01', to: '2026-11-30' } });
  });
});

describe('agingReport account counts and agingDueNext7Days (#1611)', () => {
  it('counts each account once per bucket next to the invoice count, in school days', async () => {
    at('2026-12-04T20:00:00Z'); // 5 Dec in Kathmandu
    const summary = await service('Asia/Kathmandu', {
      invoices: [
        inv('a', '2026-11-20'), inv('a', '2026-11-25'), // 15 and 10 days: 1-30, one account
        inv('b', '2026-11-04'), // 31 days in Kathmandu (30 in UTC): 31-60
        inv('c', '2026-12-05'), // due today: Current
      ],
    }).getSummary(SCHOOL, CTX);
    const byLabel = Object.fromEntries(summary.agingReport.map((b) => [b.label, [b.count, b.accountCount]]));
    expect(byLabel).toEqual({ 'Current': [1, 1], '1-30 days': [2, 1], '31-60 days': [1, 1], '61-90 days': [0, 0], '90+ days': [0, 0] });
  });

  it('splits Current into not yet due and due today, on the school day; other buckets carry no split', async () => {
    at('2026-12-04T20:00:00Z'); // 5 Dec in Kathmandu, 4 Dec in UTC
    const summary = await service('Asia/Kathmandu', {
      invoices: [
        inv('a', '2026-12-05', { amountDue: 100.1 }),
        inv('b', '2026-12-05', { status: 'partially_paid', amountDue: 50.2 }),
        inv('c', '2026-12-06', { amountDue: 300 }),
        inv('c', '2027-01-20', { amountDue: 400 }),
        inv('d', '2026-12-04', { amountDue: 999 }),
        inv('e', '2026-12-05', { status: 'paid', amountDue: 0 }),
      ],
    }).getSummary(SCHOOL, CTX);
    const [current, ...rest] = summary.agingReport;
    expect(current).toMatchObject({ label: 'Current', count: 4, amount: 850.3, accountCount: 3 });
    expect(current.dueToday).toEqual({ count: 2, amount: 150.3 });
    expect(current.notDue).toEqual({ count: 2, amount: 700 });
    expect(rest.every((b) => b.notDue === undefined && b.dueToday === undefined)).toBe(true);
  });

  it('a partially paid invoice due yesterday on the school day is past due, though UTC is still on its due date', async () => {
    at('2026-12-04T20:00:00Z'); // 5 Dec in Kathmandu
    const summary = await service('Asia/Kathmandu', {
      invoices: [inv('a', '2026-12-04', { status: 'partially_paid', amountPaid: 400, amountDue: 600 })],
    }).getSummary(SCHOOL, CTX);
    expect(summary.pastDuePartiallyPaid).toEqual({ count: 1, amount: 600 });
    expect(summary.overdue).toBe(600);
  });

  it('due in the next 7 days runs from today through six days ahead; overdue and later invoices are out', async () => {
    at('2026-12-05T06:00:00Z');
    const summary = await service('Asia/Kathmandu', {
      invoices: [
        inv('a', '2026-12-05', { amountDue: 100 }),
        inv('a', '2026-12-11', { amountDue: 200 }),
        inv('b', '2026-12-08', { status: 'partially_paid', amountDue: 50 }),
        inv('c', '2026-12-12'),
        inv('d', '2026-12-04'),
        inv('e', '2026-12-06', { status: 'paid', amountDue: 0 }),
      ],
    }).getSummary(SCHOOL, CTX);
    expect(summary.agingDueNext7Days).toEqual({ from: '2026-12-05', to: '2026-12-11', count: 3, accountCount: 2, amount: 350 });
  });
});

describe('payments: amount per gateway (#1611) and the payer grade on recent payments (#1612)', () => {
  it('sums the same completed payments the gateway count counts, under the same keys', async () => {
    const pay = (paymentId: string, gateway: string, amount: number, status = 'completed', gradeLevel?: string) => ({
      paymentId, gateway, amount, status, createdAt: `2026-12-0${paymentId.length}T05:00:00Z`, paidAt: '2026-12-01T05:00:00Z', ...(gradeLevel && { gradeLevel }),
    });
    const summary = await service('UTC', {
      payments: [pay('p', 'cash', 1000.1, 'completed', '6'), pay('pp', 'cash', 500.2), pay('ppp', 'bank_transfer', 2500), pay('pppp', 'cash', 999, 'refunded')],
    }).getSummary(SCHOOL, CTX);
    expect(summary.paymentsByGateway).toEqual({ cash: 2, bank_transfer: 1 });
    expect(summary.paymentsByGatewayAmount).toEqual({ cash: 1500.3, bank_transfer: 2500 });
    expect(summary.recentPayments.find((p) => p.id === 'p')).toMatchObject({ gradeLevel: '6' });
    expect(summary.recentPayments.find((p) => p.id === 'pp')).not.toHaveProperty('gradeLevel');
  });
});

describe('payments by method match what was collected (admin pass, FE#1127)', () => {
  it('counts partially refunded payments at their net, drops refunded and voided ones, and sums to the collected total', async () => {
    const pay = (paymentId: string, gateway: string, amount: number, status: string, refundedAmount?: number) => ({
      paymentId, gateway, amount, status, createdAt: '2026-12-01T05:00:00Z', paidAt: '2026-12-01T05:00:00Z', ...(refundedAmount !== undefined && { refunds: [{ amount: refundedAmount, status: 'completed' }] }),
    });
    const summary = await service('UTC', {
      payments: [
        pay('p1', 'cash', 1000, 'completed'),
        pay('p2', 'cash', 2000, 'partially_refunded', 500),
        pay('p3', 'bank_transfer', 800, 'refunded', 800),
        pay('p4', 'cheque', 300, 'voided'),
      ],
    }).getSummary(SCHOOL, CTX);
    expect(summary.paymentsByGateway).toEqual({ cash: 2 });
    expect(summary.paymentsByGatewayAmount).toEqual({ cash: 2500 });
    expect(summary.totalCollected).toBe(2500);
    expect(summary.collectedPaymentCount).toBe(2);
  });
});

describe('an empty school', () => {
  it('returns zeros and empty maps, never an error, and matches the contract', async () => {
    at('2026-12-05T06:00:00Z');
    const summary = await service('Asia/Kathmandu', {}).getSummary(SCHOOL, CTX);
    expect(summary.overdueAccounts).toEqual({ over30: 0, asOf: '2026-12-05', scope: {} });
    expect(summary.agingDueNext7Days).toEqual({ from: '2026-12-05', to: '2026-12-11', count: 0, accountCount: 0, amount: 0 });
    expect(summary.agingReport.every((b) => b.count === 0 && b.accountCount === 0)).toBe(true);
    expect(summary.paymentsByGatewayAmount).toEqual({});
    expect(dashboardSummarySchema.parse(summary)).toMatchObject({ overdueAccounts: { over30: 0 } });
  });
});

describe('the contract', () => {
  it('a populated summary parses with no key stripped', async () => {
    at('2026-12-05T06:00:00Z');
    const summary = await service('Asia/Kathmandu', {
      invoices: [
        inv('a', '2026-10-01', { academicYear: '2083', lineItems: [{ feeType: 'tuition', total: 1000 }] }),
        inv('b', '2026-12-05', { status: 'partially_paid', amountPaid: 400, amountDue: 600, agreementId: 'ag' }),
        inv('c', '2026-12-20', { status: 'draft' }),
      ],
      payments: [{ paymentId: 'p', gateway: 'cash', amount: 400, status: 'completed', paidAt: '2026-12-05T04:00:00Z', createdAt: '2026-12-05T04:00:00Z' }],
    }).getSummary(SCHOOL, CTX, { academicYear: '2083' });
    expect(summary.cashToday.paymentCount).toBe(1);
    expect(dashboardSummarySchema.parse(summary)).toEqual(summary);
  });
});
