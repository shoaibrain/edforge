/**
 * CORE-7.B01 (LC-07, DATA-07) — staff created with a login: the staff
 * record keeps every field the caller sent, the user is created without a
 * staff record of its own, both links are written in one conditional write,
 * the active assignments' roles are synced, and a replay of the same request
 * finishes the job instead of failing. An email in use is 409 EMAIL_IN_USE,
 * masked.
 */
import { ConflictException, Logger } from '@nestjs/common';
import { StaffAccountService } from './staff-account.service';
import { LifecycleTable } from './staff-lifecycle-table.fixture';

const T = 'tenant-1';
const SCHOOL = '33333333-3333-4333-8333-333333333333';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

const dto = (over: Record<string, unknown> = {}) => ({
  staffUniqueId: 'EMP-0042', firstName: 'Asha', lastSurname: 'Rai', email: 'Asha.Rai@example.test', primarySchoolId: SCHOOL,
  role: 'teacher', employmentType: 'part_time', hireDate: '2026-04-01', title: 'Science teacher', phone: '9800000000',
  globalRole: 'TenantUser', createUserAccount: true, ...over,
}) as never;

function setup() {
  const table = new LifecycleTable();
  let n = 0;
  const staffRow = (staffId: string) => table.rows.get(`${T}|STAFF#${staffId}`);
  const staffService = {
    getStaffByEmail: jest.fn(async (email: string) => [...table.rows.values()].find((r) => r.entityType === 'STAFF' && r.email === email) ?? null),
    createStaff: jest.fn(async (input: Record<string, unknown>) => {
      const staffId = `staff-${++n}`;
      const row = { tenantId: T, entityKey: `STAFF#${staffId}`, entityType: 'STAFF', staffId, ...input, employmentStatus: 'active', schoolAssignments: [] };
      table.rows.set(`${T}|STAFF#${staffId}`, row);
      table.rows.set(`${T}|STAFF#${staffId}#ASSIGN#a1`, { tenantId: T, entityKey: `STAFF#${staffId}#ASSIGN#a1`, entityType: 'STAFF_ASSIGNMENT', schoolId: SCHOOL, role: input.role, assignmentStatus: 'active' });
      return { ...row };
    }),
  };
  const usersService = {
    lookupByEmail: jest.fn(async (email: string) => {
      const u = [...table.rows.values()].find((r) => r.entityType === 'USER' && r.email === email);
      return u ? { userId: u.userId, accountStatus: u.status } : null;
    }),
    createUser: jest.fn(async (input: { email: string }) => {
      const userId = `user-${++n}`;
      table.rows.set(`${T}|USER#${userId}`, { tenantId: T, entityKey: `USER#${userId}`, entityType: 'USER', userId, email: input.email, status: 'pending' });
      return { userId };
    }),
  };
  const roleSync = { syncRoleAssignment: jest.fn().mockResolvedValue(undefined) };
  const scope = { principalSchools: jest.fn().mockResolvedValue(new Set<string>()) };
  const svc = new StaffAccountService(table as never, staffService as never, usersService as never, roleSync as never, scope as never);
  return { svc, table, staffService, usersService, roleSync, staffRow };
}

