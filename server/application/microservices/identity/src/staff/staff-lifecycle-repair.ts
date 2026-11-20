/**
 * CORE-6.B10 (LC-01; R3/R6) — the repair command the identity jobs function
 * accepts: finish what an ended employment implies for one staff member who
 * still has access. Only an operator script invokes it (lambda:InvokeFunction),
 * and it can only remove access an ended status already says must go.
 */
export const REPAIR_STAFF_LIFECYCLE = 'repairStaffLifecycle';
export const REPAIR_ACTOR = 'system:staff-lifecycle-repair';

export interface RepairStaffLifecycleJob {
  version: 1;
  command: typeof REPAIR_STAFF_LIFECYCLE;
  tenantId: string;
  staffId: string;
  dryRun: boolean;
}

export type RepairStaffLifecycleResult =
  | { ok: true; outcome: 'planned' | 'applied'; effects: string[] }
  | { ok: false; code: string; status: number; retryable: boolean };

const ID = /^[A-Za-z0-9-]{1,64}$/;

export function isRepairStaffLifecycleJob(event: unknown): event is RepairStaffLifecycleJob {
  const e = event as Partial<RepairStaffLifecycleJob> | null;
  return !!e && e.version === 1 && e.command === REPAIR_STAFF_LIFECYCLE
    && typeof e.tenantId === 'string' && ID.test(e.tenantId)
    && typeof e.staffId === 'string' && ID.test(e.staffId)
    && typeof e.dryRun === 'boolean';
}
