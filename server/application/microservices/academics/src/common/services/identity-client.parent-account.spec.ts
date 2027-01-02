import { IdentityClientService } from './identity-client.service';

describe('IdentityClientService.createParentAccount', () => {
  const ctx = { tenantId: 't', userId: 'op', jwtToken: 'j' };
  const dto = { email: 'g@example.test', firstName: 'Bimal', lastName: 'Thapa', schoolId: 's', studentId: 'st' };
  const refusedWith = (code: string) =>
    new IdentityClientService({ post: jest.fn().mockRejectedValue({ message: code, response: { status: 409, data: { code } } }) } as never);

  it('reads a taken email as an account that exists', async () => {
    await expect(refusedWith('EMAIL_IN_USE').createParentAccount(dto, ctx as never)).resolves.toBeNull();
  });

  it('passes a "same person?" refusal on, so that its code reaches the guardian', async () => {
    await expect(refusedWith('SAME_PERSON_UNANSWERED').createParentAccount(dto, ctx as never))
      .rejects.toMatchObject({ response: { data: { code: 'SAME_PERSON_UNANSWERED' } } });
  });

  it('does the same for a student login', async () => {
    await expect(refusedWith('SAME_PERSON_UNANSWERED').createStudentAccount(dto as never, ctx as never))
      .rejects.toMatchObject({ response: { data: { code: 'SAME_PERSON_UNANSWERED' } } });
    await expect(refusedWith('EMAIL_IN_USE').createStudentAccount(dto as never, ctx as never)).resolves.toBeNull();
  });
});
