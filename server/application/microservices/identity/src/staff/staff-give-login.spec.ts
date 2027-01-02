/**
 * CORE-7.B02 (LC-08) — `POST /staff/:staffId/account`: an existing staff
 * member gets a login. A user of the tenant with the same email is linked;
 * otherwise a TenantUser is created and invited. Refused when a login is
 * already linked, when the user backs other staff, or when the staff member
 * is not employed. TenantAdmin only.
 */
import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { createAccessHarness, PERSONAS, roleTable } from '../../../../test/access-harness';
import { StaffAccountService } from './staff-account.service';
import { StaffController } from './staff.controller';
import { LifecycleTable } from './staff-lifecycle-table.fixture';

const on = jest.fn();
jest.mock('@app/common-utils', () => ({ ...jest.requireActual('@app/common-utils'), academicFlagOn: (...args: unknown[]) => on(...args) }));

const T = 'tenant-1';
const SCHOOL = '33333333-3333-4333-8333-333333333333';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

function setup(staff: Record<string, unknown> = {}) {
  const table = new LifecycleTable();
  table.rows.set(`${T}|STAFF#s1`, {
    tenantId: T, entityKey: 'STAFF#s1', entityType: 'STAFF', staffId: 's1', firstName: 'Asha', lastSurname: 'Rai', email: 'Asha@example.test',
    employmentStatus: 'active', schoolAssignments: [{ schoolId: 'legacy-school', role: 'librarian' }], ...staff,
  });
  table.rows.set(`${T}|STAFF#s1#ASSIGN#a1`, { tenantId: T, entityKey: 'STAFF#s1#ASSIGN#a1', entityType: 'STAFF_ASSIGNMENT', schoolId: SCHOOL, role: 'teacher', assignmentStatus: 'active' });
  table.rows.set(`${T}|STAFF#s1#ASSIGN#a0`, { tenantId: T, entityKey: 'STAFF#s1#ASSIGN#a0', entityType: 'STAFF_ASSIGNMENT', schoolId: 'old-school', role: 'teacher', assignmentStatus: 'ended' });
  const usersService = {
    lookupByEmail: jest.fn(async (email: string) => {
      const u = [...table.rows.values()].find((r) => r.entityType === 'USER' && r.email === email);
      return u ? { userId: u.userId, accountStatus: u.status } : null;
    }),
    createUser: jest.fn(async (input: { email: string }) => {
      table.rows.set(`${T}|USER#new-user`, { tenantId: T, entityKey: 'USER#new-user', entityType: 'USER', userId: 'new-user', email: input.email, status: 'pending' });
      return { userId: 'new-user' };
    }),
  };
  const roleSync = { syncRoleAssignment: jest.fn().mockResolvedValue(undefined) };
  const rolesService = { assignRole: jest.fn().mockResolvedValue({}), getRole: jest.fn().mockRejectedValue(new NotFoundException()) };
  const svc = new StaffAccountService(table as never, {} as never, usersService as never, roleSync as never, rolesService as never);
  const user = (userId: string, over: Record<string, unknown> = {}) =>
    table.rows.set(`${T}|USER#${userId}`, { tenantId: T, entityKey: `USER#${userId}`, entityType: 'USER', userId, email: 'asha@example.test', status: 'active', ...over });
  return { svc, table, usersService, roleSync, rolesService, user };
}

