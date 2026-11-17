/**
 * CORE-6.B04 (LC-01; POL-02) — account effects behind `lifecycleRevoke`.
 * Off: the plan lists them as deferred and the account is unchanged. On:
 * they ride the status write as an outbox item, run right after it in
 * order (demote, end sessions, disable or re-enable), a failure stays
 * pending for the sweep, and nobody runs them on their own record.
 */
import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { STAFF_ACCOUNT_EFFECTS, StaffAccountEffects, accountEffectsItem, type StaffAccountEffectsPayload } from './staff-account-effects';
import { StaffLifecycleService } from './staff-lifecycle.service';
import { LifecycleTable } from './staff-lifecycle-table.fixture';
import { RoleSyncService } from '../roles/role-sync.service';
import { UsersService } from '../users/users.service';
import { AuthService } from '../auth/auth.service';

const T = 'tenant-1';
const STAFF = 'staff-1';
const U = 'user-1';
const admin = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const NOW = new Date('2026-11-17T10:00:00Z');
const flagOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { lifecycleRevoke: 'on' } }); };

/** A fake Cognito + user service over the table: what changed, in order. */
function account(table: LifecycleTable) {
  const calls: string[] = [];
  const setUser = (patch: Record<string, unknown>) => table.rows.set(`${T}|USER#${U}`, { ...table.rows.get(`${T}|USER#${U}`)!, ...patch });
  const users = {
    changeGlobalRole: jest.fn(async (_u: string, role: string) => { calls.push(`role:${role}`); setUser({ globalRole: role }); return {} as never; }),
    updateUser: jest.fn(async (_u: string, dto: { status?: string }) => { calls.push(`status:${dto.status}`); setUser({ status: dto.status }); return {} as never; }),
  };
  const auth = { invalidateAllUserSessions: jest.fn(async () => { calls.push('sessions'); return { revokedCount: 2 }; }) };
  return { calls, users, auth };
}

function setup(opts: { globalRole?: string; status?: string; parent?: boolean; userStatus?: string } = {}) {
  const table = new LifecycleTable();
  table.rows.set(`${T}|STAFF#${STAFF}`, {
    tenantId: T, entityKey: `STAFF#${STAFF}`, entityType: 'STAFF', staffId: STAFF, firstName: 'Asha', lastSurname: 'Rai',
    employmentStatus: opts.status ?? 'active', status: 'active', userId: U, schoolAssignments: [], version: 1,
  });
  table.rows.set(`${T}|USER#${U}`, { tenantId: T, entityKey: `USER#${U}`, entityType: 'USER', userId: U, cognitoUsername: 'asha@example.test', globalRole: opts.globalRole ?? 'TenantUser', status: opts.userStatus ?? 'active' });
  table.rows.set(`${T}|USER#${U}#ROLE#A`, {
    tenantId: T, entityKey: `USER#${U}#ROLE#A`, entityType: 'ROLE_ASSIGNMENT', userId: U, schoolId: 'A', isActive: true, version: 1,
    role: 'Teacher', roles: opts.parent ? ['Teacher', 'Parent'] : ['Teacher'],
    grants: [{ role: 'Teacher', source: 'staff', grantedBy: 'a', grantedAt: 't' }, ...(opts.parent ? [{ role: 'Parent', source: 'guardian', sourceId: 'c1', grantedBy: 'a', grantedAt: 't' }] : [])],
  });
  const acct = account(table);
  const moduleRef = { get: (token: unknown) => (token === UsersService ? acct.users : token === AuthService ? acct.auth : undefined) };
  const svc = new StaffLifecycleService(
    table as never,
    new RoleSyncService(table as never),
    { endAssignment: jest.fn().mockRejectedValue(new BadRequestException('none')) } as never,
    { recordStatusChange: jest.fn().mockResolvedValue(undefined) } as never,
    { publishEvent: jest.fn().mockResolvedValue(undefined) } as never,
    moduleRef as never,
  );
  const outbox = () => [...table.rows.values()].filter((r) => String(r.entityKey).startsWith('OUTBOX#'));
  const user = () => table.rows.get(`${T}|USER#${U}`)!;
  const staff = () => table.rows.get(`${T}|STAFF#${STAFF}`)!;
  return { svc, table, outbox, user, staff, ...acct };
}

const dto = (employmentStatus: string) => ({ employmentStatus, effectiveDate: '2026-11-17' }) as never;

