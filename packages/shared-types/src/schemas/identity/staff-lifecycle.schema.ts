/**
 * Staff lifecycle command schemas (Platform Core S6, CORE-6.B00; LC-01,
 * LC-04, LC-06; POL-02, POL-07).
 *
 * `PATCH /staff/:staffId/employment-status` takes `updateEmploymentStatusSchema`
 * (staff.schema.ts) as its body; with `?dryRun=true` it returns the effect
 * plan and writes nothing. An executed or scheduled transition returns the
 * same plan with its outcome. Each executed transition writes one history row.
 */

import { z } from 'zod';
import { dateSchema, isoDateSchema } from '../common';
import { employmentStatusSchema } from './staff.schema';

// ============================================
// Effects
// ============================================

/**
 * One thing a transition does. `deferred` marks an account effect the
 * `lifecycleRevoke` flag holds back (CORE-6.B04): listed, not run.
 */
export const staffLifecycleEffectSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('end_assignment'), schoolId: z.string(), role: z.string(), endDate: dateSchema }),
  z.object({ kind: z.literal('remove_staff_grant'), schoolId: z.string(), role: z.string() }),
  /** A grant the transition leaves in place (a guardian's Parent, a Student). */
  z.object({ kind: z.literal('keep_grant'), schoolId: z.string(), role: z.string(), source: z.string() }),
  z.object({ kind: z.literal('disable_login'), deferred: z.boolean().optional() }),
  z.object({ kind: z.literal('enable_login'), deferred: z.boolean().optional() }),
  z.object({ kind: z.literal('end_sessions'), deferred: z.boolean().optional() }),
  z.object({ kind: z.literal('demote_tenant_admin'), deferred: z.boolean().optional() }),
  /** Rehire: termination fields cleared; access returns only with a new assignment. */
  z.object({ kind: z.literal('clear_termination') }),
]);
export type StaffLifecycleEffect = z.infer<typeof staffLifecycleEffectSchema>;

// ============================================
// Plan and result
// ============================================

export const staffLifecyclePlanSchema = z.object({
  staffId: z.string(),
  from: employmentStatusSchema,
  to: employmentStatusSchema,
  effectiveDate: dateSchema,
  /** `effectiveDate` is after today: the transition runs on that date (CORE-6.B06). */
  scheduled: z.boolean(),
  effects: z.array(staffLifecycleEffectSchema),
});
export type StaffLifecyclePlanDto = z.infer<typeof staffLifecyclePlanSchema>;

export const staffLifecycleOutcomeSchema = z.enum(['planned', 'applied', 'scheduled']);
export type StaffLifecycleOutcome = z.infer<typeof staffLifecycleOutcomeSchema>;

/** The response of `PATCH /staff/:staffId/employment-status` (dry run or not). */
export const staffLifecycleResultSchema = z.object({
  outcome: staffLifecycleOutcomeSchema,
  plan: staffLifecyclePlanSchema,
  /** The scheduled item's id when `outcome` is `scheduled`. */
  scheduledId: z.string().optional(),
});
export type StaffLifecycleResultDto = z.infer<typeof staffLifecycleResultSchema>;

// ============================================
// Scheduled change (#1555)
// ============================================

/**
 * The pending future-dated change of `GET /staff/:staffId/employment-status`;
 * `scheduledId` is the `scheduledId` the PATCH returned. `dueAt` is when it
 * runs next: the start of `effectiveDate` in the tenant's timezone, later
 * after a failed attempt.
 */
export const staffScheduledChangeSchema = z.object({
  scheduledId: z.string(),
  employmentStatus: employmentStatusSchema,
  effectiveDate: dateSchema,
  reason: z.string().optional(),
  notes: z.string().optional(),
  createdAt: isoDateSchema,
  dueAt: isoDateSchema,
});
export type StaffScheduledChangeDto = z.infer<typeof staffScheduledChangeSchema>;

/** `item` is null when nothing is pending (none was scheduled, it ran, or it was cancelled). */
export const staffScheduledChangeResponseSchema = z.object({
  item: staffScheduledChangeSchema.nullable(),
});
export type StaffScheduledChangeResponseDto = z.infer<typeof staffScheduledChangeResponseSchema>;

/** `?dryRun=true` returns the plan only. */
export const staffLifecycleQuerySchema = z.object({
  dryRun: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
});
export type StaffLifecycleQueryDto = z.infer<typeof staffLifecycleQuerySchema>;
