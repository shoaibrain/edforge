/**
 * Dashboard Summary Schema
 *
 * Zod schemas for finance dashboard API responses.
 * Mirrors the DashboardSummary interface in dashboard.service.ts.
 */

import { z } from 'zod';

export const gradeLevelBreakdownSchema = z.object({
  gradeLevel: z.string(),
  invoiceCount: z.number().int(),
  totalInvoiced: z.number(),
  totalCollected: z.number(),
  outstanding: z.number(),
});

export type GradeLevelBreakdown = z.infer<typeof gradeLevelBreakdownSchema>;

/** #2365 — one class section of one grade; `section: null` holds what has no section that year. */
export const sectionBreakdownSchema = gradeLevelBreakdownSchema.extend({
  section: z.string().nullable(),
});

export type SectionBreakdown = z.infer<typeof sectionBreakdownSchema>;

export const feeTypeBreakdownSchema = z.object({
  feeType: z.string(),
  invoiceCount: z.number().int(),
  totalAmount: z.number(),
  collectedAmount: z.number(),
});

export type FeeTypeBreakdown = z.infer<typeof feeTypeBreakdownSchema>;

export const agingSubTotalSchema = z.object({
  count: z.number().int(),
  amount: z.number(),
});

export type AgingSubTotal = z.infer<typeof agingSubTotalSchema>;

export const agingBucketSchema = z.object({
  label: z.string(),
  minDays: z.number().int(),
  maxDays: z.number().int().nullable(),
  count: z.number().int(),
  amount: z.number(),
  // Distinct student accounts with an invoice in the bucket (`count` counts
  // invoices). Optional: absent from an older backend.
  accountCount: z.number().int().optional(),
  // `Current` bucket only: open invoices not yet due (`notDue`) and due today
  // (`dueToday`), school day. They add up to the bucket. Optional: absent on
  // other buckets and from an older backend.
  notDue: agingSubTotalSchema.optional(),
  dueToday: agingSubTotalSchema.optional(),
});

export type AgingBucket = z.infer<typeof agingBucketSchema>;

// Open invoices due from `from` (today, school timezone) through `to` (six
// days later), not yet overdue. Kept out of `agingReport` so clients that sum
// or chart its buckets are unchanged.
export const dueSoonBucketSchema = z.object({
  from: z.string(),
  to: z.string(),
  count: z.number().int(),
  accountCount: z.number().int(),
  amount: z.number(),
});

export type DueSoonBucket = z.infer<typeof dueSoonBucketSchema>;

