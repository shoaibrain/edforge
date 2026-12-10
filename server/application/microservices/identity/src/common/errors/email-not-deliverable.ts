import { BadRequestException, ConflictException } from '@nestjs/common';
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

/**
 * An existing account whose username or email is a placeholder gets no
 * invitation: it could never be accepted. The request is fine, the account
 * is not, so this is a 409 that names the way out: change the login email.
 */
export function assertNoPlaceholderLogin(...emails: Array<string | undefined | null>): void {
  if (emails.some(isPlaceholderEmail)) {
    throw new ConflictException({ ...NOT_DELIVERABLE, use: 'PATCH /staff/:staffId/account' });
  }
}

const NOT_DELIVERABLE = {
  code: 'EMAIL_NOT_DELIVERABLE',
  message: 'This email address cannot receive mail. Enter the person\'s real email address first.',
};

function emailNotDeliverable(): BadRequestException {
  return new BadRequestException(NOT_DELIVERABLE);
}
