import { z } from 'zod';
import { uuidSchema } from '../common';

/** #1513 — `POST fee-structures?action=copy-year`. */
export const copyFeeYearSchema = z.object({
  fromAcademicYearId: uuidSchema,
  toAcademicYearId: uuidSchema,
  feeStructureIds: z.array(uuidSchema).max(200).optional(),
  percentChange: z.number().min(-100).max(1000).optional(),
});
export type CopyFeeYearDto = z.infer<typeof copyFeeYearSchema>;

/** #1508 — `GET fee-structures/usage?view=duplicates`. */
export const possibleDuplicateSchema = z.object({
  studentId: z.string(),
  studentName: z.string(),
  familyId: z.string(),
  feeName: z.string(),
  reason: z.enum(['same_period', 'one_time_repeat']),
  billingPeriod: z.string().optional(),
  invoiceIds: z.array(z.string()),
  invoiceNumbers: z.array(z.string()),
  amount: z.number(),
});
export type PossibleDuplicate = z.infer<typeof possibleDuplicateSchema>;

export const possibleDuplicatesResponseSchema = z.object({
  schoolId: z.string(),
  academicYear: z.string(),
  items: z.array(possibleDuplicateSchema),
  truncated: z.boolean(),
});
export type PossibleDuplicatesResponse = z.infer<typeof possibleDuplicatesResponseSchema>;

/** #1517 — `GET fee-structures/usage?view=cleanup`. */
export const feeCleanupReportSchema = z.object({
  schoolId: z.string(),
  academicYear: z.string(),
  sameNameCopies: z.array(z.object({ name: z.string(), feeStructureIds: z.array(z.string()) })),
  testRecords: z.array(z.object({ feeStructureId: z.string(), name: z.string() })),
  gradesWithoutTuition: z.array(z.string()),
});
export type FeeCleanupReportResponse = z.infer<typeof feeCleanupReportSchema>;

/** #1486 / #1509 — `GET agreements?view=summary`. */
export const agreementsSummarySchema = z.object({
  asOf: z.string(),
  inForce: z.object({ agreements: z.number().int(), students: z.number().int(), families: z.number().int() }),
  money: z.object({ agreed: z.number(), billed: z.number(), collected: z.number(), outstanding: z.number(), notYetBilled: z.number() }),
  counts: z.object({
    draft: z.number().int(), behind: z.number().int(), notBilledYet: z.number().int(), endingIn30Days: z.number().int(),
    studentLeftSchool: z.number().int(), ended: z.number().int(),
  }),
  byMonth: z.array(z.object({ month: z.string(), billed: z.number(), collected: z.number() })),
  /** Late money on the invoices each in-force agreement priced (#1509). */
  arrears: z.object({ total: z.number(), agreements: z.array(z.object({ agreementId: z.string(), title: z.string(), amount: z.number() })) }),
  /** What the in-force agreements bill below the standard fees, summed (#1509, from #1488). */
  belowStandard: z.object({ total: z.number(), agreements: z.array(z.object({ agreementId: z.string(), title: z.string(), amount: z.number() })) }),
  partial: z.boolean().optional(),
});
export type AgreementsSummary = z.infer<typeof agreementsSummarySchema>;

/**
 * #1493 — `POST agreements/:id/cancel` with `mode: 'end'` and `endMode` (the mode below). `date` ends on `endsOn`, `termEnd` on the
 * agreement's own end date, `mistake` at once and only when nothing was billed.
 * `paidAhead.action` is required when money was paid past the end.
 */
export const endAgreementSchema = z.object({
  version: z.number().int().min(1),
  mode: z.enum(['date', 'termEnd', 'mistake']),
  endsOn: z.string().date().optional(),
  paidAhead: z.object({ action: z.enum(['refund', 'keep']) }).optional(),
  reason: z.string().min(1).max(500),
});
export type EndAgreementDto = z.infer<typeof endAgreementSchema>;

/** #1504 — `POST payments?action=drawer-close`: the signed-in cashier counts their own cash for a school day. */
export const closeDrawerSchema = z.object({
  day: z.string().date(),
  countedCash: z.number().min(0).max(100_000_000),
  note: z.string().max(500).optional(),
});
export type CloseDrawerDto = z.infer<typeof closeDrawerSchema>;

export const drawerCloseSchema = z.object({
  schoolId: z.string(),
  day: z.string(),
  cashierId: z.string(),
  /** Cash taken by the cashier that day, net of refunds on those payments. */
  expectedCash: z.number(),
  countedCash: z.number(),
  /** `countedCash - expectedCash`; negative is short. */
  difference: z.number(),
  paymentCount: z.number().int(),
  note: z.string().optional(),
  closedAt: z.string(),
});
export type DrawerClose = z.infer<typeof drawerCloseSchema>;
