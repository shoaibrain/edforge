import { z } from 'zod';
import { uuidSchema } from '../common';

/** #1513 — `POST fee-structures/copy-year`. */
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
