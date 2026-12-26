/**
 * CORE-8.B11 (POL-01) — a duplicate email is one 409 EMAIL_IN_USE with one
 * message on every create path, whether the account is in this tenant or
 * another; nothing in the body names a tenant or the address.
 */
import { ConflictException, Logger } from '@nestjs/common';
import { UsersService } from '../../users/users.service';
import { StaffService } from '../../staff/staff.service';
import { emailInUse } from './email-in-use';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
const BODY = { code: 'EMAIL_IN_USE', message: 'This email address is already in use' };

function users(opts: { sameTenant?: boolean; otherTenant?: boolean }) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    query: jest.fn().mockResolvedValue({ items: [] }),
    queryGSI: jest.fn().mockResolvedValue({ items: opts.sameTenant ? [{ userId: 'u1' }] : [] }),
    getItem: jest.fn().mockResolvedValue({ tier: 'basic' }),
    putItem: jest.fn(),
  };
  const svc = new UsersService(ddb as never, noop as never, noop as never, noop as never, noop as never, noop as never, noop as never);
  const send = jest.fn(async (cmd: { type: string; params: Record<string, unknown> }) => {
    if (cmd.type === 'AdminCreateUserCommand' && opts.otherTenant) throw Object.assign(new Error('exists'), { name: 'UsernameExistsException' });
    if (cmd.type === 'AdminGetUserCommand') return { UserAttributes: [{ Name: 'sub', Value: 'x' }, { Name: 'custom:tenantId', Value: 'tenant-elsewhere' }] };
    return { User: { Attributes: [{ Name: 'sub', Value: 'n' }] } };
  });
  Object.assign(svc, { cognitoClient: { send }, peopleAudit: { record: jest.fn() }, contactMarks: { contactBlock: async () => ({ block: { person: () => false, login: () => false }, studentGuardians: [] }) } });
  return svc;
}
const body = async (p: Promise<unknown>) => {
  const err: unknown = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ConflictException);
  return (err as ConflictException).getResponse();
};

describe('one generic EMAIL_IN_USE (CORE-8.B11)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('the helper', () => {
    expect(emailInUse().getResponse()).toEqual(BODY);
  });

  it('POST /users: same tenant and another tenant give the identical body', async () => {
    const dto = { email: 'dup@example.test', firstName: 'Du', lastName: 'Pe' } as never;
    expect(await body(users({ sameTenant: true }).createUser(dto, ctx))).toEqual(BODY);
    expect(await body(users({ otherTenant: true }).createUser(dto, ctx))).toEqual(BODY);
  });

  it('parent and student accounts for an address used in another tenant give the identical body', async () => {
    const dto = { email: 'dup@example.test', firstName: 'Du', lastName: 'Pe', schoolId: 's1', studentId: 'st1' } as never;
    const parent = users({ otherTenant: true });
    Object.assign(parent, { findUserByEmail: jest.fn().mockResolvedValue(null) });
    expect(await body(parent.createParentAccount(dto, ctx))).toEqual(BODY);
    const student = users({ otherTenant: true });
    Object.assign(student, { findUserByEmail: jest.fn().mockResolvedValue(null) });
    expect(await body(student.createStudentAccount(dto, ctx))).toEqual(BODY);
  });

  it('POST /staff with an email another staff member has gives the identical body', async () => {
    const ddb = { getClient: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items: [{ staffId: 'x', tenantId: T, email: 'dup@example.test' }] }) };
    const svc = new StaffService(ddb as never, noop as never, noop as never, noop as never, noop as never, noop as never);
    const dto = { staffUniqueId: 'E1', firstName: 'Du', lastSurname: 'Pe', email: 'dup@example.test', primarySchoolId: '33333333-3333-4333-8333-333333333333', role: 'teacher', hireDate: '2026-01-01' } as never;
    expect(await body(svc.createStaff(dto, ctx))).toEqual(BODY);
  });
});
