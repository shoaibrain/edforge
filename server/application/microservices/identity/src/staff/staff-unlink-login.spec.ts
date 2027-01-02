/**
 * `PATCH /staff/:staffId/account` `{ action: 'unlink' }`: the undo of a join.
 */
import { Logger } from '@nestjs/common';
import { RoleSyncService } from '../roles/role-sync.service';
import { staffAccountPatchSchema } from '../common/dto/zod-dtos';
import { StaffAccountService } from './staff-account.service';
import { LifecycleTable } from './staff-lifecycle-table.fixture';

const T = 'tenant-1';
const SCHOOL = 'school-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

function setup(opts: { staff?: Record<string, unknown>; user?: Record<string, unknown>; role?: Record<string, unknown> } = {}) {
  const table = new LifecycleTable();
  const put = (entityKey: string, row: Record<string, unknown>) => table.rows.set(`${T}|${entityKey}`, { tenantId: T, entityKey, ...row });
  put('STAFF#s1', { entityType: 'STAFF', staffId: 's1', firstName: 'Asha', lastSurname: 'Rai', email: 'asha@example.test', employmentStatus: 'active', schoolAssignments: [], ...opts.staff });
  put('STAFF#s1#ASSIGN#a1', { entityType: 'STAFF_ASSIGNMENT', schoolId: SCHOOL, role: 'teacher', assignmentStatus: 'active' });
  put('USER#u1', { entityType: 'USER', userId: 'u1', email: 'asha@example.test', cognitoUsername: 'asha@example.test', status: 'active', globalRole: 'TenantAdmin', ...opts.user });
  if (opts.role) put(`USER#u1#ROLE#${SCHOOL}`, { entityType: 'ROLE_ASSIGNMENT', userId: 'u1', schoolId: SCHOOL, isActive: true, ...opts.role });
  const usersService = {
    lookupByEmail: jest.fn(async () => ({ userId: 'u1' })),
    endSessionsAfterUnlink: jest.fn().mockResolvedValue(undefined),
  };
  const roleSync = new RoleSyncService(table as never);
  const svc = new StaffAccountService(table as never, {} as never, usersService as never, roleSync, {} as never);
  const row = (key: string) => table.rows.get(`${T}|${key}`) as Record<string, any>;
  const rows = (action: string) => [...table.rows.values()].filter((r) => r.action === action);
  return { svc, table, usersService, row, rows };
}

const grantKeys = (role: Record<string, any>) => (role.grants as Array<{ role: string; source: string; sourceId?: string }>).map((g) => `${g.source}:${g.role}:${g.sourceId ?? ''}`).sort();

