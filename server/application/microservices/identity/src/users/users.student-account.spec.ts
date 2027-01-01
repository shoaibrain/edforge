/** A student login takes only an email of its own: another person's account is left as it is. */
import { ConflictException, InternalServerErrorException, Logger } from '@nestjs/common';
import { UsersService } from './users.service';

const ctx = { userId: 'admin-1', tenantId: 't1', email: 'a@x.test', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const DTO = { email: 'shared@example.test', firstName: 'Asha', lastName: 'Rai', schoolId: 'school-1', studentId: 'student-1' };
const USER = { tenantId: 't1', entityKey: 'USER#u1', userId: 'u1', email: DTO.email, firstName: 'Pat', lastName: 'Rai', globalRole: 'TenantUser', status: 'active' };

const grant = (role: string, source: string, sourceId?: string) => ({ role, source, ...(sourceId && { sourceId }), grantedBy: 'admin-1', grantedAt: '2026-01-01T00:00:00.000Z' });
const row = (...grants: ReturnType<typeof grant>[]) => ({ userId: 'u1', schoolId: 'school-1', isActive: true, role: grants[0].role, roles: grants.map((g) => g.role), grants });

function build(existing: Record<string, unknown> | undefined, rows: unknown[] = []) {
  const events = { publishUserCreated: jest.fn().mockResolvedValue(undefined) };
  const roleSync = { assignSchoolRole: jest.fn().mockResolvedValue(undefined) };
  const dynamo = { getClient: jest.fn().mockResolvedValue({}), query: jest.fn().mockResolvedValue({ items: rows }) };
  const users = new UsersService(dynamo as never, events as never, {} as never, {} as never, roleSync as never, {} as never, {} as never);
  const createUser = jest.spyOn(users, 'createUser');
  if (existing) createUser.mockRejectedValue(new ConflictException('exists'));
  else createUser.mockResolvedValue({ ...USER } as never);
  jest.spyOn(users as never, 'findUserByEmail' as never).mockResolvedValue((existing ? { ...USER, ...existing } : null) as never);
  return { users, roleSync, createUser };
}

describe('createStudentAccount and an email that already has an account', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('a new email makes the account, marked as this student’s, and gives the Student role', async () => {
    const { users, roleSync, createUser } = build(undefined);
    await expect(users.createStudentAccount(DTO as never, ctx)).resolves.toMatchObject({ userId: 'u1', schoolRole: 'Student' });
    expect(createUser).toHaveBeenCalledWith(expect.anything(), ctx, { studentLoginFor: 'student-1' });
    expect(roleSync.assignSchoolRole).toHaveBeenCalledWith('u1', 'school-1', 'Student', ctx, 'student-1');
  });

  it.each([
    ['a parent', {}, [row(grant('Parent', 'guardian', 'student-1'))]],
    ['a teacher', { staffId: 'staff-1' }, [row(grant('Teacher', 'staff', 'staff-1'))]],
    ['a staff record with no role', { staffId: 'staff-1' }, []],
    ['a staff member holding this student’s grant', { staffId: 'staff-1' }, [row(grant('Student', 'student', 'student-1'))]],
    ['an organization admin', { globalRole: 'TenantAdmin' }, []],
    ['a parent whose access has ended', {}, []],
    ['another student', { studentLoginFor: 'student-2' }, [row(grant('Student', 'student', 'student-2'))]],
    ['this student who is also a parent', { studentLoginFor: 'student-1' }, [row(grant('Student', 'student', 'student-1'), grant('Parent', 'guardian', 'student-9'))]],
    ['an older account naming no student', {}, [row(grant('Student', 'legacy'))]],
  ])('the account of %s is refused and gets nothing', async (_who, existing, rows) => {
    const { users, roleSync } = build(existing, rows);
    const err = await users.createStudentAccount(DTO as never, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_IN_USE' });
    expect(roleSync.assignSchoolRole).not.toHaveBeenCalled();
  });

  it.each([
    ['holds their Student grant', {}, [row(grant('Student', 'student', 'student-1'))]],
    ['was made for them and never got its role', { studentLoginFor: 'student-1' }, []],
  ])('this student’s own account that %s is used again', async (_what, existing, rows) => {
    const { users, roleSync } = build(existing, rows);
    await expect(users.createStudentAccount(DTO as never, ctx)).resolves.toMatchObject({ userId: 'u1' });
    expect(roleSync.assignSchoolRole).toHaveBeenCalledTimes(1);
  });

  it('a Student role that could not be saved is an error, not a success', async () => {
    const { users, roleSync } = build(undefined);
    roleSync.assignSchoolRole.mockRejectedValueOnce(new Error('ConditionalCheckFailed'));
    const err = await users.createStudentAccount(DTO as never, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(InternalServerErrorException);
    expect(err.getResponse()).toMatchObject({ code: 'STUDENT_ROLE_WRITE_FAILED' });
  });
});
