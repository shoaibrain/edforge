import type { StaffLifecycleEffect, StaffLifecyclePlanDto } from '@aibrains/shared-types';
import type { EmploymentStatus } from '../common/entities/staff.entity';
import { STAFF_SCHOOL_ROLES } from '../common/entities/role-assignment.entity';

/**
 * CORE-6.B01 (LC-04, LC-06; POL-02) — the staff employment transition table.
 *
 * Pure: given the staff member, the user's live grants and the target
 * status, it says which transitions are allowed and what each one does. The
 * lifecycle command (6.B02 onwards) loads the inputs, shows the plan on a dry
 * run and executes it otherwise.
 *
 * POL-02 recommended default (A, not yet signed):
 * - ending employment (terminated, resigned, retired) ends the active
 *   assignments and the staff grants on the effective date, keeps every other
 *   grant (a guardian's Parent), always ends sessions, always demotes a
 *   TenantAdmin, and disables the login only when no other grant remains;
 * - `suspended` disables the login and ends sessions, keeping grants;
 * - `on_leave` changes no access;
 * - returning to `active` from `suspended` re-enables the login; rehire from
 *   an ended employment clears the termination and re-enables the login, and
 *   access comes back only with a new assignment.
 * Option B disables the login on ending employment even when other grants
 * remain.
 */

export const ENDED_EMPLOYMENT: ReadonlySet<EmploymentStatus> = new Set(['terminated', 'resigned', 'retired']);

/** Allowed targets from each status. Ended employment only rehires. */
export const TRANSITIONS: Readonly<Record<EmploymentStatus, readonly EmploymentStatus[]>> = {
  active: ['terminated', 'resigned', 'retired', 'suspended', 'on_leave'],
  on_leave: ['active', 'terminated', 'resigned', 'retired', 'suspended'],
  suspended: ['active', 'terminated', 'resigned', 'retired'],
  terminated: ['active'],
  resigned: ['active'],
  retired: ['active'],
};

export type Pol02Option = 'A' | 'B';

export interface LifecycleAssignment {
  schoolId: string;
  role: string;
  endDate?: string;
}

/** A live grant the staff member's user holds, at any school. */
export interface LifecycleGrant {
  schoolId: string;
  role: string;
  source: string;
}

export interface LifecycleInput {
  staffId: string;
  from: EmploymentStatus;
  to: EmploymentStatus;
  effectiveDate: string;
  /** Today in the tenant's calendar, YYYY-MM-DD. */
  today: string;
  assignments: LifecycleAssignment[];
  /** Absent when the staff member has no linked login. */
  account?: { globalRole?: string; grants: LifecycleGrant[] };
  option?: Pol02Option;
  /** `lifecycleRevoke` off: account effects are listed as deferred, not run (CORE-6.B04). */
  deferAccountEffects?: boolean;
}

export type LifecyclePlanResult =
  | { ok: true; plan: StaffLifecyclePlanDto }
  | { ok: false; code: 'NO_CHANGE' | 'INVALID_TRANSITION'; allowed: readonly EmploymentStatus[] };

/** A grant the employment owns: a staff grant, or a legacy grant of a staff-only role. */
export function isEmploymentGrant(g: LifecycleGrant): boolean {
  return g.source === 'staff' || (g.source === 'legacy' && (STAFF_SCHOOL_ROLES as ReadonlySet<string>).has(g.role));
}

export function planTransition(input: LifecycleInput): LifecyclePlanResult {
  const allowed = TRANSITIONS[input.from] ?? [];
  if (input.from === input.to) return { ok: false, code: 'NO_CHANGE', allowed };
  if (!allowed.includes(input.to)) return { ok: false, code: 'INVALID_TRANSITION', allowed };

  const deferred = input.deferAccountEffects ? { deferred: true } : {};
  const effects: StaffLifecycleEffect[] = [];
  const account = input.account;

  if (ENDED_EMPLOYMENT.has(input.to)) {
    for (const a of input.assignments) {
      if (!a.endDate || a.endDate > input.effectiveDate) {
        effects.push({ kind: 'end_assignment', schoolId: a.schoolId, role: a.role, endDate: input.effectiveDate });
      }
    }
    if (account) {
      const kept = account.grants.filter((g) => !isEmploymentGrant(g));
      for (const g of account.grants.filter(isEmploymentGrant)) effects.push({ kind: 'remove_staff_grant', schoolId: g.schoolId, role: g.role });
      for (const g of kept) effects.push({ kind: 'keep_grant', schoolId: g.schoolId, role: g.role, source: g.source });
      effects.push({ kind: 'end_sessions', ...deferred });
      if (input.option === 'B' || kept.length === 0) effects.push({ kind: 'disable_login', ...deferred });
      if (account.globalRole === 'TenantAdmin') effects.push({ kind: 'demote_tenant_admin', ...deferred });
    }
  } else if (input.to === 'suspended') {
    if (account) {
      effects.push({ kind: 'end_sessions', ...deferred });
      effects.push({ kind: 'disable_login', ...deferred });
    }
  } else if (input.to === 'active') {
    if (ENDED_EMPLOYMENT.has(input.from)) effects.push({ kind: 'clear_termination' });
    if (account && (input.from === 'suspended' || ENDED_EMPLOYMENT.has(input.from))) effects.push({ kind: 'enable_login', ...deferred });
  }

  return {
    ok: true,
    plan: {
      staffId: input.staffId,
      from: input.from,
      to: input.to,
      effectiveDate: input.effectiveDate,
      scheduled: input.effectiveDate > input.today,
      effects,
    },
  };
}
