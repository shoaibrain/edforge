import { ConflictException } from '@nestjs/common';

/**
 * CORE-8.B11 (POL-01 recommended default A) — one account per person per
 * tenant, and one tenant per person in the shared BASIC pool. A duplicate
 * email is the same 409 whether the account is in this tenant or another,
 * so the answer never reveals that an address is used elsewhere.
 */
export function emailInUse(): ConflictException {
  return new ConflictException({ code: 'EMAIL_IN_USE', message: 'This email address is already in use' });
}
