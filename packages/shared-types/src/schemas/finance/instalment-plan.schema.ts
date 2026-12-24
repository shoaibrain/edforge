/**
 * Instalment plans (#1875): a dated promise to pay an account's balance in 2 to 12
 * parts. Rows are immutable; state is derived from payments made since the plan.
 * Dates are Gregorian (AD) school-local days (`YYYY-MM-DD`), never Bikram Sambat.
 */

import { z } from 'zod';

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const createInstalmentPlanSchema = z.object({
  studentId: z.string().uuid(),
  instalments: z
    .array(z.object({ dueDate: isoDay, amount: z.number().positive().max(100_000_000) }))
    .min(2)
    .max(12),
  note: z.string().trim().max(1000).optional(),
});
export type CreateInstalmentPlanDto = z.infer<typeof createInstalmentPlanSchema>;

export const instalmentStateEnum = z.enum(['kept', 'upcoming', 'due', 'late']);
export type InstalmentState = z.infer<typeof instalmentStateEnum>;

export const instalmentPlanSchema = z.object({
  id: z.string(),
  schoolId: z.string(),
  studentId: z.string(),
  /** `awaiting_family`: approved, not started until the family agrees (finMoneyApprovals). */
  state: z.enum(['active', 'completed', 'broken', 'cancelled', 'superseded', 'awaiting_family']),
  instalments: z.array(
    z.object({
      seq: z.number().int().positive(),
      dueDate: isoDay,
      amount: z.number(),
      /** Live plans only. */
      state: instalmentStateEnum.optional(),
      /** What still has to be paid for this instalment's running total to be met. */
      owed: z.number().nonnegative().optional(),
    }),
  ),
  totalPaidAtPlan: z.number(),
  balanceAtPlan: z.number(),
  remaining: z.number().optional(),
  note: z.string().optional(),
  createdAt: z.string(),
  createdBy: z.string(),
  cancelledAt: z.string().optional(),
  agreedAt: z.string().optional(),
  agreedBy: z.string().optional(),
  /** `family`: a parent agreed in the app; `recorded`: finance staff recorded the family's agreement. */
  agreedVia: z.enum(['family', 'recorded']).optional(),
});
export type InstalmentPlanView = z.infer<typeof instalmentPlanSchema>;

export const agreeInstalmentPlanSchema = z.object({
  /** Staff recording the family's agreement say how it was given, e.g. "signed at the office". */
  note: z.string().trim().max(500).optional(),
});
export type AgreeInstalmentPlanDto = z.infer<typeof agreeInstalmentPlanSchema>;

/** The reminder the accountant is offered for an account. The screen words it; a person sends it. */
export const reminderSuggestionSchema = z.object({
  kind: z.enum(['INSTALMENT_LATE', 'PROMISE_BROKEN', 'INSTALMENT_DUE', 'OVERDUE']),
  amount: z.number().nonnegative(),
  dueDate: isoDay.optional(),
});
export type ReminderSuggestion = z.infer<typeof reminderSuggestionSchema>;