describe('staff account effects (CORE-6.B04)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });

  it('flag off: the account is unchanged and no outbox item is written', async () => {
    const { svc, calls, outbox, user, staff } = setup({ globalRole: 'TenantAdmin' });
    await svc.execute(STAFF, dto('terminated'), admin, NOW);
    expect(staff().employmentStatus).toBe('terminated');
    expect(calls).toEqual([]);
    expect(outbox()).toEqual([]);
    expect(user()).toMatchObject({ globalRole: 'TenantAdmin', status: 'active' });
  });

  it('flag on, terminate a TenantAdmin with no other grant: demoted, sessions ended, login disabled, in that order; the item is delivered', async () => {
    flagOn();
    const { svc, calls, outbox, user } = setup({ globalRole: 'TenantAdmin' });
    await svc.execute(STAFF, dto('terminated'), admin, NOW);
    expect(calls).toEqual(['role:TenantUser', 'sessions', 'status:inactive']);
    expect(user()).toMatchObject({ globalRole: 'TenantUser', status: 'inactive' });
    expect(outbox()).toEqual([expect.objectContaining({ kind: STAFF_ACCOUNT_EFFECTS, status: 'delivered', payload: expect.objectContaining({ userId: U, effects: ['end_sessions', 'disable_login', 'demote_tenant_admin'], actorUserId: 'admin-1' }) })]);
    expect(outbox()[0]).not.toHaveProperty('gsi15pk');
  });

  it('flag on, a Teacher+Parent: sessions end but the login stays (Parent remains)', async () => {
    flagOn();
    const { svc, calls, user } = setup({ parent: true });
    await svc.execute(STAFF, dto('resigned'), admin, NOW);
    expect(calls).toEqual(['sessions']);
    expect(user().status).toBe('active');
  });

  it('flag on, suspend then reinstate: disabled as suspended, then re-enabled', async () => {
    flagOn();
    const s = setup();
    await s.svc.execute(STAFF, dto('suspended'), admin, NOW);
    expect(s.calls).toEqual(['sessions', 'status:suspended']);
    await s.svc.execute(STAFF, dto('active'), admin, NOW);
    expect(s.calls.slice(2)).toEqual(['status:active']);
    expect(s.user().status).toBe('active');
  });

  it('an inline failure leaves the item pending with a retry time; the status change stands', async () => {
    flagOn();
    const { svc, auth, outbox, staff } = setup();
    auth.invalidateAllUserSessions.mockRejectedValueOnce(new Error('Cognito throttled'));
    await svc.execute(STAFF, dto('terminated'), admin, NOW);
    expect(staff().employmentStatus).toBe('terminated');
    expect(outbox()[0]).toMatchObject({ status: 'pending', attempts: 1, lastError: 'Cognito throttled', gsi15pk: 'PENDING#OUTBOX' });
  });

  it('nobody runs account effects on their own record', async () => {
    flagOn();
    const { svc, staff, calls } = setup();
    const self = { ...admin as object, userId: U } as never;
    const err = await svc.execute(STAFF, dto('terminated'), self, NOW).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'SELF_LIFECYCLE_FORBIDDEN' });
    expect(staff().employmentStatus).toBe('active');
    expect(calls).toEqual([]);
  });

  describe('StaffAccountEffects.apply', () => {
    const payload = (over: Partial<StaffAccountEffectsPayload> = {}): StaffAccountEffectsPayload => ({
      staffId: STAFF, userId: U, effects: ['demote_tenant_admin', 'end_sessions', 'disable_login'], disabledStatus: 'inactive', reason: 'employment_terminated', actorUserId: 'admin-1', ...over,
    });

    it('repeating it is safe: an already-demoted, already-disabled user only has sessions ended again', async () => {
      const { table, calls, users, auth } = setup({ userStatus: 'inactive' });
      await new StaffAccountEffects(table as never, users, auth).apply(T, payload(), admin);
      expect(calls).toEqual(['sessions']);
    });

    it('a user that no longer exists is a no-op; any failure is thrown for a retry', async () => {
      const { table, users, auth } = setup();
      await new StaffAccountEffects(table as never, users, auth).apply(T, payload({ userId: 'gone' }), admin);
      expect(auth.invalidateAllUserSessions).not.toHaveBeenCalled();
      auth.invalidateAllUserSessions.mockRejectedValueOnce(new Error('boom'));
      await expect(new StaffAccountEffects(table as never, users, auth).apply(T, payload(), admin)).rejects.toThrow('boom');
    });

    it('accountEffectsItem keeps only effects that run now, and the disabled status of the transition', () => {
      const plan = { staffId: STAFF, from: 'active', to: 'suspended', effectiveDate: '2026-11-17', scheduled: false, effects: [{ kind: 'end_sessions' }, { kind: 'disable_login' }] } as never;
      expect(accountEffectsItem(T, plan, U, 'admin-1')!.payload).toMatchObject({ effects: ['end_sessions', 'disable_login'], disabledStatus: 'suspended' });
      const deferred = { ...(plan as object), effects: [{ kind: 'end_sessions', deferred: true }] } as never;
      expect(accountEffectsItem(T, deferred, U, 'admin-1')).toBeUndefined();
    });
  });
});
