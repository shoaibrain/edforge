/** No staff path links a student's login or takes its email. */
import { Logger } from '@nestjs/common';
import { StaffAccountService } from '../../staff/staff-account.service';
import { StaffService } from '../../staff/staff.service';
import { LifecycleTable } from '../../staff/staff-lifecycle-table.fixture';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const studentRole = { isActive: true, role: 'Student', roles: ['Student'], grants: [{ role: 'Student', source: 'student', sourceId: 'st1', grantedBy: 'a', grantedAt: '2026-01-01T00:00:00.000Z' }] };
const account = { tenantId: T, userId: 'u1', email: 'kid@example.test', globalRole: 'TenantUser', status: 'active' };
const dto = (over: Record<string, unknown> = {}) => ({
  staffUniqueId: 'EMP-7', firstName: 'Ram', lastSurname: 'KC', email: 'kid@example.test', primarySchoolId: '33333333-3333-4333-8333-333333333333',
  role: 'teacher', employmentType: 'full_time', hireDate: '2026-04-01', ...over,
}) as never;

function staffService(byEmail: unknown[]) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-identity-basic',
    queryGSI: jest.fn(async (_c: unknown, index: string) => ({ items: index === 'GSI1' ? byEmail : [] })),
    query: jest.fn().mockResolvedValue({ items: [studentRole] }),
    firstMatch: jest.fn().mockResolvedValue(undefined),
    getItem: jest.fn().mockResolvedValue(account),
    putItem: jest.fn(),
    transactWrite: jest.fn(),
  };
  const svc = new StaffService(ddb as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  return { svc, ddb };
}

describe('a student’s login and staff records', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['its email', [account], {}],
    ['its userId', [], { userId: 'u1', email: 'ram@example.test' }],
  ])('a staff record is not created with %s', async (_what, byEmail, over) => {
    const { svc, ddb } = staffService(byEmail);
    const err = await svc.createStaff(dto(over), ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_IS_STUDENT_LOGIN' });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it('give a login does not link it to a staff member', async () => {
    const table = new LifecycleTable();
    table.rows.set(`${T}|STAFF#s1`, { tenantId: T, entityKey: 'STAFF#s1', entityType: 'STAFF', staffId: 's1', firstName: 'Ram', lastSurname: 'KC', email: 'kid@example.test', employmentStatus: 'active' });
    table.rows.set(`${T}|USER#u1`, { ...account, entityKey: 'USER#u1', entityType: 'USER' });
    table.rows.set(`${T}|USER#u1#ROLE#s`, { tenantId: T, entityKey: 'USER#u1#ROLE#s', ...studentRole });
    table.query = jest.fn().mockResolvedValue({ items: [studentRole] }) as never;
    const users = { lookupByEmail: jest.fn().mockResolvedValue({ userId: 'u1', accountStatus: 'active' }), createUser: jest.fn() };
    const roleSync = { syncRoleAssignment: jest.fn() };
    const svc = new (StaffAccountService as any)(table, {}, users, roleSync, {});
    const err = await svc.giveLogin('s1', {}, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_IS_STUDENT_LOGIN' });
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_IS_STUDENT_LOGIN' });
    expect(table.rows.get(`${T}|STAFF#s1`)?.userId).toBeUndefined();
    expect(roleSync.syncRoleAssignment).not.toHaveBeenCalled();
  });

  it('create with a login does not link it to a staff record that already holds its email', async () => {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 'edforge-identity-basic',
      queryGSI: jest.fn().mockResolvedValue({ items: [account] }),
      getItem: jest.fn().mockResolvedValue(account),
      query: jest.fn().mockResolvedValue({ items: [studentRole] }),
    };
    const staff = { getStaffByEmail: jest.fn().mockResolvedValue({ staffId: 's1', staffUniqueId: 'EMP-7' }), createStaff: jest.fn() };
    const svc = new (StaffAccountService as any)(ddb, staff, { lookupByEmail: jest.fn().mockResolvedValue({ userId: 'u1' }) }, {}, {});
    svc.link = jest.fn();
    const err = await svc.createWithLogin(dto(), ctx).catch((e: unknown) => e);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_IS_STUDENT_LOGIN' });
    expect(svc.link).not.toHaveBeenCalled();
  });
});
