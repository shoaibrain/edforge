/**
 * Who may see what in finance, from the roles a user holds at one school.
 * Owner decision, docs/finance/decisions/finance-policy-v1.md "Finance-staff roles".
 *
 * - `staff`: TenantAdmin, or any FINANCE_STAFF_ROLES role at the school. Sees
 *   and changes the school's finance data.
 * - `family`: holds Parent or Student there (and no staff role). Sees only
 *   their own students' invoices, statements and receipts.
 * - `none`: everyone else. No finance data.
 *
 * Decided on every role at the school, never on the primary one alone: a
 * Teacher who is also a Parent is `family` (FIN-1.0).
 */
export const FINANCE_STAFF_ROLES: readonly string[] = ['Principal', 'VicePrincipal', 'Accountant'];
const FAMILY_ROLES: readonly string[] = ['Parent', 'Student'];

export type FinanceAccess = 'staff' | 'family' | 'none';

/**
 * The roles an identity assignment grants: `roles[]` only when it contains the
 * primary `role` (identity's rule), so a stale entry left by an old role
 * change never grants finance access.
 */
export function effectiveRoles(role: string, roles?: readonly string[]): string[] {
  return roles && roles.length > 0 && roles.includes(role) ? [...roles] : [role];
}

export function classifyFinanceAccess(roles: readonly string[]): FinanceAccess {
  if (roles.some((role) => FINANCE_STAFF_ROLES.includes(role))) return 'staff';
  if (roles.some((role) => FAMILY_ROLES.includes(role))) return 'family';
  return 'none';
}
