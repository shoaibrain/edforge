import type { StaffAccessStatus } from '@aibrains/shared-types';
import { accountStatusOf, type AccountRow } from '../users/account-status';

/**
 * CORE-7.B02/B04 (UX-02) — a staff member's access: no login, or the linked
 * account's status (CORE-8.B01) from the USER row and, where it was read,
 * Cognito's `Enabled`. An expired invitation still reads as invited here.
 */
export function accessStatusOf(user: AccountRow | null | undefined, cognitoEnabled?: boolean): StaffAccessStatus {
  if (!user) return 'none';
  const status = accountStatusOf(user, { enabled: cognitoEnabled });
  return status === 'expired' ? 'invited' : status;
}
