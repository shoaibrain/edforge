/**
 * CORE-5.B12 (GP-11, GP-05) — `createParentAccount` says what happened: a new
 * account sends the invitation, an existing one is reused without one, and a
 * Parent role that could not be saved is an error, never a 200.
 */
import { ConflictException, InternalServerErrorException, Logger } from '@nestjs/common';
import { contactBlockOf } from '@app/common-utils';
import { UsersService } from './users.service';

const ctx = { userId: 'admin-1', tenantId: 't1', email: 'a@x.test', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const DTO = { email: 'parent@example.test', firstName: 'Pat', lastName: 'Rai', schoolId: 'school-1', studentId: 'student-1', guardianId: 'g1' };
const USER = { tenantId: 't1', entityKey: 'USER#u1', userId: 'u1', email: DTO.email, firstName: 'Pat', lastName: 'Rai', globalRole: 'TenantUser', status: 'active' };

function build(marked: Array<Record<string, unknown>> = [], studentGuardians: Array<Record<string, unknown>> = []) {
  const events = { publishUserCreated: jest.fn().mockResolvedValue(undefined) };
  const roleSync = { assignSchoolRole: jest.fn().mockResolvedValue(undefined) };
  const dynamo = { getClient: jest.fn().mockResolvedValue({}), query: jest.fn().mockResolvedValue({ items: [{ schoolId: 'school-1' }, { schoolId: 'school-2' }] }) };
  const contactMarks = { contactBlock: jest.fn().mockResolvedValue({ block: contactBlockOf([...marked, ...studentGuardians]), studentGuardians }) };
  const users = new UsersService(dynamo as never, events as never, {} as never, {} as never, roleSync as never, {} as never, {} as never);
  Object.assign(users, { contactMarks });
  const createUser = jest.spyOn(users, 'createUser').mockResolvedValue({ ...USER } as never);
  const findUserByEmail = jest.spyOn(users as never, 'findUserByEmail' as never).mockResolvedValue({ ...USER } as never);
  return { users, roleSync, createUser, findUserByEmail, contactMarks };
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

describe('createParentAccount and a "no contact" mark', () => {
  const refusal = { response: { code: 'CONTACT_RESTRICTED' }, status: 422 };

  it.each([
    ['no email or number on it', { guardianId: 'g1', contactRestricted: true }],
    ['other details than the request', { guardianId: 'g1', email: 'other@example.test', contactRestricted: true }],
  ])('refuses the named guardian entry that is marked, with %s', async (_c, entry) => {
    const { users, createUser, roleSync } = build([], [entry]);
    await expect(users.createParentAccount({ ...DTO, guardianId: 'g1' } as never, ctx)).rejects.toMatchObject(refusal);
    expect(createUser).not.toHaveBeenCalled();
    expect(roleSync.assignSchoolRole).not.toHaveBeenCalled();
  });

  it('gives a login when the mark is on another guardian of the same child', async () => {
    const { users } = build([], [{ guardianId: 'g1' }, { guardianId: 'g2', email: 'other@example.test', contactRestricted: true }]);
    await expect(users.createParentAccount({ ...DTO, guardianId: 'g1' } as never, ctx)).resolves.toMatchObject({ userId: 'u1' });
  });

  it.each([
    ['the same email on another child\'s record', { email: ' Parent@Example.test', contactRestricted: true }],
    ['the marked number', { phone: '+977 9800000001', contactRestricted: true }],
  ])('refuses before any account or role: %s', async (_c, guardian) => {
    const { users, createUser, roleSync, contactMarks } = build([guardian]);
    await expect(users.createParentAccount({ ...DTO, phone: '9800000001' } as never, ctx)).rejects.toMatchObject(refusal);
    expect(contactMarks.contactBlock).toHaveBeenCalledWith('t1', ['school-1', 'school-2'], 'student-1');
    expect(createUser).not.toHaveBeenCalled();
    expect(roleSync.assignSchoolRole).not.toHaveBeenCalled();
  });

  it('gives no role to an existing login that carries the mark', async () => {
    const { users, createUser, roleSync } = build([{ userId: 'u1', email: 'old@example.test', contactRestricted: true }]);
    createUser.mockRejectedValueOnce(new ConflictException('exists'));
    await expect(users.createParentAccount(DTO as never, ctx)).rejects.toMatchObject(refusal);
    expect(roleSync.assignSchoolRole).not.toHaveBeenCalled();
  });

  it('gives no login when the records cannot be read', async () => {
    const { users, createUser, contactMarks } = build();
    contactMarks.contactBlock.mockRejectedValueOnce(new Error('AccessDenied'));
    await expect(users.createParentAccount(DTO as never, ctx)).rejects.toThrow('AccessDenied');
    expect(createUser).not.toHaveBeenCalled();
  });
});
