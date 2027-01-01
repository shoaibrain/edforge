/** A student's login is given no parent or staff access; a teacher who is also a parent carries on. */
import { ConflictException, Logger } from '@nestjs/common';
import { contactBlockOf } from '@app/common-utils';
import { UsersService } from '../../users/users.service';
import { isStudentOnlyLogin } from './student-login';

const ctx = { userId: 'admin-1', tenantId: 't1', email: 'a@x.test', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const DTO = { email: 'p@example.test', firstName: 'Pat', lastName: 'Rai', schoolId: 'school-1', studentId: 'student-1', guardianId: 'g1' };
const USER = { tenantId: 't1', userId: 'u1', email: DTO.email, firstName: 'Pat', lastName: 'Rai', globalRole: 'TenantUser', status: 'active' };
const row = (...roles: string[]) => ({
  isActive: true, role: roles[0], roles,
  grants: roles.map((role) => ({ role, source: role === 'Student' ? 'student' : role === 'Parent' ? 'guardian' : 'staff', grantedBy: 'a', grantedAt: '2026-01-01T00:00:00.000Z' })),
});

function parent(user: Record<string, unknown>, rows: unknown[]) {
  const events = { publishUserCreated: jest.fn().mockResolvedValue(undefined) };
  const roleSync = { assignSchoolRole: jest.fn().mockResolvedValue(undefined) };
  const dynamo = { getClient: jest.fn().mockResolvedValue({}), query: jest.fn(async (_c: unknown, _t: string, key: string) => ({ items: key.startsWith('USER#') ? rows : [{ schoolId: 'school-1' }] })) };
  const users = new UsersService(dynamo as never, events as never, {} as never, {} as never, roleSync as never, {} as never, {} as never);
  Object.assign(users, { contactMarks: { contactBlock: async () => ({ block: contactBlockOf([]), studentGuardians: [] }) } });
  jest.spyOn(users, 'createUser').mockRejectedValue(new ConflictException('exists'));
  jest.spyOn(users as never, 'findUserByEmail' as never).mockResolvedValue({ ...USER, ...user } as never);
  return { users, roleSync, dynamo };
}

describe('a student’s login', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('is given no parent access', async () => {
    const { users, roleSync } = parent({}, [row('Student')]);
    const err = await users.createParentAccount(DTO as never, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_IS_STUDENT_LOGIN' });
    expect(roleSync.assignSchoolRole).not.toHaveBeenCalled();
  });

  it('the lookup says so', async () => {
    const { users } = parent({}, [row('Student')]);
    await expect(users.lookupByEmail(DTO.email, ctx)).resolves.toMatchObject({ studentLogin: true });
  });

  it.each([
    ['a teacher', { staffId: 'staff-1' }, [row('Teacher')]],
    ['a teacher who is already a parent', { staffId: 'staff-1' }, [row('Teacher', 'Parent')]],
    ['another child’s parent', {}, [row('Parent')]],
    ['an account already holding both', {}, [row('Student', 'Parent')]],
    ['a staff account that holds a student grant', { staffId: 'staff-1' }, [row('Student')]],
  ])('%s is still given parent access', async (_who, user, rows) => {
    const { users, roleSync } = parent(user, rows);
    await expect(users.createParentAccount(DTO as never, ctx)).resolves.toMatchObject({ schoolRole: 'Parent', reused: true });
    expect(roleSync.assignSchoolRole).toHaveBeenCalledTimes(1);
  });

  it('an account made for a student that never got its role still counts', async () => {
    const { dynamo } = parent({}, []);
    await expect(isStudentOnlyLogin(dynamo as never, {} as never, 't1', { ...USER, studentLoginFor: 'student-1' } as never)).resolves.toBe(true);
    await expect(isStudentOnlyLogin(dynamo as never, {} as never, 't1', USER as never)).resolves.toBe(false);
  });
});
