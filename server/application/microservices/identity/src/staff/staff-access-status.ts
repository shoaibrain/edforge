import type { StaffAccessStatus } from '@aibrains/shared-types';

const DISABLED = new Set(['inactive', 'suspended', 'locked']);

/**
 * CORE-7.B02/B04 (UX-02) — a staff member's access from the linked USER row
 * and, where it was read, Cognito's `Enabled`: no login, disabled, signed in
 * (or enabled after a reinstatement), or invited and never signed in.
 */
export function accessStatusOf(user: { status?: string; lastLoginAt?: string } | null | undefined, cognitoEnabled?: boolean): StaffAccessStatus {
  if (!user) return 'none';
  if (cognitoEnabled === false || DISABLED.has(user.status ?? '')) return 'disabled';
  return user.lastLoginAt || user.status === 'active' ? 'active' : 'invited';
}
