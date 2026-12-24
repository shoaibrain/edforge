/**
 * CORE-7.B02 (LC-08) — `POST /staff/:staffId/account`: an existing staff
 * member gets a login. A user of the tenant with the same email is linked;
 * otherwise a TenantUser is created and invited. Refused when a login is
 * already linked, when the user backs other staff, or when the staff member
 * is not employed. TenantAdmin, or a principal where the school's answer allows it.
 */
import { ConflictException, ExecutionContext, Logger, NotFoundException } from '@nestjs/common';
import { SignInGiverGuard } from '../common/guards/sign-in-giver.guard';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { createAccessHarness, PERSONAS, roleTable } from '../../../../test/access-harness';
import { StaffAccountService } from './staff-account.service';
import { StaffController } from './staff.controller';
import { LifecycleTable } from './staff-lifecycle-table.fixture';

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
  const scope = { principalSchools: jest.fn().mockResolvedValue(new Set<string>()) };
  const svc = new StaffAccountService(table as never, {} as never, usersService as never, roleSync as never, scope as never);
  const user = (userId: string, over: Record<string, unknown> = {}) =>
    table.rows.set(`${T}|USER#${userId}`, { tenantId: T, entityKey: `USER#${userId}`, entityType: 'USER', userId, email: 'asha@example.test', status: 'active', ...over });
  return { svc, table, usersService, roleSync, user, scope };
}

describe('POST /staff/:staffId/account (CORE-7.B02)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('no user with the email: a TenantUser is created and invited, linked both ways, every active assignment synced', async () => {
    const s = setup();
    await expect(s.svc.giveLogin('s1', { temporaryPassword: 'Temp-pass-1' }, ctx)).resolves.toEqual({ staffId: 's1', userId: 'new-user', outcome: 'created', accessStatus: 'invited' });
    expect(s.usersService.createUser).toHaveBeenCalledWith(
      { email: 'asha@example.test', firstName: 'Asha', lastName: 'Rai', globalRole: 'TenantUser', temporaryPassword: 'Temp-pass-1' }, ctx);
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

  it('role table: the guard lets TenantAdmin and principals through to the service', async () => {
    const expected = Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' || p === 'Principal' ? 'allow' : 403]));
    const ref: { table?: any } = {};
    const h = createAccessHarness({
      service: 'identity',
      includeClassGuards: true,
      guards: new Map<any, any>([[SignInGiverGuard, () => ({ canActivate: (c: ExecutionContext) => new SignInGiverGuard(new StaffReadScopeService(ref.table)).canActivate(c) })]]),
    });
    ref.table = h.table;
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
});

describe("POST /staff/:staffId/account — a principal, by the school's answer", () => {
  const principal = { tenantId: T, userId: 'p-1', email: '', globalRole: 'TenantUser', jwtToken: 'j' } as never;
  const saved = process.env.CORE_FLAGS_JSON;
  const allow = (s: ReturnType<typeof setup>, school: string, staffSignIns = 'principal') =>
    s.table.rows.set(`${T}|SCHOOL#${school}#ACCESS_CHOICES`, { tenantId: T, entityKey: `SCHOOL#${school}#ACCESS_CHOICES`, answers: { staffSignIns } });
  const ready = (staff: Record<string, unknown> = {}) => {
    const s = setup({ schoolAssignments: [], ...staff });
    s.scope.principalSchools.mockResolvedValue(new Set([SCHOOL]));
    allow(s, SCHOOL);
    return s;
  };
  const refused = async (s: ReturnType<typeof setup>, dto: Record<string, unknown> = {}, code = 'SIGN_IN_NOT_ALLOWED') => {
    const err = await s.svc.giveLogin('s1', dto, principal).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code });
    expect(s.usersService.createUser).not.toHaveBeenCalled();
    expect(s.roleSync.syncRoleAssignment).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { [`acadSchoolAccessChoices@tenant:${T}`]: 'on' } });
    for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => { if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved; });

  it('creates a sign-in for a teacher at their school', async () => {
    await expect(ready().svc.giveLogin('s1', {}, principal)).resolves.toMatchObject({ outcome: 'created' });
  });

  it('refuses without an answer, with admins only, and while the switch is off', async () => {
    const unanswered = ready();
    unanswered.table.rows.delete(`${T}|SCHOOL#${SCHOOL}#ACCESS_CHOICES`);
    await refused(unanswered);
    const adminsOnly = ready();
    allow(adminsOnly, SCHOOL, 'adminsOnly');
    await refused(adminsOnly);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { [`acadSchoolAccessChoices@tenant:${T}`]: 'off' } });
    await refused(ready());
  });

  it('refuses a chosen password, another school, and a role not below the principal', async () => {
    await refused(ready(), { temporaryPassword: 'Temp-pass-1' });
    await refused(ready({ schoolAssignments: [{ schoolId: 'elsewhere', role: 'teacher' }] }));
    const head = ready();
    head.table.rows.set(`${T}|STAFF#s1#ASSIGN#a1`, { ...head.table.rows.get(`${T}|STAFF#s1#ASSIGN#a1`)!, role: 'principal' });
    await refused(head);
    const nowhere = ready();
    nowhere.table.rows.delete(`${T}|STAFF#s1#ASSIGN#a1`);
    await refused(nowhere);
  });

  it('answers the same refusal before saying anything about the record', async () => {
    for (const staff of [{ userId: 'someone' }, { employmentStatus: 'terminated' }]) {
      await refused(ready({ ...staff, schoolAssignments: [{ schoolId: 'elsewhere', role: 'teacher' }] }));
    }
    const s = ready();
    await expect(s.svc.giveLogin('nope', {}, principal)).rejects.toMatchObject({ response: { code: 'SIGN_IN_NOT_ALLOWED' } });
  });

  it('never links an existing sign-in', async () => {
    const s = ready();
    s.user('owner');
    await refused(s, {}, 'SIGN_IN_LINK_ADMIN_ONLY');
  });
});
