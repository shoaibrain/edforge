/**
 * CORE-13.B02 (DATA-08) — with `versionCheck` on, USER and STAFF updates
 * are conditioned on the version that was read and a concurrent edit is 409;
 * with it off, the writes are unconditioned as before. ROLE writes are always
 * conditioned, and a concurrent edit is read again and applied (saves-at-once).
 */
import { ConflictException, Logger } from '@nestjs/common';
import { UsersService } from '../users/users.service';
import { RolesService } from '../roles/roles.service';
import { RoleSyncService } from '../roles/role-sync.service';
import { StaffService } from '../staff/staff.service';

const T = 'tenant-1';
const S = 'school-1';
const ctx = { tenantId: T, userId: 'admin', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const conflict = () => Object.assign(new Error('changed'), { name: 'ConditionalCheckFailedException' });
const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { versionCheck: 'on' } }); };

function ddb(stored: Record<string, unknown>) {
  return {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(stored),
    updateItem: jest.fn().mockResolvedValue({ ...stored, version: 8 }),
    putItem: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ items: [] }),
  };
}

const users = (db: ReturnType<typeof ddb>) => {
  const svc = Object.create(UsersService.prototype) as UsersService;
  Object.assign(svc, {
    dynamoDBClient: db, cognitoClient: { send: jest.fn().mockResolvedValue({}) }, userPoolId: 'pool', logger: new Logger('t'),
    eventsService: { publishUserUpdated: jest.fn().mockResolvedValue(undefined) }, analytics: { emitUserUpdated: jest.fn() },
    auditLogger: new Proxy({}, { get: () => jest.fn() }), peopleAudit: { record: jest.fn().mockResolvedValue(undefined) },
  });
  jest.spyOn(svc as unknown as { toUserResponse: (u: unknown) => unknown }, 'toUserResponse').mockImplementation((u) => u);
  return svc;
};
const staff = (db: ReturnType<typeof ddb>) => {
  const svc = Object.create(StaffService.prototype) as StaffService;
  Object.assign(svc, { dynamoDBClient: db, analytics: { emitUserUpdated: jest.fn() }, logger: new Logger('t') });
  jest.spyOn(svc as unknown as { toStaffResponse: (s: unknown) => unknown }, 'toStaffResponse').mockImplementation((s) => s);
  return svc;
};
const roles = (db: ReturnType<typeof ddb>) => {
  const svc = new RolesService(db as never, { publish: jest.fn() } as never);
  jest.spyOn(svc as unknown as { assertCanDelegate: () => Promise<void> }, 'assertCanDelegate').mockResolvedValue(undefined);
  jest.spyOn((svc as unknown as { peopleAudit: { record: () => Promise<void> } }).peopleAudit, 'record').mockResolvedValue(undefined);
  return svc;
};

describe('versionCheck on USER, ROLE and STAFF updates (CORE-13.B02)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'debug'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });

  const user = { userId: 'u1', cognitoUsername: 'c1', globalRole: 'TenantUser', firstName: 'A', version: 7 };
  const staffRow = { staffId: 's1', firstName: 'A', lastSurname: 'B', primarySchoolId: S, role: 'teacher', version: 7 };
  const roleRow = { userId: 'u1', schoolId: S, role: 'Teacher', roles: ['Teacher'], isActive: true, grants: [], version: 7 };

  const cases = [
    ['updateUser', () => ddb(user), (db: ReturnType<typeof ddb>) => users(db).updateUser('u1', { lastName: 'Rai' } as never, ctx)],
    ['updateStaff', () => ddb(staffRow), (db: ReturnType<typeof ddb>) => staff(db).updateStaff('s1', { lastSurname: 'Rai' } as never, ctx)],
  ] as const;
  const updateRole = (db: ReturnType<typeof ddb>) => roles(db).updateRole('u1', S, { expiresAt: '2030-01-01T00:00:00.000Z' } as never, ctx);

  it('updateRole: whatever the flag, the write needs the version read; a concurrent edit is read again', async () => {
    process.env.CORE_FLAGS_JSON = '{}';
    const db = ddb(roleRow);
    db.updateItem.mockRejectedValueOnce(conflict());
    await updateRole(db);
    expect(db.updateItem).toHaveBeenCalledTimes(2);
    for (const call of db.updateItem.mock.calls) {
      expect(call[5]).toBe('#version = :expectedVersion');
      expect(call[4]).toMatchObject({ ':expectedVersion': 7, ':nextVersion': 8 });
    }
  });

  it('updateRole: a row that keeps changing is 409 VERSION_CONFLICT', async () => {
    const db = ddb(roleRow);
    db.updateItem.mockRejectedValue(conflict());
    const err = await updateRole(db).catch((e: unknown) => e);
    expect((err as ConflictException).getResponse()).toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(db.updateItem).toHaveBeenCalledTimes(5);
  });

  it.each(cases)('%s: flag on, the write needs the version read', async (_n, make, run) => {
    on();
    const db = make();
    await run(db);
    const call = db.updateItem.mock.calls.at(-1)!;
    expect(call[5]).toBe('#version = :expectedVersion');
    expect(call[4]).toMatchObject({ ':expectedVersion': 7 });
  });

  it.each(cases)('%s: flag on, a concurrent edit is 409 VERSION_CONFLICT', async (_n, make, run) => {
    on();
    const db = make();
    db.updateItem.mockRejectedValueOnce(conflict());
    const err = await run(db).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({ code: 'VERSION_CONFLICT' });
  });

  it.each(cases)('%s: flag off, the write is unconditioned as before', async (_n, make, run) => {
    process.env.CORE_FLAGS_JSON = '{}';
    const db = make();
    await run(db);
    expect(db.updateItem.mock.calls.at(-1)![5]).toBeUndefined();
  });

  it('changeGlobalRole: flag on, the USER write needs the version read', async () => {
    on();
    const db = ddb({ ...user, globalRole: 'TenantUser' });
    const svc = users(db);
    Object.assign(svc, { authService: { invalidateAllUserSessions: jest.fn().mockResolvedValue({ revokedCount: 0 }) } });
    await svc.changeGlobalRole('u1', 'TenantAdmin' as never, ctx).catch(() => undefined);
    const write = db.updateItem.mock.calls.find((c) => String(c[3]).startsWith('SET globalRole'));
    expect(write?.[5]).toBe('#version = :expectedVersion');
  });

  it('a grant write (role sync) needs the version of the row it changed', async () => {
    on();
    const db = ddb({ ...roleRow, grants: [{ role: 'Teacher', source: 'staff', sourceId: 'staff-1', grantedBy: 'a', grantedAt: '2026-01-01T00:00:00.000Z' }] });
    await new RoleSyncService(db as never).assignSchoolRole('u1', S, 'Parent', ctx, 'child-1');
    const write = db.updateItem.mock.calls.find((c) => c[2] === `USER#u1#ROLE#${S}`);
    expect(write?.[5]).toBe('#version = :expectedVersion');
    expect(write?.[4]).toMatchObject({ ':expectedVersion': 7 });
  });
});
