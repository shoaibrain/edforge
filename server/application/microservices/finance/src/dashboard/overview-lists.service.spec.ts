import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { OverviewListsService } from './overview-lists.service';
import { DashboardController } from './dashboard.controller';
import type { RequestContext } from '../common/entities/base.entity';

const flagOn = jest.fn<(key: string, tenantId: string) => Promise<boolean>>();
jest.mock('../common/flags/finance-flags', () => ({ financeFlagOn: (key: string, tenantId: string) => flagOn(key, tenantId) }));

const CTX: RequestContext = { userId: 'u', tenantId: 'tenant-a', email: 'e@example.com', role: 'TenantAdmin', jwtToken: 'jwt' };
const S = 'school-a';
const now = new Date().toISOString();
const pay = (id: string, status: string, paidAt: string) => ({ id, status, paidAt, createdAt: paidAt });

function build() {
  const dashboard = { getSummary: jest.fn<(...a: unknown[]) => Promise<unknown>>().mockResolvedValue({ collectedOnBills: 80, totalInvoiced: 100, truncated: false, outstanding: 20 }) };
  const studentAccounts = {
    list: jest.fn<(...a: unknown[]) => Promise<unknown>>().mockResolvedValue({
      items: [{ accountId: 'acc-a', studentId: 'a', studentName: 'A', oldestDaysLate: 40, overdueAmount: 12.5, totalPaid: 99, payerContact: { name: 'P', phone: '1' } }],
    }),
  };
  const paymentsSummary = { getSummary: jest.fn<(...a: unknown[]) => Promise<unknown>>().mockResolvedValue({ netCollected: 30, totalCount: 2 }) };
  const payments = {
    listKeptOnDay: jest.fn<(...a: unknown[]) => Promise<unknown>>().mockResolvedValue([pay('new', 'completed', now)]),
  };
  const identity = { getTenantTimezone: jest.fn<() => Promise<string>>().mockResolvedValue('UTC') };
  const service = new OverviewListsService(dashboard as never, studentAccounts as never, paymentsSummary as never, payments as never, identity as never);
  return { service, dashboard, studentAccounts, paymentsSummary, payments };
}

beforeEach(() => {
  flagOn.mockReset();
  flagOn.mockResolvedValue(true);
});

describe('OverviewListsService', () => {
  it('reads nothing while finPageReads is off', async () => {
    flagOn.mockResolvedValue(false);
    const { service, studentAccounts, payments } = build();
    expect(await service.read(S, CTX)).toBeUndefined();
    expect(studentAccounts.list).not.toHaveBeenCalled();
    expect(payments.listKeptOnDay).not.toHaveBeenCalled();
  });

  it('takes each list from the service behind its own page', async () => {
    const { service, dashboard, studentAccounts, paymentsSummary, payments } = build();
    const lists = await service.read(S, CTX, { from: '2026-01-04', to: '2026-03-19' });
    const today = now.slice(0, 10);
    expect(studentAccounts.list).toHaveBeenCalledWith(S, CTX, { sort: 'owed', minDaysLate: 31, include: 'payerContact', unpaged: true });
    expect(paymentsSummary.getSummary).toHaveBeenCalledWith(S, CTX, { from: today, to: today });
    expect(dashboard.getSummary).toHaveBeenCalledWith(S, CTX, { from: '2026-01-04', to: '2026-03-19' });
    expect(payments.listKeptOnDay).toHaveBeenCalledWith(S, today, 'UTC', CTX, 5);
    expect(lists?.late).toEqual([{ id: 'acc-a', studentId: 'a', studentName: 'A', familyId: undefined, oldestDaysLate: 40, overdueAmount: 12.5, payerContact: { name: 'P', phone: '1' } }]);
    expect(lists?.today).toEqual({ netCollected: 30, totalCount: 2 });
    expect((lists?.latest as Array<{ id: string }>).map((p) => p.id)).toEqual(['new']);
    expect(lists?.term).toEqual({ collectedOnBills: 80, totalInvoiced: 100, truncated: false });
    expect(lists?.unread).toEqual([]);
  });

  it('names a list it could not read and leaves it absent, never empty', async () => {
    const { service, studentAccounts, payments } = build();
    studentAccounts.list.mockResolvedValue({ items: [], partial: true });
    payments.listKeptOnDay.mockRejectedValue(new Error('boom'));
    const lists = await service.read(S, CTX);
    expect(lists?.unread.sort()).toEqual(['late', 'latest']);
    expect(lists).not.toHaveProperty('late');
    expect(lists).not.toHaveProperty('latest');
    expect(lists?.today).toBeDefined();
  });

  it('asks no term figures without both dates', async () => {
    const { service, dashboard } = build();
    await service.read(S, CTX, { from: '2026-01-04' });
    expect(dashboard.getSummary).not.toHaveBeenCalled();
  });
});

describe('dashboard summary include=overview', () => {
  const figures = { outstanding: 20 };
  const controller = (overview: unknown) => {
    const read = jest.fn<() => Promise<unknown>>().mockResolvedValue(overview);
    const dashboard = { getSummary: jest.fn<() => Promise<unknown>>().mockResolvedValue(figures) };
    return { read, dashboard, c: new DashboardController(dashboard as never, { read } as never) };
  };
  const call = (c: DashboardController, include?: string) =>
    c.getSummary(S, '', '', '', '', '', '', '', '', { tenantId: 'tenant-a', userId: 'u' }, { headers: {} } as never, include);

  it('adds the lists only when asked, without changing the summary it was handed', async () => {
    const on = controller({ unread: [] });
    expect(await call(on.c)).toBe(figures);
    expect(on.read).not.toHaveBeenCalled();
    expect(await call(on.c, 'overview')).toEqual({ outstanding: 20, overview: { unread: [] } });
    expect(figures).not.toHaveProperty('overview');
  });

  it('answers the plain summary when the switch is off', async () => {
    const off = controller(undefined);
    expect(await call(off.c, 'overview')).toBe(figures);
  });
});
