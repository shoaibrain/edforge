import { ConflictException } from '@nestjs/common';
import type { IdentityClientService } from '../common/services/identity-client.service';

type Lookup = Pick<IdentityClientService, 'lookupSchoolUser'>;

/**
 * Refuses a guardian email that is a student's login, before anything is
 * written. When identity cannot answer the write goes on: identity itself
 * refuses to give such an account guardian access.
 */
export async function refuseStudentLoginEmails(
  identity: Lookup | undefined,
  schoolId: string,
  emails: Array<string | undefined>,
  context: Parameters<Lookup['lookupSchoolUser']>[2],
): Promise<void> {
  const unique = new Set(emails.map((e) => e?.trim().toLowerCase()).filter((e): e is string => !!e));
  for (const email of unique) {
    let found: { studentLogin?: boolean } | null | undefined;
    try {
      found = await identity?.lookupSchoolUser(schoolId, email, context);
    } catch {
      continue;
    }
    if (found?.studentLogin) {
      throw new ConflictException({ code: 'EMAIL_IS_STUDENT_LOGIN', message: 'This email is a student\'s login. Use the guardian\'s own email.' });
    }
  }
}