describe('unlinking a staff record from a login', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error', 'debug'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('removes only what this staff record gave; hand-given and guardian grants and the admin flag stay', async () => {
    const s = setup({
      role: {
        role: 'Principal', roles: ['Principal', 'Parent'],
        grants: [
          { role: 'Principal', source: 'admin', grantedBy: 'x', grantedAt: '2026-01-01' },
          { role: 'Parent', source: 'guardian', sourceId: 'child-1', grantedBy: 'x', grantedAt: '2026-01-01' },
        ],
      },
    });
    await s.svc.giveLogin('s1', {}, ctx);
    expect(grantKeys(s.row(`USER#u1#ROLE#${SCHOOL}`))).toContain('staff:Teacher:s1');

    await expect(s.svc.unlinkLogin('s1', {}, ctx)).resolves.toEqual({ staffId: 's1', userId: 'u1', outcome: 'unlinked', joinRecorded: true });
    expect(s.row('STAFF#s1').userId).toBeUndefined();
    expect(s.row('USER#u1').staffId).toBeUndefined();
    expect(s.row('USER#u1').globalRole).toBe('TenantAdmin');
    expect(grantKeys(s.row(`USER#u1#ROLE#${SCHOOL}`))).toEqual(['admin:Principal:', 'guardian:Parent:child-1']);
    expect(s.usersService.endSessionsAfterUnlink).toHaveBeenCalledTimes(1);
    expect(s.rows('STAFF_LOGIN_UNLINKED')).toHaveLength(1);
  });

  it('puts back a legacy staff-role grant the join replaced', async () => {
    const s = setup({ role: { role: 'Accountant', roles: ['Accountant'] } });
    await s.svc.giveLogin('s1', {}, ctx);
    expect(grantKeys(s.row(`USER#u1#ROLE#${SCHOOL}`))).toEqual(['staff:Teacher:s1']);
    await s.svc.unlinkLogin('s1', {}, ctx);
    expect(grantKeys(s.row(`USER#u1#ROLE#${SCHOOL}`))).toEqual(['legacy:Accountant:']);
    expect(s.row(`USER#u1#ROLE#${SCHOOL}`).isActive).toBe(true);
  });

  it('a deleted login keeps nothing of this record to get back when re-enabled', async () => {
    const s = setup({
      staff: { userId: 'u1' }, user: { staffId: 's1', status: 'inactive' },
      role: {
        role: 'Teacher', roles: ['Teacher', 'Parent'], isActive: false, deactivationReason: 'User deactivated',
        grants: [
          { role: 'Teacher', source: 'staff', sourceId: 's1', grantedBy: 'x', grantedAt: '2026-01-01' },
          { role: 'Parent', source: 'guardian', sourceId: 'child-1', grantedBy: 'x', grantedAt: '2026-01-01' },
        ],
      },
    });
    await s.svc.unlinkLogin('s1', {}, ctx);
    expect(grantKeys(s.row(`USER#u1#ROLE#${SCHOOL}`))).toEqual(['guardian:Parent:child-1']);
    expect(s.row(`USER#u1#ROLE#${SCHOOL}`).isActive).toBe(false);
  });

  const ownGrant = { role: 'Teacher', roles: ['Teacher'], grants: [{ role: 'Teacher', source: 'staff', sourceId: 's1', grantedBy: 'x', grantedAt: '2026-01-01' }] };

  it('after a join that repaired a one-sided link, this record\'s grants do not come back', async () => {
    const s = setup({ staff: { userId: 'u1' }, role: ownGrant });
    await s.svc.link({} as never, 's1', 'u1', ctx);
    await s.svc.unlinkLogin('s1', {}, ctx);
    expect(s.row(`USER#u1#ROLE#${SCHOOL}`).isActive).toBe(false);
  });

  it('a login that now backs another record still loses this record\'s grants', async () => {
    const s = setup({ staff: { userId: 'u1' }, user: { staffId: 's2' }, role: ownGrant });
    await s.svc.unlinkLogin('s1', {}, ctx);
    expect(s.row(`USER#u1#ROLE#${SCHOOL}`).isActive).toBe(false);
    expect(s.row('USER#u1').staffId).toBe('s2');
    expect(s.row('STAFF#s1').userId).toBeUndefined();
    expect(s.usersService.endSessionsAfterUnlink).toHaveBeenCalledTimes(1);
  });

  it('does not bring back old grants once employment has ended', async () => {
    const s = setup({ role: { role: 'Accountant', roles: ['Accountant'] } });
    await s.svc.giveLogin('s1', {}, ctx);
    s.row('STAFF#s1').employmentStatus = 'terminated';
    await s.svc.unlinkLogin('s1', {}, ctx);
    expect(s.row(`USER#u1#ROLE#${SCHOOL}`).isActive).toBe(false);
  });

  it.each([
    ['the login took the staff photo', { staff: { photoKey: 'k-staff', photoVersion: 'v1' } }, 'USER#u1', 'STAFF#s1', 'k-staff'],
    ['the staff record took the login photo', { user: { photoKey: 'k-user', photoVersion: 'v2' } }, 'STAFF#s1', 'USER#u1', 'k-user'],
  ])('%s: the copy goes, the original stays', async (_n, opts, copiedTo, source, key) => {
    const s = setup(opts as never);
    await s.svc.giveLogin('s1', {}, ctx);
    expect(s.row(copiedTo).photoKey).toBe(key);
    await s.svc.unlinkLogin('s1', {}, ctx);
    expect(s.row(copiedTo).photoKey).toBeUndefined();
    expect(s.row(source).photoKey).toBe(key);
  });

  it('keeps a photo uploaded after the join', async () => {
    const s = setup({ staff: { photoKey: 'k-staff', photoVersion: 'v1' } });
    await s.svc.giveLogin('s1', {}, ctx);
    s.row('USER#u1').photoKey = 'k-new';
    await s.svc.unlinkLogin('s1', {}, ctx);
    expect(s.row('USER#u1').photoKey).toBe('k-new');
  });

  it('a join made before joins were audited: links and this record\'s grants go, nothing else changes', async () => {
    const s = setup({
      staff: { userId: 'u1' }, user: { staffId: 's1' },
      role: { role: 'Teacher', roles: ['Teacher'], grants: [{ role: 'Teacher', source: 'staff', sourceId: 's1', grantedBy: 'x', grantedAt: '2026-01-01' }] },
    });
    await expect(s.svc.unlinkLogin('s1', {}, ctx)).resolves.toMatchObject({ joinRecorded: false });
    expect(s.row(`USER#u1#ROLE#${SCHOOL}`).isActive).toBe(false);
    expect(s.row('USER#u1').staffId).toBeUndefined();
  });

  it('a staff record with no login is refused', async () => {
    const s = setup();
    await expect(s.svc.unlinkLogin('s1', {}, ctx)).rejects.toMatchObject({ response: { code: 'STAFF_HAS_NO_LOGIN' } });
  });

  it('the request takes only a reason', () => {
    expect(staffAccountPatchSchema.safeParse({ action: 'unlink', reason: 'wrong person' }).success).toBe(true);
    expect(staffAccountPatchSchema.safeParse({ action: 'unlink', targetUserId: 'u2' }).success).toBe(false);
  });
});
