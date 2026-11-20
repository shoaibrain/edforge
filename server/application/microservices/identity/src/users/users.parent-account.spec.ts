/**
 * CORE-5.B12 (GP-11, GP-05) — `createParentAccount` says what happened: a new
 * account sends the invitation, an existing one is reused without one, and a
 * Parent role that could not be saved is an error, never a 200.
 */
import { ConflictException, InternalServerErrorException, Logger } from '@nestjs/common';
import { UsersService } from './users.service';

const ctx = { userId: 'admin-1', tenantId: 't1', email: 'a@x.test', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const DTO = { email: 'parent@example.test', firstName: 'Pat', lastName: 'Rai', schoolId: 'school-1', studentId: 'student-1', guardianId: 'g1' };
const USER = { tenantId: 't1', entityKey: 'USER#u1', userId: 'u1', email: DTO.email, firstName: 'Pat', lastName: 'Rai', globalRole: 'TenantUser', status: 'active' };

function build() {
  const events = { publishUserCreated: jest.fn().mockResolvedValue(undefined) };
  const roleSync = { assignSchoolRole: jest.fn().mockResolvedValue(undefined) };
  const users = new UsersService({} as never, events as never, {} as never, {} as never, roleSync as never, {} as never, {} as never);
  const createUser = jest.spyOn(users, 'createUser').mockResolvedValue({ ...USER } as never);
  const findUserByEmail = jest.spyOn(users as never, 'findUserByEmail' as never).mockResolvedValue({ ...USER } as never);
  return { users, roleSync, createUser, findUserByEmail };
}

describe('createParentAccount reports what happened (CORE-5.B12)', () => {
  it('a new account: reused false, invitation sent, Parent role written', async () => {
    const { users, roleSync } = build();
    await expect(users.createParentAccount(DTO as never, ctx)).resolves.toMatchObject({
      userId: 'u1', schoolRole: 'Parent', schoolId: 'school-1', studentId: 'student-1', reused: false, inviteSent: true,
    });
    expect(roleSync.assignSchoolRole).toHaveBeenCalledWith('u1', 'school-1', 'Parent', ctx, 'student-1');
  });

  it('an existing account: reused true, no invitation, Parent role still written', async () => {
    const { users, roleSync, createUser } = build();
    createUser.mockRejectedValueOnce(new ConflictException('User with this email already exists'));
    await expect(users.createParentAccount(DTO as never, ctx)).resolves.toMatchObject({ userId: 'u1', reused: true, inviteSent: false });
    expect(roleSync.assignSchoolRole).toHaveBeenCalledTimes(1);
  });

  it('an existing account that cannot be looked up is still 409', async () => {
    const { users, createUser, findUserByEmail } = build();
    createUser.mockRejectedValueOnce(new ConflictException('exists'));
    findUserByEmail.mockResolvedValueOnce(null as never);
    await expect(users.createParentAccount(DTO as never, ctx)).rejects.toBeInstanceOf(ConflictException);
  });

  it('a Parent role that could not be saved is 500 PARENT_ROLE_WRITE_FAILED, not a 200', async () => {
    const { users, roleSync } = build();
    roleSync.assignSchoolRole.mockRejectedValueOnce(new Error('ConditionalCheckFailed'));
    const err = await users.createParentAccount(DTO as never, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(InternalServerErrorException);
    expect(err.getResponse()).toMatchObject({ code: 'PARENT_ROLE_WRITE_FAILED' });
  });

  it('any other account error is passed through', async () => {
    const { users, createUser, roleSync } = build();
    createUser.mockRejectedValueOnce(new InternalServerErrorException('Failed to create user'));
    await expect(users.createParentAccount(DTO as never, ctx)).rejects.toThrow('Failed to create user');
    expect(roleSync.assignSchoolRole).not.toHaveBeenCalled();
  });

  it('CORE-5.B16: no log line carries the parent\'s email in clear', async () => {
    const spies = (['log', 'warn', 'error'] as const).map((l) => jest.spyOn(Logger.prototype, l).mockImplementation(() => {}));
    const { users, createUser, roleSync } = build();
    createUser.mockRejectedValueOnce(new ConflictException('exists'));
    roleSync.assignSchoolRole.mockRejectedValueOnce(new Error('boom'));
    await users.createParentAccount(DTO as never, ctx).catch(() => undefined);
    const out = spies.flatMap((s) => s.mock.calls).map((c) => JSON.stringify(c)).join('\n');
    expect(out).toContain('***@example.test');
    expect(out).not.toContain(DTO.email);
    spies.forEach((s) => s.mockRestore());
  });
});
