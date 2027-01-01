import { ConflictException } from '@nestjs/common';
import { refuseStudentLoginEmails } from './student-login-email';

const ctx = { tenantId: 't1', userId: 'admin', jwtToken: 'j' } as never;

describe('a guardian email that is a student’s login', () => {
  const identity = { lookupSchoolUser: jest.fn(async (_s: string, email: string) => (email === 'kid@example.test' ? { userId: 'u1', accountStatus: 'active', studentLogin: true } : { userId: 'u2', accountStatus: 'active' })) };

  it('is refused with a plain message', async () => {
    const err = await refuseStudentLoginEmails(identity, 's1', ['mum@example.test', ' Kid@Example.test'], ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_IS_STUDENT_LOGIN' });
  });

  it('any other account is accepted, and an identity outage does not stop a save', async () => {
    await expect(refuseStudentLoginEmails(identity, 's1', ['teacher@example.test', undefined], ctx)).resolves.toBeUndefined();
    await expect(refuseStudentLoginEmails({ lookupSchoolUser: jest.fn().mockRejectedValue(new Error('down')) }, 's1', ['kid@example.test'], ctx)).resolves.toBeUndefined();
  });
});