describe('staff with a login (CORE-7.B01)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('keeps every staff field, creates the user without its own staff record, links both ways and syncs the role', async () => {
    const s = setup();
    const res = await s.svc.createWithLogin(dto(), ctx);
    expect(s.staffService.createStaff).toHaveBeenCalledWith(expect.objectContaining({
      staffUniqueId: 'EMP-0042', hireDate: '2026-04-01', employmentType: 'part_time', title: 'Science teacher', phone: '9800000000', email: 'asha.rai@example.test', userId: undefined,
    }), ctx);
    const [userInput] = s.usersService.createUser.mock.calls[0];
    expect(userInput).toEqual({ email: 'asha.rai@example.test', firstName: 'Asha', lastName: 'Rai', globalRole: 'TenantUser', temporaryPassword: undefined });
    expect(userInput).not.toHaveProperty('schoolId');
    expect(res).toMatchObject({ userId: 'user-2', userCreated: true, staff: { staffId: 'staff-1', userId: 'user-2', staffUniqueId: 'EMP-0042', hireDate: '2026-04-01' } });
    expect(s.staffRow('staff-1')).toMatchObject({ userId: 'user-2', hireDate: '2026-04-01', staffUniqueId: 'EMP-0042' });
    expect(s.table.rows.get(`${T}|USER#user-2`)).toMatchObject({ staffId: 'staff-1' });
    expect(s.roleSync.syncRoleAssignment).toHaveBeenCalledWith('user-2', SCHOOL, 'teacher', ctx, 'staff-1');
  });

  it('a replay of the same request returns the same staff and user and creates nothing new', async () => {
    const s = setup();
    const first = await s.svc.createWithLogin(dto(), ctx);
    const again = await s.svc.createWithLogin(dto(), ctx);
    expect(again).toMatchObject({ userId: first.userId, staff: { staffId: first.staff.staffId } });
    expect(s.staffService.createStaff).toHaveBeenCalledTimes(1);
    expect(s.usersService.createUser).toHaveBeenCalledTimes(1);
  });

  it('a replay after the user was created but before the link finishes the link', async () => {
    const s = setup();
    s.svc.link = jest.fn().mockRejectedValueOnce(new Error('throttled')).mockImplementation(StaffAccountService.prototype.link.bind(s.svc));
    await expect(s.svc.createWithLogin(dto(), ctx)).rejects.toThrow('throttled');
    expect(s.staffRow('staff-1')?.userId).toBeUndefined();
    await expect(s.svc.createWithLogin(dto(), ctx)).resolves.toMatchObject({ userId: 'user-2' });
    expect(s.usersService.createUser).toHaveBeenCalledTimes(1);
    expect(s.staffRow('staff-1')?.userId).toBe('user-2');
  });

  it.each([
    ['another staff member has the email', (s: ReturnType<typeof setup>) => s.table.rows.set(`${T}|STAFF#x`, { tenantId: T, entityKey: 'STAFF#x', entityType: 'STAFF', staffId: 'x', staffUniqueId: 'EMP-9', email: 'asha.rai@example.test' })],
    ['a user (a guardian) already has the email', (s: ReturnType<typeof setup>) => s.table.rows.set(`${T}|USER#p`, { tenantId: T, entityKey: 'USER#p', entityType: 'USER', userId: 'p', email: 'asha.rai@example.test' })],
  ])('%s → 409 EMAIL_IN_USE with the email masked; nothing is created', async (_n, seed) => {
    const s = setup();
    seed(s);
    const err = await s.svc.createWithLogin(dto(), ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_IN_USE' });
    expect(JSON.stringify(err.getResponse())).not.toContain('asha.rai@example.test');
    expect(s.staffService.createStaff).not.toHaveBeenCalled();
    expect(s.usersService.createUser).not.toHaveBeenCalled();
  });

  it('a user created meanwhile by someone else (identity 409) is EMAIL_IN_USE', async () => {
    const s = setup();
    s.usersService.createUser.mockRejectedValueOnce(new ConflictException('User with this email already exists'));
    const err = await s.svc.createWithLogin(dto(), ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_IN_USE' });
  });

  it('a link to someone else on either side is 409 STAFF_USER_LINK_CONFLICT', async () => {
    const s = setup();
    s.table.rows.set(`${T}|STAFF#s9`, { tenantId: T, entityKey: 'STAFF#s9', entityType: 'STAFF', staffId: 's9', userId: 'someone' });
    s.table.rows.set(`${T}|USER#u9`, { tenantId: T, entityKey: 'USER#u9', entityType: 'USER', userId: 'u9' });
    const err = await s.svc.link({} as never, 's9', 'u9', ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'STAFF_USER_LINK_CONFLICT' });
    expect(s.table.rows.get(`${T}|USER#u9`)?.staffId).toBeUndefined();
  });
});
