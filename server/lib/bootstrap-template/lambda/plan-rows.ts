/**
 * #1958 — the tenant plan row (`{tenantId}/PLAN` in the platform table) and
 * the dates on it. One shape for every writer: the sign-up result consumer
 * starts the trial, the plan clock moves it on. Storage design:
 * docs/architecture/signup-billing-storage.md section 3.1.
 */

/** Nepal keeps UTC+05:45 all year (no daylight saving), so a fixed offset is exact. */
const NEPAL_OFFSET_MS = (5 * 60 + 45) * 60_000;

export type PlanCode = 'FREE_TRIAL' | 'FREE' | 'PAID';
export type PlanLifecycleState = 'trial' | 'active' | 'overdue' | 'readonly' | 'suspended';

/** The day it is in Nepal at `now`, `YYYY-MM-DD`. */
export function nepalDay(now: Date): string {
  return new Date(now.getTime() + NEPAL_OFFSET_MS).toISOString().slice(0, 10);
}

/** `day` plus `days` calendar days, `YYYY-MM-DD`. */
export function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The sweep key the plan clock queries while a state needs a daily look; removed when it clears. */
export function lifecycleSweepKeys(state: 'trial' | 'overdue', dueDay: string, tenantId: string): { gsi1pk: string; gsi1sk: string } {
  return { gsi1pk: `LIFECYCLE#${state}`, gsi1sk: `${dueDay}#${tenantId}` };
}

/**
 * A new tenant's plan row: a full trial with no student cap, starting on the
 * Nepal day of `now` and ending `trialDays` later (the first day not in trial).
 */
export function trialPlanRow(tenantId: string, now: Date, trialDays: number): Record<string, unknown> {
  if (!Number.isInteger(trialDays) || trialDays < 1) throw new Error('trialDays must be a positive whole number');
  const trialStartsOn = nepalDay(now);
  const trialEndsOn = addDays(trialStartsOn, trialDays);
  return {
    pk: tenantId,
    sk: 'PLAN',
    planCode: 'FREE_TRIAL' satisfies PlanCode,
    lifecycleState: 'trial' satisfies PlanLifecycleState,
    trialStartsOn,
    trialEndsOn,
    ...lifecycleSweepKeys('trial', trialEndsOn, tenantId),
    version: 1,
    updatedAt: now.toISOString(),
    updatedBy: 'system',
    source: 'signup',
  };
}