describe('POST /staff/:staffId/account (CORE-7.B02)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('no user with the email: a TenantUser is created and invited, linked both ways, every active assignment synced', async () => {
    const s = setup();
    await expect(s.svc.giveLogin('s1', { temporaryPassword: 'Temp-pass-1' }, ctx)).resolves.toEqual({ staffId: 's1', userId: 'new-user', outcome: 'created', accessStatus: 'invited' });
    expect(s.usersService.createUser).toHaveBeenCalledWith(
      { email: 'asha@example.test', firstName: 'Asha', lastName: 'Rai', globalRole: 'TenantUser', temporaryPassword: 'Temp-pass-1' }, ctx, {}, { samePersonAsked: true });
    expect(s.table.rows.get(`${T}|STAFF#s1`)?.userId).toBe('new-user');
    expect(s.table.rows.get(`${T}|USER#new-user`)?.staffId).toBe('s1');
    expect(s.roleSync.syncRoleAssignment.mock.calls.map((c) => [c[1], c[2]])).toEqual([[SCHOOL, 'teacher'], ['legacy-school', 'librarian']]);
  });

  it('a user of the tenant with the email (a guardian) is linked, keeping its status', async () => {
    const s = setup();
    s.user('parent-1', { lastLoginAt: '2026-10-01T00:00:00.000Z' });
    await expect(s.svc.giveLogin('s1', {}, ctx)).resolves.toEqual({ staffId: 's1', userId: 'parent-1', outcome: 'linked', accessStatus: 'active' });
    expect(s.usersService.createUser).not.toHaveBeenCalled();
    expect(s.table.rows.get(`${T}|USER#parent-1`)?.staffId).toBe('s1');
  });

  it('#2842: linking mirrors a sole complete eligible user photo onto staff (and vice versa), without overwriting divergent/partial pointers', async () => {
    const fromUser = setup();
    fromUser.user('parent-1', { photoKey: `tenants/${T}/media/photos/v-user.png`, photoVersion: 'v-user', version: 2 });
    await fromUser.svc.giveLogin('s1', {}, ctx);
    expect(fromUser.table.rows.get(`${T}|STAFF#s1`)).toMatchObject({
      userId: 'parent-1',
      photoKey: `tenants/${T}/media/photos/v-user.png`,
      photoVersion: 'v-user',
    });
    expect(fromUser.table.rows.get(`${T}|USER#parent-1`)?.version).toBe(3);

    const fromStaff = setup({ photoKey: `tenants/${T}/media/photos/v-staff.png`, photoVersion: 'v-staff', version: 4 });
    fromStaff.user('parent-2', { version: 1 });
    await fromStaff.svc.giveLogin('s1', {}, ctx);
    expect(fromStaff.table.rows.get(`${T}|USER#parent-2`)).toMatchObject({
      staffId: 's1',
      photoKey: `tenants/${T}/media/photos/v-staff.png`,
      photoVersion: 'v-staff',
      version: 2,
    });
    expect(fromStaff.table.rows.get(`${T}|STAFF#s1`)?.version).toBe(5);

    const divergent = setup({ photoKey: `tenants/${T}/media/photos/v-staff.png`, photoVersion: 'v-staff' });
    divergent.user('parent-3', { photoKey: `tenants/${T}/media/photos/v-user.png`, photoVersion: 'v-user' });
    await divergent.svc.giveLogin('s1', {}, ctx);
    expect(divergent.table.rows.get(`${T}|STAFF#s1`)?.photoVersion).toBe('v-staff');
    expect(divergent.table.rows.get(`${T}|USER#parent-3`)?.photoVersion).toBe('v-user');
  });

  it('a linked user that is disabled reads disabled', async () => {
    const s = setup();
    s.user('u-off', { status: 'inactive' });
    await expect(s.svc.giveLogin('s1', {}, ctx)).resolves.toMatchObject({ outcome: 'linked', accessStatus: 'disabled' });
  });

  it.each([
    ['the staff member already has a login', { userId: 'someone' }, 'STAFF_ALREADY_HAS_LOGIN'],
    ['the staff member is terminated', { employmentStatus: 'terminated' }, 'STAFF_NOT_ACTIVE'],
    ['the staff member is archived', { employmentStatus: 'resigned', archivedAt: '2026-11-01T00:00:00.000Z' }, 'STAFF_NOT_ACTIVE'],
  ])('%s → 409, nothing written', async (_n, staff, code) => {
    const s = setup(staff);
    const before = new Map(s.table.rows);
    const err = await s.svc.giveLogin('s1', {}, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code });
    expect(s.table.rows).toEqual(before);
  });

  it('the user with the email backs another staff member → 409 USER_LINKED_TO_OTHER_STAFF, email masked', async () => {
    const s = setup();
    s.user('u2', { staffId: 's-other' });
    const err = await s.svc.giveLogin('s1', {}, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'USER_LINKED_TO_OTHER_STAFF' });
    expect(JSON.stringify(err.getResponse())).not.toContain('asha@example.test');
    expect(s.table.rows.get(`${T}|STAFF#s1`)?.userId).toBeUndefined();
  });

  it('an unknown staff member is 404', async () => {
    await expect(setup().svc.giveLogin('nope', {}, ctx)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('role table: TenantAdmin only', async () => {
    const expected = Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' ? 'allow' : 403]));
    const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
    expect(await roleTable(h, { controller: StaffController, handler: StaffController.prototype.createStaffAccount, params: { staffId: 's1' } }, async () => undefined)).toEqual(expected);
  });
});

describe('POST /staff/:staffId/account — placeholder email', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('a staff member whose email is a placeholder gets no login: 400 EMAIL_NOT_DELIVERABLE, nothing created or linked', async () => {
    const s = setup({ email: 'tch004.binod.sah@pending.edforge.invalid' });
    const err = await s.svc.giveLogin('s1', {}, ctx).catch((e) => e);
    expect(err.getStatus()).toBe(400);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_NOT_DELIVERABLE' });
    expect(s.usersService.createUser).not.toHaveBeenCalled();
    expect(s.table.rows.get(`${T}|STAFF#s1`)?.userId).toBeUndefined();
  });

  const auditRows = (s: ReturnType<typeof setup>) => [...s.table.rows.values()].filter((r) => r.entityType === 'PEOPLE_AUDIT');

  it('a join writes one audit row with what an unlink has to put back; a replay writes no second one', async () => {
    const s = setup({ photoKey: `tenants/${T}/media/photos/v-staff.png`, photoVersion: 'v-staff' });
    s.user('parent-1');
    await s.svc.giveLogin('s1', {}, ctx);
    expect(auditRows(s)).toEqual([expect.objectContaining({
      action: 'STAFF_LOGIN_LINKED',
      subject: { userId: 'parent-1', staffId: 's1' },
      before: { userId: null, staffId: null, roles: [], photoSide: 'user', photoKey: null, photoVersion: null, copiedPhotoKey: `tenants/${T}/media/photos/v-staff.png` },
    })]);
    await s.svc.link({} as never, 's1', 'parent-1', ctx);
    expect(auditRows(s)).toHaveLength(1);
  });
});

