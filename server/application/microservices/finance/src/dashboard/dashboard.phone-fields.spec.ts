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
    expect(ktm.overdueAccounts).toEqual({ over30: 1, asOf: '2026-12-05' });
    const utc = await service(null, { invoices }).getSummary(SCHOOL, CTX);
    expect(utc.overdueAccounts).toEqual({ over30: 0, asOf: '2026-12-04' });
  });

  it('is a NOW figure: the date filters do not narrow it', async () => {
    at('2026-12-05T06:00:00Z');
    const summary = await service('UTC', { invoices: [inv('a', '2026-09-01', { issuedDate: '2026-08-01' })] })
      .getSummary(SCHOOL, CTX, { from: '2026-12-01', to: '2026-12-31' });
    expect(summary.overdueAccounts?.over30).toBe(1);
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

describe('an empty school', () => {
  it('returns zeros and empty maps, never an error, and matches the contract', async () => {
    at('2026-12-05T06:00:00Z');
    const summary = await service('Asia/Kathmandu', {}).getSummary(SCHOOL, CTX);
    expect(summary.overdueAccounts).toEqual({ over30: 0, asOf: '2026-12-05' });
    expect(summary.agingDueNext7Days).toEqual({ from: '2026-12-05', to: '2026-12-11', count: 0, accountCount: 0, amount: 0 });
    expect(summary.agingReport.every((b) => b.count === 0 && b.accountCount === 0)).toBe(true);
    expect(summary.paymentsByGatewayAmount).toEqual({});
    expect(dashboardSummarySchema.parse(summary)).toMatchObject({ overdueAccounts: { over30: 0 } });
  });
});
