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

export const feeTypeBreakdownSchema = z.object({
  feeType: z.string(),
  invoiceCount: z.number().int(),
  totalAmount: z.number(),
  collectedAmount: z.number(),
});

export type FeeTypeBreakdown = z.infer<typeof feeTypeBreakdownSchema>;

export const agingBucketSchema = z.object({
  label: z.string(),
  minDays: z.number().int(),
  maxDays: z.number().int().nullable(),
  count: z.number().int(),
  amount: z.number(),
  // Distinct student accounts with an invoice in the bucket (`count` counts
  // invoices). Optional: absent from an older backend.
  accountCount: z.number().int().optional(),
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

export const monthlyCollectionSchema = z.object({
  month: z.string(), // YYYY-MM
  collected: z.number(),
  invoiced: z.number(),
  paymentCount: z.number().int(),
});

export type MonthlyCollection = z.infer<typeof monthlyCollectionSchema>;

export const dashboardSummarySchema = z.object({
  totalInvoiced: z.number(),
  totalCollected: z.number(),
  // Money received against previous (opening) balances. Not part of
  // `totalCollected` (invoice payments) or `collectionRate`. Optional: absent
  // from a backend older than this field.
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
  // FIN-8.10: the server stopped reading at its row ceiling; every figure
  // is partial. Optional: absent from a backend older than FIN-8.10.
  truncated: z.boolean().optional(),
  overdue: z.number(),
  collectionRate: z.number(),
  invoicesByStatus: z.record(z.number()),
  // Completed payments per gateway: `paymentsByGateway` counts them,
  // `paymentsByGatewayAmount` sums their amounts under the same keys.
  // Optional: absent from an older backend.
  paymentsByGateway: z.record(z.number()),
  paymentsByGatewayAmount: z.record(z.number()).optional(),
  byGradeLevel: z.array(gradeLevelBreakdownSchema),
  byFeeType: z.array(feeTypeBreakdownSchema),
  agingReport: z.array(agingBucketSchema),
  agingDueNext7Days: dueSoonBucketSchema.optional(),
  // #1610: distinct student accounts with an open invoice more than 30 days
  // past due as of `asOf` (today, school timezone). Not narrowed by the date
  // filters. Previous dues (opening balances) have no due date and are not
  // counted. Optional: absent from an older backend.
  overdueAccounts: z.object({
    over30: z.number().int(),
    asOf: z.string(),
  }).optional(),
  monthlyCollections: z.array(monthlyCollectionSchema),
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
});

export type DashboardFilters = z.infer<typeof dashboardFiltersSchema>;
