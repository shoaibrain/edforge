import { dashboardFiltersSchema, dashboardSummarySchema } from './dashboard.schema';

const summary = {
  totalInvoiced: 1500,
  totalCollected: 400,
  previousBalanceCollected: 50,
  outstanding: 1100,
  outstandingSource: 'invoices' as const,
  previousBalanceOutstanding: 200,
  previousBalanceAccounts: 1,
  truncated: false,
  overdue: 600,
  collectionRate: 26.67,
  invoicesByStatus: { draft: 1, issued: 1, partially_paid: 1, paid: 0, overdue: 1, cancelled: 0 },
  pastDuePartiallyPaid: { count: 1, amount: 600 },
  draftTotals: { count: 1, amount: 300 },
  agreementCoverage: { studentsCovered: 2, activeAgreements: 1, invoicedViaAgreement: { count: 1, amount: 500 } },
  cashToday: { date: '2026-12-05', total: 150, paymentCount: 1, byMethod: { cash: 150 }, lastPaymentAt: '2026-12-05T04:00:00.000Z' },
  paymentsByGateway: { cash: 2 },
  paymentsByGatewayAmount: { cash: 400 },
  byGradeLevel: [{ gradeLevel: '6', invoiceCount: 2, totalInvoiced: 1500, totalCollected: 400, outstanding: 1100 }],
  bySection: [
    { gradeLevel: '6', section: 'A', invoiceCount: 1, totalInvoiced: 1000, totalCollected: 400, outstanding: 600 },
    { gradeLevel: '6', section: null, invoiceCount: 1, totalInvoiced: 500, totalCollected: 0, outstanding: 500 },
  ],
  bySectionYear: { academicYearId: 'y1', academicYear: '2083-84' },
  byFeeType: [{ feeType: 'tuition', invoiceCount: 2, totalAmount: 1500, collectedAmount: 400 }],
  agingReport: [
    {
      label: 'Current', minDays: 0, maxDays: 0, count: 1, amount: 500, accountCount: 1,
      notDue: { count: 1, amount: 500 }, dueToday: { count: 0, amount: 0 },
    },
    { label: '1-30 days', minDays: 1, maxDays: 30, count: 1, amount: 600, accountCount: 1 },
    { label: '31-60 days', minDays: 31, maxDays: 60, count: 0, amount: 0, accountCount: 0 },
    { label: '61-90 days', minDays: 61, maxDays: 90, count: 0, amount: 0, accountCount: 0 },
    { label: '90+ days', minDays: 91, maxDays: null, count: 0, amount: 0, accountCount: 0 },
  ],
  agingDueNext7Days: { from: '2026-12-05', to: '2026-12-11', count: 0, accountCount: 0, amount: 0 },
  overdueAccounts: { over30: 0, asOf: '2026-12-05', scope: { academicYear: '2083', from: '2026-11-01', to: '2026-11-30' } },
  monthlyCollections: [
    { month: '2083-08', collected: 400, invoiced: 1500, paymentCount: 2, startDate: '2026-11-17', endDate: '2026-12-15' },
  ],
  months: [
    { month: '2083-08', startDate: '2026-11-17', endDate: '2026-12-15', billed: 1500, paidOnBills: 400, moneyIn: 400, payments: 2, byMethod: { cash: 400, bank: 0, cheque: 0, wallet: 0 } },
  ],
  discounts: 0,
  recentPayments: [
    { id: 'p1', amount: 150, gateway: 'cash', status: 'completed', receiptNumber: 'R-1', paidAt: '2026-12-05T04:00:00.000Z', createdAt: '2026-12-05T04:00:00.000Z', gradeLevel: '6' },
  ],
  recentInvoices: [
    { id: 'i1', invoiceNumber: 'INV-1', studentName: 'Student', grandTotal: 1000, amountDue: 600, status: 'partially_paid', issuedDate: '2026-11-20', createdAt: '2026-11-20T00:00:00.000Z' },
  ],
};

describe('dashboardSummarySchema', () => {
  it('parses the full service output without stripping a key', () => {
    expect(dashboardSummarySchema.parse(summary)).toEqual(summary);
  });

  it('still parses an older backend without the new blocks', () => {
    const {
      pastDuePartiallyPaid: _p, draftTotals: _d, agreementCoverage: _a, cashToday: _c, ...older
    } = summary;
    const legacy = {
      ...older,
      overdueAccounts: { over30: 0, asOf: '2026-12-05' },
      agingReport: older.agingReport.map(({ label, minDays, maxDays, count, amount }) => ({ label, minDays, maxDays, count, amount })),
      monthlyCollections: [{ month: '2026-11', collected: 400, invoiced: 1500, paymentCount: 2 }],
    };
    expect(dashboardSummarySchema.parse(legacy)).toEqual(legacy);
  });

  it('accepts a null lastPaymentAt on an empty day', () => {
    const empty = { ...summary, cashToday: { date: '2026-12-05', total: 0, paymentCount: 0, byMethod: {}, lastPaymentAt: null } };
    expect(dashboardSummarySchema.parse(empty).cashToday?.lastPaymentAt).toBeNull();
  });
});

describe('dashboardFiltersSchema', () => {
  it('takes excludeDrafts as the query string or a boolean', () => {
    expect(dashboardFiltersSchema.parse({ excludeDrafts: 'false' })).toEqual({ excludeDrafts: 'false' });
    expect(dashboardFiltersSchema.parse({ excludeDrafts: true })).toEqual({ excludeDrafts: true });
    expect(dashboardFiltersSchema.safeParse({ excludeDrafts: 'no' }).success).toBe(false);
  });
});
