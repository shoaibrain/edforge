/**
 * CORE-6.B04 (LC-01; POL-02) — account effects ride the status write as an
 * outbox item, run right after it in order (demote, end sessions, disable
 * or re-enable), a failure stays pending for the sweep, and nobody runs
 * them on their own record.
 */
import { IdentityOutbox } from '../common/services/identity-outbox';
import { staffLifecycleOutboxHandlers } from './staff-lifecycle-outbox';
import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { STAFF_ACCOUNT_EFFECTS, StaffAccountEffects, accountEffectsItem, type StaffAccountEffectsPayload } from './staff-account-effects';
import { StaffLifecycleService } from './staff-lifecycle.service';
import { LifecycleTable } from './staff-lifecycle-table.fixture';
import { RoleSyncService } from '../roles/role-sync.service';
import { UsersService } from '../users/users.service';
import { AuthService } from '../auth/auth.service';
import { captureEmf } from '../../../../test/emf-capture';

const T = 'tenant-1';
const STAFF = 'staff-1';
const U = 'user-1';
const admin = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const NOW = new Date('2026-11-17T10:00:00Z');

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
    moduleRef as never,
    { publish: jest.fn().mockResolvedValue(undefined) } as never,
  );
  const outbox = () => [...table.rows.values()].filter((r) => String(r.entityKey).startsWith('OUTBOX#') && r.kind === 'STAFF_ACCOUNT_EFFECTS');
  const user = () => table.rows.get(`${T}|USER#${U}`)!;
  const staff = () => table.rows.get(`${T}|STAFF#${STAFF}`)!;
  return { svc, table, outbox, user, staff, ...acct };
}

const dto = (employmentStatus: string) => ({ employmentStatus, effectiveDate: '2026-11-17' }) as never;