describe('POST /staff/:staffId/account with a role (acadLoginRole)', () => {
  beforeEach(() => {
    for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {});
    on.mockReset().mockResolvedValue(true);
  });
  afterEach(() => jest.restoreAllMocks());

  const oneSchool = { schoolAssignments: [] };

  it('gives the role at the only school, after the job roles', async () => {
    const s = setup(oneSchool);
    await expect(s.svc.giveLogin('s1', { role: 'Accountant' }, ctx)).resolves.toMatchObject({ outcome: 'created', roleGiven: true });
    expect(s.rolesService.assignRole).toHaveBeenCalledWith('new-user', { schoolId: SCHOOL, role: 'Accountant' }, ctx);
    expect(s.roleSync.syncRoleAssignment.mock.invocationCallOrder[0]).toBeLessThan(s.rolesService.assignRole.mock.invocationCallOrder[0]);
  });

  it('adds nothing when the job already gives the role', async () => {
    const s = setup(oneSchool);
    await expect(s.svc.giveLogin('s1', { role: 'Teacher' }, ctx)).resolves.toMatchObject({ roleGiven: true });
    expect(s.rolesService.assignRole).not.toHaveBeenCalled();
  });

  it.each([
    ['the switch is off', false, { role: 'Accountant' as const }, {}, 'LOGIN_ROLE_DISABLED'],
    ['two schools and none named', true, { role: 'Accountant' as const }, {}, 'LOGIN_ROLE_SCHOOL_REQUIRED'],
    ['a school the person does not work at', true, { role: 'Accountant' as const, schoolId: 'old-school' }, {}, 'LOGIN_ROLE_SCHOOL_NOT_ASSIGNED'],
  ])('%s: refused before any login is made', async (_n, flag, dto, staff, code) => {
    on.mockResolvedValue(flag);
    const s = setup(staff);
    await expect(s.svc.giveLogin('s1', dto, ctx)).rejects.toMatchObject({ response: { code } });
    expect(s.usersService.createUser).not.toHaveBeenCalled();
    expect(s.table.rows.get(`${T}|STAFF#s1`)?.userId).toBeUndefined();
  });

  it('says so when the login is made and the role could not be given', async () => {
    const s = setup(oneSchool);
    s.rolesService.assignRole.mockRejectedValue(new Error('boom'));
    await expect(s.svc.giveLogin('s1', { role: 'Accountant' }, ctx)).resolves.toMatchObject({ userId: 'new-user', roleGiven: false });
  });

  it('gives the role to the login an admin says is this person', async () => {
    const s = setup(oneSchool);
    const login = '44444444-4444-4444-8444-444444444444';
    jest.spyOn(s.svc, 'rebindLogin').mockResolvedValue({ accessStatus: 'active' } as never);
    on.mockImplementation(async (flag: string) => flag === 'acadLoginRole');
    await expect(s.svc.giveLogin('s1', { role: 'Accountant', samePerson: { differentFrom: [], sameAs: login } }, ctx))
      .resolves.toMatchObject({ userId: login, outcome: 'linked', roleGiven: true });
    expect(s.rolesService.assignRole).toHaveBeenCalledWith(login, { schoolId: SCHOOL, role: 'Accountant' }, ctx);
  });

  it('a role already held counts as given', async () => {
    const s = setup(oneSchool);
    s.rolesService.assignRole.mockRejectedValue(new ConflictException());
    s.rolesService.getRole.mockResolvedValue({ isActive: true, role: 'Accountant', roles: ['Accountant'] });
    await expect(s.svc.giveLogin('s1', { role: 'Accountant' }, ctx)).resolves.toMatchObject({ roleGiven: true });
  });
});
