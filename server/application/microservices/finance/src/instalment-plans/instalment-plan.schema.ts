import { z } from 'zod';

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Amounts are rupees in whole paisa; the rules in `validatePlan` decide the rest against the live balance and school date. */
export const createInstalmentPlanSchema = z.object({
  studentId: z.string().uuid(),
  instalments: z
    .array(z.object({ dueDate: isoDay, amount: z.number().positive().max(100_000_000) }))
    .min(2)
    .max(12),
  note: z.string().trim().max(1000).optional(),
});
export type CreateInstalmentPlanDto = z.infer<typeof createInstalmentPlanSchema>;

export type InstalmentPlanView = {
  id: string;
  schoolId: string;
  studentId: string;
  state: 'active' | 'completed' | 'broken' | 'cancelled' | 'superseded';
  instalments: Array<{ seq: number; dueDate: string; amount: number; state?: 'kept' | 'upcoming' | 'due' | 'late' }>;
  totalPaidAtPlan: number;
  balanceAtPlan: number;
  remaining?: number;
  note?: string;
  createdAt: string;
  createdBy: string;
  cancelledAt?: string;
};