// `month` is the school month, `YYYY-MM` in the tenant's calendar (Bikram
// Sambat year and month for a BS school, as `invoices/totals` byMonth);
// payments are placed on their school-local day, invoices on their day of
// issue. `startDate`/`endDate` are the month's first and last AD days.
// Optional: absent from an older backend, whose `month` was the UTC AD month.
export const monthlyCollectionSchema = z.object({
  month: z.string(),
  collected: z.number(),
  invoiced: z.number(),
  paymentCount: z.number().int(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
});

export type MonthlyCollection = z.infer<typeof monthlyCollectionSchema>;

// #1894 — money in per day (by payment date, net of refunds) for the month asked
// for, or the current one, up to today. Zero days are in the series.
export const dailyCollectionSchema = z.object({
  date: z.string(),
  collected: z.number(),
  paymentCount: z.number().int(),
  byMethod: z.object({ cash: z.number(), bank: z.number(), cheque: z.number(), wallet: z.number() }),
});

export type DailyCollection = z.infer<typeof dailyCollectionSchema>;

// #1501 — the school months of the Overview strip. `billed`: invoices issued in
// the month, net of discounts and credits; `paidOnBills`: paid so far on those
// invoices; `moneyIn`: payments by payment date, net of refunds (never divide
// it by `billed`). `byMethod`: cash, bank transfer, cheque, wallet (online).
export const dashboardMonthSchema = z.object({
  month: z.string(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  billed: z.number(),
  paidOnBills: z.number(),
  moneyIn: z.number(),
  payments: z.number().int(),
  byMethod: z.object({ cash: z.number(), bank: z.number(), cheque: z.number(), wallet: z.number() }),
});

export type DashboardMonth = z.infer<typeof dashboardMonthSchema>;

// W1C-2.3: today's collections in the school's timezone (NOW-state, not
// narrowed by the date filters), net of completed refunds.
export const dashboardCashTodaySchema = z.object({
  date: z.string(),
  total: z.number(),
  paymentCount: z.number().int(),
  byMethod: z.record(z.number()),
  lastPaymentAt: z.string().nullable(),
  // The day's first payment; with flag `finPageReads` on.
  firstPaymentAt: z.string().nullable().optional(),
});

export type DashboardCashToday = z.infer<typeof dashboardCashTodaySchema>;

export const dashboardCountAmountSchema = z.object({
  count: z.number().int(),
  amount: z.number(),
});

// FB-5.5: `studentsCovered`/`activeAgreements` are NOW-state;
// `invoicedViaAgreement` follows the filtered invoices and the draft rule.
export const dashboardAgreementCoverageSchema = z.object({
  studentsCovered: z.number().int(),
  activeAgreements: z.number().int(),
  invoicedViaAgreement: dashboardCountAmountSchema,
});

export type DashboardAgreementCoverage = z.infer<typeof dashboardAgreementCoverageSchema>;

export const overdueAccountsScopeSchema = z.object({
  academicYear: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

/** #1612 — one billing run still in draft: a grade and the period it bills. `month` is `YYYY-MM` when the period's days are known. */
export const dashboardDraftRunSchema = z.object({
  gradeLevel: z.string(),
  billingPeriod: z.string().optional(),
  month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  count: z.number().int().nonnegative(),
  amount: z.number(),
});
export type DashboardDraftRun = z.infer<typeof dashboardDraftRunSchema>;

export const dashboardSummarySchema = z.object({
  totalInvoiced: z.number(),
  totalCollected: z.number(),
  // #1500: `totalCollected` is money received in the range by payment date,
  // net of refunds, previous-balance money included (= payments/summary
  // `netCollected`); `collectedPaymentCount` counts those payments.
  collectedPaymentCount: z.number().int().optional(),
  // Of `totalCollected`, what went to previous (opening) balances. Not part of
  // `collectionRate`, which stays on invoices. Optional: absent from a backend
  // older than this field.
  previousBalanceCollected: z.number().optional(),
  outstanding: z.number(),
  // FIN-2: previous dues (opening balances) still owed today, summed over
  // billing accounts. Shown next to `outstanding`, never added into it, and
  // not narrowed by the date filters. Optional: absent from an older backend.
  previousBalanceOutstanding: z.number().optional(),
  // FIN-2: how many students still owe a previous balance.
  previousBalanceAccounts: z.number().int().optional(),
  // FIN-8.10: what `outstanding` sums. 'invoices' = Σ amountDue of issued
  // invoices; it excludes previous dues (opening balances), which the Student
  // Accounts summary's `totalOutstanding` includes. Label it "Invoiced
  // outstanding". Optional: absent from a backend older than FIN-8.10.
  outstandingSource: z.literal('invoices').optional(),
  // Students with money in `outstanding`, leavers included. Optional: absent
  // from an older backend.
  studentsOwing: z.number().int().optional(),
  // FIN-8.10: the server stopped reading at its row ceiling; every figure
  // is partial. Optional: absent from a backend older than FIN-8.10.
  truncated: z.boolean().optional(),
  overdue: z.number(),
  /** #1794: collectedOnBills ÷ totalInvoiced; null when nothing is billed. */
  collectionRate: z.number().nullable(),
  /** #1794: paid against this view's bills; previous dues excluded. Optional: absent from an older backend. */
  collectedOnBills: z.number().optional(),
  invoicesByStatus: z.record(z.number()),
  // FB-0.1(d): past-due partially_paid invoices, also counted under
  // `invoicesByStatus.overdue`. Optional: absent from an older backend.
  pastDuePartiallyPaid: dashboardCountAmountSchema.optional(),
  // FB-0.3(b): draft invoices (count + Σ grandTotal), always reported.
  // `byRun` (#1612): the drafts per grade and billing period; absent from an older backend.
  draftTotals: dashboardCountAmountSchema.extend({ byRun: z.array(dashboardDraftRunSchema).optional() }).optional(),
  /** #1505 — cheques recorded and not yet cleared (count + amount); absent from an older backend or with the switch off. */
  chequesNotCleared: dashboardCountAmountSchema.optional(),
  agreementCoverage: dashboardAgreementCoverageSchema.optional(),
  cashToday: dashboardCashTodaySchema.optional(),
  // Completed payments per gateway: `paymentsByGateway` counts them,
  // `paymentsByGatewayAmount` sums their amounts under the same keys.
  // Optional: absent from an older backend.
  paymentsByGateway: z.record(z.number()),
  paymentsByGatewayAmount: z.record(z.number()).optional(),
  byGradeLevel: z.array(gradeLevelBreakdownSchema),
  // #2365: `byGradeLevel` split by class section, same invoices, exact to the
  // cent; absent with flag `finOwedBySection` off or the sections unreadable.
  bySection: z.array(sectionBreakdownSchema).optional(),
  bySectionYear: z.object({ academicYearId: z.string(), academicYear: z.string() }).optional(),
  // Who is past due in each section of `bySection`, most owed first.
  lateBySection: z.array(z.object({
    gradeLevel: z.string(),
    section: z.string().nullable(),
    students: z.array(z.object({ studentId: z.string(), studentName: z.string(), amountDue: z.number() })),
  })).optional(),
  // The fee type `bySection` and `lateBySection` were narrowed to; absent when they cover every fee.
  bySectionFeeType: z.string().optional(),
  // The term the figures cover, when `termId` asked for one (#2674).
  term: z.object({ termId: z.string(), name: z.string(), startDate: z.string(), endDate: z.string() }).optional(),
  // Billed and not yet due, per fee; with flag `finPageReads` on.
  notDueByFee: z.array(z.object({ feeType: z.string(), name: z.string().optional(), amount: z.number(), firstDueDate: z.string() })).optional(),
  // Months of `months` with unpaid bills: how many, and days the oldest is past due.
  stillOutByMonth: z.array(z.object({ month: z.string(), bills: z.number().int(), daysLate: z.number().int() })).optional(),
  byFeeType: z.array(feeTypeBreakdownSchema),
  agingReport: z.array(agingBucketSchema),
  agingDueNext7Days: dueSoonBucketSchema.optional(),
  // #1610: distinct student accounts with an open invoice more than 30 days
  // past due as of `asOf` (today, school timezone), over the same filtered
  // invoices the invoice counts use; `scope` echoes the filters applied
  // (absent from a backend that did not narrow it). Previous dues (opening
  // balances) have no due date and are not counted. Optional: absent from an
  // older backend.
  overdueAccounts: z.object({
    over30: z.number().int(),
    asOf: z.string(),
    scope: overdueAccountsScopeSchema.optional(),
  }).optional(),
  monthlyCollections: z.array(monthlyCollectionSchema),
  /** Optional: absent from a backend older than #1894. */
  dailyCollections: z.array(dailyCollectionSchema).optional(),
  months: z.array(dashboardMonthSchema).optional(),
  discounts: z.number().optional(),
  // #1501: share of last year's bills paid by the matching day of last year
  // (as many days after its start as today is after this year's). Absent when
  // there is no previous year with bills by then, or from an older backend.
  lastYearSameDate: z.object({
    paidShare: z.number().min(0).max(1),
    asOf: z.string(),
    academicYear: z.string(),
  }).optional(),
  recentPayments: z.array(z.object({
    id: z.string(),
    amount: z.number(),
    gateway: z.string(),
    status: z.string(),
    receiptNumber: z.string().optional(),
    paidAt: z.string().optional(),
    createdAt: z.string(),
    // The payer's grade, snapshotted on the payment.
    gradeLevel: z.string().optional(),
    // #1507: the students the payment touched, and who took it.
    studentName: z.string().optional(),
    createdByName: z.string().optional(),
  })),
  recentInvoices: z.array(z.object({
    id: z.string(),
    invoiceNumber: z.string(),
    studentName: z.string(),
    grandTotal: z.number(),
    amountDue: z.number(),
    status: z.string(),
    issuedDate: z.string(),
    createdAt: z.string(),
  })),
});

export type DashboardSummary = z.infer<typeof dashboardSummarySchema>;

export const dashboardFiltersSchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  academicYear: z.string().optional(),
  academicYearId: z.string().optional(),
  // A school month YYYY-MM (Bikram Sambat on a BS school); sets from and to.
  month: z.string().optional(),
  // FB-0.3(b): drafts are left out of the headline money figures unless this
  // is `false` (the query string 'false'); any other value keeps them out.
  excludeDrafts: z.union([z.boolean(), z.enum(['true', 'false'])]).optional(),
});

export type DashboardFilters = z.infer<typeof dashboardFiltersSchema>;
