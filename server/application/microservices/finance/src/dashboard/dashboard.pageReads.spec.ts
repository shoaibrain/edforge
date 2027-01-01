import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { dashboardSummarySchema } from '@aibrains/shared-types';
import { DashboardService } from './dashboard.service';
import { splitByLines } from './by-fee';
import type { RequestContext } from '../common/entities/base.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { PaymentEntity } from '../common/entities/payment.entity';
import { toPaisa } from '../common/utils/money';

const flagOn = jest.fn<(key: string, tenantId: string) => Promise<boolean>>();
jest.mock('../common/flags/finance-flags', () => ({ financeFlagOn: (key: string, tenantId: string) => flagOn(key, tenantId) }));

const CTX: RequestContext = { userId: 'u', tenantId: 'tenant-a', email: 'e@example.com', role: 'TenantAdmin', jwtToken: 'jwt' };
const SCHOOL = 'school-a';

const line = (feeType: string, total: number, over: Record<string, unknown> = {}) => ({
  id: `${feeType}-${total}`, feeStructureId: `fs-${feeType}`, description: `${feeType} fee`, amount: total, quantity: 1,
  discount: 0, taxRate: 0, taxAmount: 0, total, feeType, ...over,
});

const bill = (id: string, over: Partial<InvoiceEntity>): Partial<InvoiceEntity> => ({
  invoiceId: id, studentId: id, studentName: `Student ${id}`, academicYear: '2026-27', status: 'issued', grandTotal: 100,
  amountPaid: 0, amountDue: 100, issuedDate: '2026-05-01', dueDate: '2020-01-01', createdAt: '2026-05-01T00:00:00Z',
  gradeLevel: '3', lineItems: [line('tuition', 100)] as never, ...over,
});

// Thirds that do not divide evenly: every split has to place the odd paisa.
const BILLS = (): Partial<InvoiceEntity>[] => [
  bill('a', { grandTotal: 100, amountPaid: 10.01, amountDue: 89.99, status: 'partially_paid', lineItems: [line('tuition', 33.33), line('transport', 33.33), line('library', 33.34)] as never }),
  bill('b', { grandTotal: 50, amountDue: 50 }),
  bill('c', { grandTotal: 70.07, amountDue: 70.07, dueDate: '2099-03-01', lineItems: [line('activity', 60, { description: 'Spring activities fee' }), line('tuition', 10.07)] as never }),
  bill('d', { grandTotal: 5.55, amountDue: 5.55, dueDate: '2099-02-01', lineItems: [line('activity', 5.55, { description: 'Spring activities fee' })] as never }),
  bill('e', { grandTotal: 20, amountPaid: 20, amountDue: 0, status: 'paid', dueDate: '2099-01-01' }),
];

function service(invoices: Partial<InvoiceEntity>[] = BILLS(), payments: Partial<PaymentEntity>[] = []) {
  const ddb = {
    getClient: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
    batchGetItems: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    writeStamp: jest.fn(async () => null),
    queryGSI: jest.fn(async (...args: unknown[]) => ({
      items: args[3] === 'INVOICE' ? invoices : args[3] === 'PAYMENT' ? payments : [], hasMore: false,
    })),
  };
  const identity = {
    getTenantTimezone: jest.fn<() => Promise<string>>().mockResolvedValue('UTC'),
    getAcademicYears: jest.fn<() => Promise<unknown>>().mockResolvedValue([{ yearId: 'y1', name: '2026-27', startDate: '2026-04-01', endDate: '2027-03-31' }]),
    getStudentClassSections: jest.fn<() => Promise<Map<string, string>>>().mockResolvedValue(new Map([['a', 'A'], ['b', 'A'], ['c', 'B'], ['d', 'B'], ['e', 'A']])),
    getUserDisplayName: jest.fn<() => Promise<string | null>>().mockResolvedValue(null),
  };
  return new DashboardService(ddb as never, identity as never);
}

const ASK = { academicYearId: 'y1' };
const FEES = ['tuition', 'transport', 'library', 'activity'];

beforeEach(() => {
  flagOn.mockReset();
  flagOn.mockResolvedValue(true);
});

describe('splitByLines', () => {
  it('shares every paisa out, whatever the lines', () => {
    for (let paisa = 0; paisa <= 101; paisa++) {
      const shares = splitByLines(paisa, [{ total: 33.33 }, { total: 33.33 }, { total: 33.34 }, { total: -5 }]);
      expect(shares.reduce((s, x) => s + x, 0)).toBe(paisa);
      expect(shares[3]).toBe(0);
      expect(Math.min(...shares)).toBeGreaterThanOrEqual(0);
    }
    expect(splitByLines(7, [{ total: 0 }, { total: 0 }])).toEqual([7, 0]);
  });
});

