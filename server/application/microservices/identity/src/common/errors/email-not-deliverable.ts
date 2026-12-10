import { BadRequestException } from '@nestjs/common';
import { isDeliverableEmail, isPlaceholderEmail } from '@app/common-utils';

/**
 * A login or an invitation needs an address that can receive mail: Cognito
 * makes the email the username, which can never change, and sends the
 * temporary password there. A malformed or placeholder address
 * (`…@pending.edforge.invalid`) is refused before anything is written or sent.
 */
export function assertDeliverableEmail(email: string | undefined | null): void {
  if (!isDeliverableEmail(email)) throw emailNotDeliverable();
}

/** An existing account whose username or email is a placeholder gets no invitation: it could never be accepted. */
export function assertNoPlaceholderEmail(...emails: Array<string | undefined | null>): void {
  if (emails.some(isPlaceholderEmail)) throw emailNotDeliverable();
}

function emailNotDeliverable(): BadRequestException {
  return new BadRequestException({
    code: 'EMAIL_NOT_DELIVERABLE',
    message: 'This email address cannot receive mail. Enter the person\'s real email address first.',
  });
}
