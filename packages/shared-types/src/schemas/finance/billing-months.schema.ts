import { z } from 'zod';

/** The months of the year a school bills its monthly fees, numbered in its own calendar (1 to 12). */
const monthNumbers = z.array(z.number().int().min(1).max(12)).min(1, 'Choose at least one month').max(12)
  .refine((months) => new Set(months).size === months.length, 'Each month can be listed once');

export const saveBillingMonthsSchema = z.object({
  months: monthNumbers,
  version: z.number().int().min(0).optional(),
});
export type SaveBillingMonthsDto = z.infer<typeof saveBillingMonthsSchema>;

export const billingMonthsResponseSchema = z.object({
  schoolId: z.string(),
  switchOn: z.boolean(),
  calendarSystem: z.enum(['gregorian', 'bikram_sambat']),
  /** All twelve when the school has chosen none or the switch is off. */
  months: z.array(z.number().int().min(1).max(12)),
  version: z.number().int().min(0),
});
export type BillingMonthsResponse = z.infer<typeof billingMonthsResponseSchema>;
