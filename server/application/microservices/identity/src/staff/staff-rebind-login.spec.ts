/**
 * `PATCH /staff/:staffId/account` (`action: 'rebind_user'`) — rebind an existing
 * staff record to an existing user account (e.g. a TenantAdmin who also teaches)
 * while atomically unlinking any unused/disabled previous login and syncing
 * eligible profile photos + active school assignments.
 */
import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { RoleSyncService } from '../roles/role-sync.service';
import { StaffAccountService } from './staff-account.service';
import { LifecycleTable } from './staff-lifecycle-table.fixture';

const T = 'tenant-1';
const SCHOOL = '33333333-3333-4333-8333-333333333333';
const ctx = { tenantId: T, userId: 'caller-admin', email: 'caller@example.test', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

function setup(staff: Record<string, unknown> = {}) {
  const table = new LifecycleTable();
  table.rows.set(`${T}|STAFF#s1`, {
    tenantId: T,
    entityKey: 'STAFF#s1',
    entityType: 'STAFF',
    staffId: 's1',
    firstName: 'Shahid',
    lastSurname: 'Alam',
    email: 'old@example.test',
    employmentStatus: 'active',
    schoolAssignments: [{ schoolId: 'legacy-school', role: 'principal' }],
    version: 1,
    ...staff,
  });
  table.rows.set(`${T}|STAFF#s1#ASSIGN#a1`, {
    tenantId: T,
    entityKey: 'STAFF#s1#ASSIGN#a1',
    entityType: 'STAFF_ASSIGNMENT',
    schoolId: SCHOOL,
    role: 'teacher',
    assignmentStatus: 'active',
  });
  const roleSync = { syncRoleAssignmentOrThrow: jest.fn().mockResolvedValue(undefined) };
  const staffService = { getStaffByEmail: jest.fn().mockResolvedValue(null) };
  const usersService = { endUnlinkedStaffLoginAccess: jest.fn().mockResolvedValue(undefined) };
  const svc = new StaffAccountService(table as never, staffService as never, usersService as never, roleSync as never, {} as never);
  const user = (userId: string, over: Record<string, unknown> = {}) =>
    table.rows.set(`${T}|USER#${userId}`, {
      tenantId: T,
      entityKey: `USER#${userId}`,
      entityType: 'USER',
      userId,
      email: `${userId}@example.test`,
      status: 'active',
      globalRole: 'TenantUser',
      version: 1,
      ...over,
    });
  return { svc, table, roleSync, staffService, usersService, user };
}

describe('PATCH /staff/:staffId/account (action: rebind_user)', () => {
  beforeEach(() => {
    for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('rebinds staff from an expired/unused user to an existing TenantAdmin user, mirrors photo, and syncs school roles', async () => {
    const s = setup({ userId: 'u-old' });
    s.user('u-old', { status: 'pending', staffId: 's1', email: 'old@example.test' });
    s.user('u-admin', {
      email: 'shahid@example.test',
      globalRole: 'TenantAdmin',
      status: 'active',
      photoKey: `tenants/${T}/media/photos/v-admin.png`,
      photoVersion: 'v-admin',
      version: 3,
    });

    const out = await s.svc.rebindLogin('s1', { action: 'rebind_user', targetUserId: 'u-admin' }, ctx);
    expect(out).toEqual({
      staffId: 's1',
      userId: 'u-admin',
      previousUserId: 'u-old',
      email: 'shahid@example.test',
      accessStatus: 'active',
      outcome: 'rebound',
    });

    expect(s.table.rows.get(`${T}|USER#u-old`)?.staffId).toBeUndefined();
    expect(s.table.rows.get(`${T}|STAFF#s1`)).toMatchObject({
      userId: 'u-admin',
      email: 'shahid@example.test',
      photoKey: `tenants/${T}/media/photos/v-admin.png`,
      photoVersion: 'v-admin',
      gsi2pk: 'EMAIL#shahid@example.test',
      version: 2,
    });
    const rows = [...s.table.rows.values()];
    expect(rows.find((r) => r.entityType === 'PEOPLE_AUDIT')).toMatchObject({ action: 'STAFF_LOGIN_SWITCHED', before: { userId: 'u-old' }, after: { userId: 'u-admin' } });
    expect(rows.find((r) => r.kind === 'STAFF_LOGIN_UNLINKED')).toMatchObject({ payload: { userId: 'u-old' } });
    expect(s.table.rows.get(`${T}|USER#u-admin`)).toMatchObject({
      staffId: 's1',
      globalRole: 'TenantAdmin',
      version: 4,
    });
    expect(s.roleSync.syncRoleAssignmentOrThrow.mock.calls.map((c) => [c[0], c[1], c[2]])).toEqual([
      ['u-admin', SCHOOL, 'teacher'],
      ['u-admin', 'legacy-school', 'principal'],
    ]);
  });

  it('refuses rebinding when old login is already active unless confirmUnlinkActive is true', async () => {
    const s = setup({ userId: 'u-old' });
    s.user('u-old', { status: 'active', lastLoginAt: '2026-12-01T00:00:00.000Z', staffId: 's1' });
    s.user('u-target', { email: 'new@example.test', status: 'active' });

    await expect(
      s.svc.rebindLogin('s1', { action: 'rebind_user', targetUserId: 'u-target' }, ctx),
    ).rejects.toMatchObject({ response: { code: 'OLD_LOGIN_ACTIVE' } });

    await expect(
      s.svc.rebindLogin('s1', { action: 'rebind_user', targetUserId: 'u-target', confirmUnlinkActive: true }, ctx),
    ).resolves.toMatchObject({ outcome: 'rebound', userId: 'u-target', previousUserId: 'u-old' });
  });

  it('refuses unlinking caller own login (CANNOT_UNLINK_SELF)', async () => {
    const s = setup({ userId: 'caller-admin' });
    s.user('caller-admin', { status: 'active', staffId: 's1' });
    s.user('u-target', { email: 'new@example.test', status: 'active' });

    await expect(
      s.svc.rebindLogin('s1', { action: 'rebind_user', targetUserId: 'u-target', confirmUnlinkActive: true }, ctx),
    ).rejects.toMatchObject({ response: { code: 'CANNOT_UNLINK_SELF' } });
  });

  it('refuses when target user is already linked to another staff member or disabled', async () => {
    const s = setup();
    s.user('u-taken', { staffId: 's-other', status: 'active' });
    s.user('u-disabled', { status: 'inactive' });

    await expect(s.svc.rebindLogin('s1', { action: 'rebind_user', targetUserId: 'u-taken' }, ctx)).rejects.toMatchObject({
      response: { code: 'STAFF_USER_LINK_CONFLICT' },
    });
    await expect(s.svc.rebindLogin('s1', { action: 'rebind_user', targetUserId: 'u-disabled' }, ctx)).rejects.toMatchObject({
      response: { code: 'USER_DISABLED' },
    });
    await expect(s.svc.rebindLogin('s1', { action: 'rebind_user', targetUserId: 'missing' }, ctx)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('returns already_linked idempotently when already linked both ways', async () => {
    const s = setup({ userId: 'u-admin' });
    s.user('u-admin', { staffId: 's1', email: 'shahid@example.test', status: 'active' });
    await expect(s.svc.rebindLogin('s1', { action: 'rebind_user', targetUserId: 'u-admin' }, ctx)).resolves.toEqual({
      staffId: 's1',
      userId: 'u-admin',
      email: 'shahid@example.test',
      accessStatus: 'active',
      outcome: 'already_linked',
    });
  });

  it('says a switch is not done when the school role was not written, and the same request repairs it', async () => {
    const s = setup();
    s.user('u-target', { email: 'new@example.test' });
    s.roleSync.syncRoleAssignmentOrThrow.mockRejectedValueOnce(new Error('throttled'));
    const send = () => s.svc.rebindLogin('s1', { action: 'rebind_user', targetUserId: 'u-target' }, ctx);

    await expect(send()).rejects.toMatchObject({ response: { code: 'ROLE_SYNC_FAILED' } });
    s.roleSync.syncRoleAssignmentOrThrow.mockClear();
    await expect(send()).resolves.toMatchObject({ outcome: 'already_linked' });
    expect(s.roleSync.syncRoleAssignmentOrThrow).toHaveBeenCalledTimes(2);
  });

  it('refuses a target whose email or login already belongs to another staff record', async () => {
    const s = setup();
    s.user('u-target', { email: 'new@example.test' });
    const send = () => s.svc.rebindLogin('s1', { action: 'rebind_user', targetUserId: 'u-target' }, ctx);

    s.staffService.getStaffByEmail.mockResolvedValueOnce({ staffId: 's-other' });
    await expect(send()).rejects.toMatchObject({ response: { code: 'EMAIL_IN_USE' } });
    s.table.rows.set(`${T}|STAFF#s2`, { tenantId: T, entityKey: 'STAFF#s2', entityType: 'STAFF', staffId: 's2', userId: 'u-target' });
    await expect(send()).rejects.toMatchObject({ response: { code: 'STAFF_USER_LINK_CONFLICT' } });
  });

  it('switches away from an old login that has no link back', async () => {
    const s = setup({ userId: 'u-old' });
    s.user('u-old', { status: 'pending' });
    s.user('u-target', { email: 'new@example.test' });
    await expect(s.svc.rebindLogin('s1', { action: 'rebind_user', targetUserId: 'u-target' }, ctx)).resolves.toMatchObject({ outcome: 'rebound' });
  });

  it('refuses inactive/archived staff', async () => {
    const s = setup({ employmentStatus: 'terminated', archivedAt: '2026-12-01T00:00:00.000Z' });
    s.user('u-target', { status: 'active' });
    await expect(s.svc.rebindLogin('s1', { action: 'rebind_user', targetUserId: 'u-target' }, ctx)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
});

describe('ending the staff roles of a deactivated login', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('leaves nothing staff-like for re-enable to restore, and keeps a guardian grant', async () => {
    const table = new LifecycleTable();
    const row = (schoolId: string, grants: Record<string, unknown>[] | undefined) =>
      table.rows.set(`${T}|USER#u1#ROLE#${schoolId}`, {
        tenantId: T,
        entityKey: `USER#u1#ROLE#${schoolId}`,
        userId: 'u1',
        schoolId,
        role: 'Principal',
        roles: grants ? ['Principal', 'Parent'] : ['Principal'],
        grants,
        isActive: false,
        deactivationReason: 'User deactivated',
        version: 2,
      });
    row('only-staff', undefined);
    row('also-parent', [
      { role: 'Principal', source: 'staff' },
      { role: 'Parent', source: 'guardian', sourceId: 'kid' },
    ]);

    await new RoleSyncService(table as never).endStaffRolesForUser('u1', 'staff_login_unlinked', ctx);

    expect(table.rows.get(`${T}|USER#u1#ROLE#only-staff`)).toMatchObject({ isActive: false, deactivationReason: 'staff_login_unlinked' });
    expect(table.rows.get(`${T}|USER#u1#ROLE#also-parent`)).toMatchObject({
      isActive: false,
      deactivationReason: 'User deactivated',
      role: 'Parent',
      roles: ['Parent'],
    });
  });
});