describe('the class table narrowed to one fee', () => {
  it('adds up over the fees to the table of every fee, to the cent', async () => {
    const svc = service();
    const all = await svc.getSummary(SCHOOL, CTX, ASK);
    const parts = await Promise.all(FEES.map((feeType) => svc.getSummary(SCHOOL, CTX, { ...ASK, feeType })));

    for (const row of all.bySection!) {
      for (const key of ['totalInvoiced', 'totalCollected', 'outstanding'] as const) {
        const sum = parts.reduce((s, p) => s + toPaisa(p.bySection!.find((r) => r.section === row.section)?.[key] ?? 0), 0);
        expect([row.section, key, sum]).toEqual([row.section, key, toPaisa(row[key])]);
      }
    }
    for (const row of parts.flatMap((p) => p.bySection!)) {
      expect(toPaisa(row.totalInvoiced)).toBe(toPaisa(row.totalCollected) + toPaisa(row.outstanding));
    }
    const late = (rows: NonNullable<typeof all.lateBySection>) => rows.flatMap((r) => r.students).reduce((s, x) => s + toPaisa(x.amountDue), 0);
    expect(parts.reduce((s, p) => s + late(p.lateBySection!), 0)).toBe(late(all.lateBySection!));
  });

  it('keeps only bills with that fee, says which fee, and leaves the headline figures alone', async () => {
    const svc = service();
    const all = await svc.getSummary(SCHOOL, CTX, ASK);
    const transport = await svc.getSummary(SCHOOL, CTX, { ...ASK, feeType: 'transport' });

    expect(transport.bySectionFeeType).toBe('transport');
    expect(all.bySectionFeeType).toBeUndefined();
    expect(transport.bySection).toEqual([
      { gradeLevel: '3', section: 'A', invoiceCount: 1, totalInvoiced: 33.32, totalCollected: 3.33, outstanding: 29.99 },
    ]);
    expect(transport.lateBySection).toEqual([{ gradeLevel: '3', section: 'A', students: [{ studentId: 'a', studentName: 'Student a', amountDue: 29.99 }] }]);
    expect([transport.totalInvoiced, transport.outstanding, transport.byGradeLevel]).toEqual([all.totalInvoiced, all.outstanding, all.byGradeLevel]);
    expect(() => dashboardSummarySchema.shape.bySectionFeeType.parse(transport.bySectionFeeType)).not.toThrow();
  });
});

describe('billed and not yet due, per fee', () => {
  it('adds up to the not-due figure of the aging report and takes the earliest due date', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const res = await service([...BILLS(), bill('today', { dueDate: today })]).getSummary(SCHOOL, CTX, ASK);

    expect(res.agingReport[0].dueToday).toEqual({ count: 1, amount: 100 });
    expect(res.notDueByFee).toEqual([
      { feeType: 'activity', name: 'Spring activities fee', amount: 65.55, firstDueDate: '2099-02-01' },
      { feeType: 'tuition', name: 'tuition fee', amount: 10.07, firstDueDate: '2099-03-01' },
    ]);
    const sum = res.notDueByFee!.reduce((s, r) => s + toPaisa(r.amount), 0);
    expect(sum).toBe(toPaisa(res.agingReport[0].notDue!.amount));
    expect(() => dashboardSummarySchema.shape.notDueByFee.parse(res.notDueByFee)).not.toThrow();
  });
});

describe('the first payment of the day', () => {
  it('is the earliest of today\u2019s payments', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-23T12:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
    try {
      const pay = (id: string, paidAt: string) => ({ paymentId: id, status: 'completed', amount: 10, gateway: 'cash', paidAt, createdAt: paidAt }) as never;
      const res = await service([], [pay('2', '2026-12-23T11:00:00Z'), pay('1', '2026-12-23T08:05:00Z'), pay('0', '2026-12-22T07:00:00Z')])
        .getSummary(SCHOOL, CTX, {});

      expect(res.cashToday).toMatchObject({ firstPaymentAt: '2026-12-23T08:05:00Z', lastPaymentAt: '2026-12-23T11:00:00Z' });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('with finPageReads off', () => {
  it('sends none of the new parts and ignores a fee type', async () => {
    flagOn.mockImplementation(async (key) => key !== 'finPageReads');
    const svc = service();
    const res = await svc.getSummary(SCHOOL, CTX, { ...ASK, feeType: 'transport' });

    expect(res).not.toHaveProperty('notDueByFee');
    expect(res).not.toHaveProperty('bySectionFeeType');
    expect(res.cashToday).not.toHaveProperty('firstPaymentAt');
    expect(res.bySection).toHaveLength(2);
    expect(res.bySection!.reduce((s, r) => s + r.invoiceCount, 0)).toBe(5);
  });

  it('a switch turned on between two calls takes effect at once', async () => {
    flagOn.mockImplementation(async (key) => key !== 'finPageReads');
    const svc = service();
    expect(await svc.getSummary(SCHOOL, CTX, ASK)).not.toHaveProperty('notDueByFee');
    flagOn.mockResolvedValue(true);
    expect((await svc.getSummary(SCHOOL, CTX, ASK)).notDueByFee).toHaveLength(2);
  });
});