describe('staff account effects (CORE-6.B04)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('terminate a TenantAdmin with no other grant: demoted, sessions ended, login disabled, in that order; the item is delivered', async () => {
    const { svc, calls, outbox, user } = setup({ globalRole: 'TenantAdmin' });
    await svc.execute(STAFF, dto('terminated'), admin, NOW);
    expect(calls).toEqual(['role:TenantUser', 'sessions', 'status:inactive']);
    expect(user()).toMatchObject({ globalRole: 'TenantUser', status: 'inactive' });
    expect(outbox()).toEqual([expect.objectContaining({ kind: STAFF_ACCOUNT_EFFECTS, status: 'delivered', payload: expect.objectContaining({ userId: U, effects: ['end_sessions', 'disable_login', 'demote_tenant_admin'], actorUserId: 'admin-1' }) })]);
    expect(outbox()[0]).not.toHaveProperty('gsi15pk');
  });

  it('a Teacher+Parent: sessions end but the login stays (Parent remains)', async () => {
    const { svc, calls, user } = setup({ parent: true });
    await svc.execute(STAFF, dto('resigned'), admin, NOW);
    expect(calls).toEqual(['sessions']);
    expect(user().status).toBe('active');
  });

  it('suspend then reinstate: disabled as suspended, then re-enabled', async () => {
    const s = setup();
    await s.svc.execute(STAFF, dto('suspended'), admin, NOW);
    expect(s.calls).toEqual(['sessions', 'status:suspended']);
    await s.svc.execute(STAFF, dto('active'), admin, NOW);
    expect(s.calls.slice(2)).toEqual(['status:active']);
    expect(s.user().status).toBe('active');
  });

  it('an inline failure leaves the item pending with a retry time; the status change stands', async () => {
    const { svc, auth, outbox, staff } = setup();
    auth.invalidateAllUserSessions.mockRejectedValueOnce(new Error('Cognito throttled'));
    const emf = captureEmf();
    try {
      await svc.execute(STAFF, dto('terminated'), admin, NOW);
      expect(emf.of('LifecycleEffectFailed')).toEqual([expect.objectContaining({ Service: 'identity', effect: 'end_sessions', reason: 'employment_terminated' })]);
    } finally {
      emf.restore();
    }
    expect(staff().employmentStatus).toBe('terminated');
    expect(outbox()[0]).toMatchObject({ status: 'pending', attempts: 1, lastError: 'Cognito throttled', gsi15pk: 'PENDING#OUTBOX' });
  });

  it('nobody runs account effects on their own record', async () => {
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
      const { table, calls, users, auth } = setup({ status: 'terminated', userStatus: 'inactive' });
      await new StaffAccountEffects(table as never, users, auth).apply(T, payload(), admin);
      expect(calls).toEqual(['sessions']);
    });

    it('a user that no longer exists is a no-op; any failure is thrown for a retry', async () => {
      const { table, users, auth } = setup({ status: 'terminated' });
      await new StaffAccountEffects(table as never, users, auth).apply(T, payload({ userId: 'gone' }), admin);
      expect(auth.invalidateAllUserSessions).not.toHaveBeenCalled();
      auth.invalidateAllUserSessions.mockRejectedValueOnce(new Error('boom'));
      await expect(new StaffAccountEffects(table as never, users, auth).apply(T, payload(), admin)).rejects.toThrow('boom');
    });

    it('accountEffectsItem keeps the account effects and the disabled status of the transition; none without any', () => {
      const plan = { staffId: STAFF, from: 'active', to: 'suspended', effectiveDate: '2026-11-17', scheduled: false, effects: [{ kind: 'end_sessions' }, { kind: 'disable_login' }] } as never;
      expect(accountEffectsItem(T, plan, U, 'admin-1')!.payload).toMatchObject({ effects: ['end_sessions', 'disable_login'], disabledStatus: 'suspended' });
      const none = { ...(plan as object), effects: [{ kind: 'end_assignment', schoolId: 'A', role: 'Teacher', endDate: '2026-11-17' }] } as never;
      expect(accountEffectsItem(T, none, U, 'admin-1')).toBeUndefined();
    });

    it('stale suspend account-effects retry must NOT suspend a reinstated active user login', async () => {
      const s = setup();
      // 1. Suspend commits, but inline delivery fails on disable_login -> outbox item stays pending.
      s.users.updateUser.mockRejectedValueOnce(new Error('Cognito throttled during suspend'));
      await s.svc.execute(STAFF, dto('suspended'), admin, NOW);
      const staleItem = s.outbox().find((o) => o.status === 'pending')!;
      expect(staleItem).toBeDefined();

      // 2. Admin reinstates staff back to active before the outbox sweep runs.
      await s.svc.execute(STAFF, dto('active'), admin, NOW);
      expect(s.staff().employmentStatus).toBe('active');
      expect(s.user().status).toBe('active');
      const callsBeforeSweep = s.calls.length;

      // 3. Outbox sweep retries the stale suspend item -> must be skipped safely without touching the active login.
      const handlers = staffLifecycleOutboxHandlers({
        effects: () => s.svc.accountEffects(),
        lifecycle: () => s.svc,
        events: { publish: jest.fn().mockResolvedValue(undefined) } as never,
        run: (_t, fn) => fn(),
        contextFor: () => admin,
      });
      await new IdentityOutbox(s.table as never).deliver(staleItem as never, handlers);

      expect(s.calls.slice(callsBeforeSweep)).toEqual([]);
      expect(s.user().status).toBe('active');
      expect(s.table.rows.get(`${T}|${staleItem.entityKey}`)?.status).toBe('delivered');
    });

    it('stale reinstate enable_login retry must NOT re-enable a subsequently suspended user login', async () => {
      const s = setup({ status: 'suspended', userStatus: 'suspended' });
      // 1. Reinstate fails inline -> enable_login outbox stays pending.
      s.users.updateUser.mockRejectedValueOnce(new Error('Cognito throttled during reinstate'));
      await s.svc.execute(STAFF, dto('active'), admin, NOW);
      const staleEnable = s.outbox().find((o) => o.status === 'pending')!;
      expect(staleEnable).toBeDefined();

      // 2. Staff is suspended again cleanly.
      await s.svc.execute(STAFF, dto('suspended'), admin, NOW);
      expect(s.staff().employmentStatus).toBe('suspended');
      expect(s.user().status).toBe('suspended');
      const callsBeforeSweep = s.calls.length;

      // 3. Stale enable_login item retries -> must NOT re-enable the suspended user!
      const handlers = staffLifecycleOutboxHandlers({
        effects: () => s.svc.accountEffects(),
        lifecycle: () => s.svc,
        events: { publish: jest.fn().mockResolvedValue(undefined) } as never,
        run: (_t, fn) => fn(),
        contextFor: () => admin,
      });
      await new IdentityOutbox(s.table as never).deliver(staleEnable as never, handlers);

      expect(s.calls.slice(callsBeforeSweep)).toEqual([]);
      expect(s.user().status).toBe('suspended');
    });

    it('A-B-A race (suspend #1 -> reinstate -> suspend #2) skips stale suspend #1 by transitionId', async () => {
      const s = setup();
      s.users.updateUser.mockRejectedValueOnce(new Error('Cognito throttled during suspend #1'));
      await s.svc.execute(STAFF, dto('suspended'), admin, NOW);
      const staleSuspend1 = s.outbox().find((o) => o.status === 'pending')!;
      expect(staleSuspend1).toBeDefined();

      // Admin reinstates, then suspends again cleanly.
      await s.svc.execute(STAFF, dto('active'), admin, NOW);
      await s.svc.execute(STAFF, dto('suspended'), admin, NOW);
      expect(s.staff().employmentStatus).toBe('suspended');
      const callsBeforeSweep = s.calls.length;

      // Retrying staleSuspend1 must see superseded transitionId and NOT revoke sessions or re-apply.
      const handlers = staffLifecycleOutboxHandlers({
        effects: () => s.svc.accountEffects(),
        lifecycle: () => s.svc,
        events: { publish: jest.fn().mockResolvedValue(undefined) } as never,
        run: (_t, fn) => fn(),
        contextFor: () => admin,
      });
      await new IdentityOutbox(s.table as never).deliver(staleSuspend1 as never, handlers);

      expect(s.calls.slice(callsBeforeSweep)).toEqual([]);
      expect(s.table.rows.get(`${T}|${staleSuspend1.entityKey}`)?.status).toBe('delivered');
    });

    it('still applies pending suspend if staff phone/metadata is edited without an employment transition', async () => {
      const s = setup();
      s.users.updateUser.mockRejectedValueOnce(new Error('Cognito throttled'));
      await s.svc.execute(STAFF, dto('suspended'), admin, NOW);
      const pendingSuspend = s.outbox().find((o) => o.status === 'pending')!;
      // Simulate non-lifecycle metadata edit incrementing STAFF version while preserving employmentTransitionId.
      const cur = s.staff();
      s.table.rows.set(`${T}|STAFF#${STAFF}`, { ...cur, version: (cur.version as number) + 1, phone: '+9779800000000' });

      const handlers = staffLifecycleOutboxHandlers({
        effects: () => s.svc.accountEffects(),
        lifecycle: () => s.svc,
        events: { publish: jest.fn().mockResolvedValue(undefined) } as never,
        run: (_t, fn) => fn(),
        contextFor: () => admin,
      });
      await new IdentityOutbox(s.table as never).deliver(pendingSuspend as never, handlers);

      expect(s.user().status).toBe('suspended');
      expect(s.table.rows.get(`${T}|${pendingSuspend.entityKey}`)?.status).toBe('delivered');
    });

    it('detached staff login (staff.userId cleared) skips pending account effects without touching the former user', async () => {
      const s = setup();
      s.users.updateUser.mockRejectedValueOnce(new Error('Cognito throttled'));
      await s.svc.execute(STAFF, dto('suspended'), admin, NOW);
      const pendingSuspend = s.outbox().find((o) => o.status === 'pending')!;
      // Detach userId from the STAFF record before retry runs.
      const detached = { ...s.staff() };
      delete detached.userId;
      s.table.rows.set(`${T}|STAFF#${STAFF}`, detached);
      const callsBefore = s.calls.length;

      const handlers = staffLifecycleOutboxHandlers({
        effects: () => s.svc.accountEffects(),
        lifecycle: () => s.svc,
        events: { publish: jest.fn().mockResolvedValue(undefined) } as never,
        run: (_t, fn) => fn(),
        contextFor: () => admin,
      });
      await new IdentityOutbox(s.table as never).deliver(pendingSuspend as never, handlers);

      expect(s.calls.slice(callsBefore)).toEqual([]);
      expect(s.user().status).toBe('active');
      expect(s.table.rows.get(`${T}|${pendingSuspend.entityKey}`)?.status).toBe('delivered');
    });

    it('concurrent suspend + reinstate: in-flight disable_login completing after reinstate converges USER back to active', async () => {
      const s = setup();
      let releaseSuspendUpdate!: () => void;
      let suspendUpdateStarted!: () => void;
      const started = new Promise<void>((r) => { suspendUpdateStarted = r; });
      const gate = new Promise<void>((r) => { releaseSuspendUpdate = r; });

      const originalUpdate = s.users.updateUser.getMockImplementation()!;
      let intercepted = false;
      s.users.updateUser.mockImplementation(async (u: string, patch: { status?: string }) => {
        if (!intercepted && patch.status === 'suspended') {
          intercepted = true;
          suspendUpdateStarted();
          await gate;
        }
        return originalUpdate(u, patch);
      });

      // Start suspend (pauses inside updateUser({ status: 'suspended' }) AFTER pre-effect recheck).
      const suspendPromise = s.svc.execute(STAFF, dto('suspended'), admin, NOW);
      await started;

      // Concurrently reinstate to active while suspend's updateUser is in flight (USER is still 'active' in DDB).
      await s.svc.execute(STAFF, dto('active'), admin, NOW);
      expect(s.staff().employmentStatus).toBe('active');

      // Release suspend's in-flight updateUser -> writes 'suspended', then post-effect reconciliation must restore 'active'.
      releaseSuspendUpdate();
      await suspendPromise;

      expect(s.staff().employmentStatus).toBe('active');
      expect(s.user().status).toBe('active');
    });

    it('concurrent reinstate + suspend: in-flight enable_login completing after re-suspension converges USER back to suspended', async () => {
      const s = setup({ status: 'suspended', userStatus: 'suspended' });
      let releaseEnableUpdate!: () => void;
      let enableUpdateStarted!: () => void;
      const started = new Promise<void>((r) => { enableUpdateStarted = r; });
      const gate = new Promise<void>((r) => { releaseEnableUpdate = r; });

      const originalUpdate = s.users.updateUser.getMockImplementation()!;
      let intercepted = false;
      s.users.updateUser.mockImplementation(async (u: string, patch: { status?: string }) => {
        if (!intercepted && patch.status === 'active') {
          intercepted = true;
          enableUpdateStarted();
          await gate;
        }
        return originalUpdate(u, patch);
      });

      // Start reinstate (pauses inside updateUser({ status: 'active' })).
      const reinstatePromise = s.svc.execute(STAFF, dto('active'), admin, NOW);
      await started;

      // Concurrently suspend again while enable_login is in flight.
      await s.svc.execute(STAFF, dto('suspended'), admin, NOW);
      expect(s.staff().employmentStatus).toBe('suspended');
      expect(s.user().status).toBe('suspended');

      // Release reinstate's in-flight updateUser -> writes 'active', then post-effect reconciliation must restore 'suspended'.
      releaseEnableUpdate();
      await reinstatePromise;

      expect(s.staff().employmentStatus).toBe('suspended');
      expect(s.user().status).toBe('suspended');
    });
  });
});
