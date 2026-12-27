/**
 * `figures=open` reads only open and draft bills; every figure it returns must
 * equal the full read's, to the paisa.
 */
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';

const SCHOOL = 'school-1';
const ctx = { tenantId: 'tenant-1', userId: 'u', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

const bill = (n: number, status: string, over: Record<string, unknown> = {}) => ({
  invoiceId: `inv-${n}`, invoiceNumber: `INV-${n}`, studentId: `stu-${n % 4}`, studentName: 'S', schoolId: SCHOOL,
  academicYear: '2026-27', gradeLevel: '3', status, lineItems: [], subtotal: 1000.1, discountTotal: 0, grandTotal: 1000.1,
  amountPaid: 0, amountDue: 1000.1, issuedDate: '2026-04-01', dueDate: '2026-04-15', createdAt: '2026-04-01T00:00:00Z', ...over,
});

const BILLS = [
  bill(1, 'overdue'),
  bill(2, 'issued'),
  bill(3, 'issued', { dueDate: '2999-01-01' }),
  bill(4, 'partially_paid', { amountPaid: 400.05, amountDue: 600.05 }),
  bill(5, 'partially_paid', { amountPaid: 1, amountDue: 999.1, dueDate: '2999-01-01' }),
  bill(6, 'overdue', { dueDate: '2999-01-01' }),
  bill(7, 'paid', { amountPaid: 1000.1, amountDue: 0 }),
  bill(8, 'cancelled', { amountDue: 0 }),
  bill(9, 'written_off', { amountDue: 0 }),
  bill(10, 'draft'),
  bill(11, 'draft', { academicYear: '2025-26' }),
  bill(12, 'overdue', { academicYear: '2025-26' }),
  bill(13, 'issued', { amountDue: 0 }), // fully credited
];

function service(bills: typeof BILLS = BILLS) {
  const asked: string[] = [];
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    // Settled, so copies are held and the open key is put to the test.
    writeStamp: jest.fn().mockResolvedValue({ revision: 1, busyUntil: 0 }),
    batchGetItems: jest.fn().mockResolvedValue([]),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, prefix: string) => {
      asked.push(prefix);
      const items = prefix === 'INVOICE' ? bills
        : prefix.startsWith('INVOICE#') ? bills.filter((b) => `INVOICE#${b.status}#` === prefix) : [];
      return { items, hasMore: false };
    }),
  };
  return { service: new DashboardService(dynamoDBClient as any), asked };
}

describe('DashboardService.getOpenFigures', () => {
  it.each([[{}], [{ academicYear: '2026-27' }]])('matches the full read with filters %j', async (filters) => {
    const full = await service().service.getSummary(SCHOOL, ctx, filters);
    const open = await service().service.getOpenFigures(SCHOOL, ctx, filters);

    for (const key of ['overdue', 'pastDuePartiallyPaid', 'draftTotals', 'overdueAccounts', 'truncated'] as const) {
      expect(open[key]).toEqual(full[key]);
    }
    for (const status of ['draft', 'issued', 'partially_paid', 'overdue']) {
      expect(open.invoicesByStatus[status]).toBe(full.invoicesByStatus[status]);
    }
    expect(full.overdue).toBeGreaterThan(0);
  });

  it('reads only open and draft bills, and leaves the other figures out', async () => {
    const { service: s, asked } = service();
    const open = await s.getOpenFigures(SCHOOL, ctx);

    expect(asked.sort()).toEqual(['INVOICE#draft#', 'INVOICE#issued#', 'INVOICE#overdue#', 'INVOICE#partially_paid#']);
    expect(Object.keys(open).sort()).toEqual(['draftTotals', 'figures', 'invoicesByStatus', 'overdue', 'overdueAccounts', 'pastDuePartiallyPaid', 'truncated']);
    expect(Object.keys(open.invoicesByStatus)).not.toContain('paid');
  });

  it('never answers a full read with the partial copy an open read left behind', async () => {
    const { service: s } = service();
    await s.getOpenFigures(SCHOOL, ctx);
    const full = await s.getSummary(SCHOOL, ctx);

    expect(full.invoicesByStatus.paid).toBe(1);
    expect(full.totalInvoiced).toBe((await service().service.getSummary(SCHOOL, ctx)).totalInvoiced);
  });
});

describe('DashboardController ?figures=open', () => {
  const ask = async (figures?: string) => {
    const dashboard = { getSummary: jest.fn().mockResolvedValue({}), getOpenFigures: jest.fn().mockResolvedValue({ figures: 'open' }) };
    const controller = new DashboardController(dashboard as any, {} as any);
    const req = { headers: {} } as any;
    const answer = await controller.getSummary(SCHOOL, '', '', '2026-27', '', '', '', '', '', { tenantId: 'tenant-1' }, req, undefined, undefined, undefined, figures);
    return { dashboard, answer };
  };

  it('takes the open and draft read, for the year asked', async () => {
    const { dashboard, answer } = await ask('open');
    expect(answer).toEqual({ figures: 'open' });
    expect(dashboard.getOpenFigures).toHaveBeenCalledWith(SCHOOL, expect.anything(), { academicYear: '2026-27', academicYearId: undefined });
    expect(dashboard.getSummary).not.toHaveBeenCalled();
  });

  it('takes the full read otherwise', async () => {
    const { dashboard } = await ask();
    expect(dashboard.getSummary).toHaveBeenCalled();
    expect(dashboard.getOpenFigures).not.toHaveBeenCalled();
  });
});

describe('DashboardService.getSummary studentsOwing', () => {
  it('counts each student behind `outstanding` once, in the same scope', async () => {
    const every = await service().service.getSummary(SCHOOL, ctx);
    const lastYear = await service().service.getSummary(SCHOOL, ctx, { academicYear: '2025-26' });

    expect(every.studentsOwing).toBe(4);
    // Only one bill of that year still owes; its draft is not owed yet.
    expect(lastYear.studentsOwing).toBe(1);
  });

  it('leaves out a student whose bills are paid, and counts a draft only in the draft view', async () => {
    const bills = [
      ...BILLS,
      bill(14, 'paid', { studentId: 'stu-paid', amountPaid: 1000.1, amountDue: 0 }),
      bill(15, 'draft', { studentId: 'stu-draft' }),
    ];
    const issued = await service(bills).service.getSummary(SCHOOL, ctx);
    const withDrafts = await service(bills).service.getSummary(SCHOOL, ctx, { excludeDrafts: false });

    expect(issued.studentsOwing).toBe(4);
    expect(withDrafts.studentsOwing).toBe(5);
  });
});
