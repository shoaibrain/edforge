/**
 * CORE-6.B10 (LC-01; R3/R6) — the repair command: a staff member whose
 * employment ended but who still holds a staff role or an enabled login gets
 * the ended employment's effects now, whatever `lifecycleRevoke` says; the
 * status and termination fields stay; one history and one system audit row.
 */
import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { StaffLifecycleService } from './staff-lifecycle.service';
import { LifecycleTable } from './staff-lifecycle-table.fixture';
import { RoleSyncService } from '../roles/role-sync.service';
import { UsersService } from '../users/users.service';
import { AuthService } from '../auth/auth.service';
import { REPAIR_ACTOR } from './staff-lifecycle-repair';

const T = 'tenant-1';
const STAFF = 'staff-1';
const U = 'user-1';
const system = { tenantId: T, userId: REPAIR_ACTOR, email: '', globalRole: 'TenantAdmin', jwtToken: '' } as never;
const NOW = new Date('2026-11-17T10:00:00Z');

function setup(opts: { status?: string; userStatus?: string; globalRole?: string; parent?: boolean; roleLive?: boolean } = {}) {
  const table = new LifecycleTable();
  table.rows.set(`${T}|STAFF#${STAFF}`, {
    tenantId: T, entityKey: `STAFF#${STAFF}`, entityType: 'STAFF', staffId: STAFF, firstName: 'Asha', lastSurname: 'Rai',
    employmentStatus: opts.status ?? 'terminated', status: 'active', terminationDate: '2026-03-31', terminationReason: 'contract ended',
    userId: U, schoolAssignments: [{ schoolId: 'B', role: 'Teacher', startDate: '2025-04-01' }], version: 3,
  });
  table.rows.set(`${T}|STAFF#${STAFF}#ASSIGN#a1`, {
    tenantId: T, entityKey: `STAFF#${STAFF}#ASSIGN#a1`, entityType: 'STAFF_ASSIGNMENT', assignmentId: 'a1', staffId: STAFF,
    schoolId: 'A', role: 'Teacher', assignmentStatus: 'active',
  });
  table.rows.set(`${T}|USER#${U}`, {
    tenantId: T, entityKey: `USER#${U}`, entityType: 'USER', userId: U, cognitoUsername: 'asha@example.test',
    globalRole: opts.globalRole ?? 'TenantUser', status: opts.userStatus ?? 'active',
  });
  table.rows.set(`${T}|USER#${U}#ROLE#A`, {
    tenantId: T, entityKey: `USER#${U}#ROLE#A`, entityType: 'ROLE_ASSIGNMENT', userId: U, schoolId: 'A', isActive: opts.roleLive ?? true, version: 1,
    role: 'Teacher', roles: opts.parent ? ['Teacher', 'Parent'] : ['Teacher'],
    grants: [{ role: 'Teacher', source: 'staff', grantedBy: 'a', grantedAt: 't' }, ...(opts.parent ? [{ role: 'Parent', source: 'guardian', sourceId: 'c1', grantedBy: 'a', grantedAt: 't' }] : [])],
  });

  const calls: string[] = [];
  const setUser = (patch: Record<string, unknown>) => table.rows.set(`${T}|USER#${U}`, { ...table.rows.get(`${T}|USER#${U}`)!, ...patch });
  const users = {
    changeGlobalRole: jest.fn(async (_u: string, role: string) => { calls.push(`role:${role}`); setUser({ globalRole: role }); return {} as never; }),
    updateUser: jest.fn(async (_u: string, dto: { status?: string }) => { calls.push(`status:${dto.status}`); setUser({ status: dto.status }); return {} as never; }),
  };
  const auth = { invalidateAllUserSessions: jest.fn(async () => { calls.push('sessions'); return { revokedCount: 1 }; }) };
  const moduleRef = { get: (token: unknown) => (token === UsersService ? users : token === AuthService ? auth : undefined) };
  const endAssignment = jest.fn(async () => {
    const row = table.rows.get(`${T}|STAFF#${STAFF}#ASSIGN#a1`)!;
    if (row.assignmentStatus === 'ended') throw new BadRequestException('already ended');
    table.rows.set(`${T}|STAFF#${STAFF}#ASSIGN#a1`, { ...row, assignmentStatus: 'ended' });
  });
  const svc = new StaffLifecycleService(table as never, new RoleSyncService(table as never), { endAssignment } as never, moduleRef as never, { publish: jest.fn() } as never);
  const like = (prefix: string) => [...table.rows.values()].filter((r) => String(r.entityKey).startsWith(prefix));
  const staff = () => table.rows.get(`${T}|STAFF#${STAFF}`)!;
  const role = () => table.rows.get(`${T}|USER#${U}#ROLE#A`)!;
  const user = () => table.rows.get(`${T}|USER#${U}`)!;
  return { svc, table, calls, users, endAssignment, like, staff, role, user };
}

describe('staff lifecycle repair (CORE-6.B10)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });

  it('a dry run lists what an ended employment still owes and writes nothing', async () => {
    const s = setup({ globalRole: 'TenantAdmin' });
    const before = new Map(s.table.rows);
    const r = await s.svc.repair(STAFF, system, { dryRun: true }, NOW);
    expect(r.outcome).toBe('planned');
    expect(r.plan).toMatchObject({ from: 'terminated', to: 'terminated', effectiveDate: '2026-11-17', scheduled: false });
    expect(r.plan.effects.map((e) => e.kind)).toEqual(['end_assignment', 'end_assignment', 'remove_staff_grant', 'end_sessions', 'disable_login', 'demote_tenant_admin']);
    expect(r.plan.effects.some((e) => (e as { deferred?: boolean }).deferred)).toBe(false);
    expect(s.table.rows).toEqual(before);
    expect(s.calls).toEqual([]);
  });

  it('applies with lifecycleRevoke off: assignment and staff role end, the login is disabled, status and termination stay', async () => {
    const s = setup();
    const r = await s.svc.repair(STAFF, system, {}, NOW);
    expect(r.outcome).toBe('applied');
    expect(s.endAssignment).toHaveBeenCalledWith(STAFF, 'a1', '2026-11-17', system);
    expect(s.role().isActive).toBe(false);
    expect(s.calls).toEqual(['sessions', 'status:inactive']);
    expect(s.staff()).toMatchObject({
      employmentStatus: 'terminated', status: 'inactive', terminationDate: '2026-03-31', terminationReason: 'contract ended', version: 4,
      schoolAssignments: [{ schoolId: 'B', role: 'Teacher', startDate: '2025-04-01', endDate: '2026-11-17' }],
    });
  });

  it('writes one history row and one system audit row (beside role sync\'s own), and no status-changed event', async () => {
    const s = setup();
    await s.svc.repair(STAFF, system, {}, NOW);
    const history = s.like(`STAFF#${STAFF}#EMPHIST#`);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ previousStatus: 'terminated', newStatus: 'terminated', effectiveDate: '2026-11-17', reason: 'lifecycle repair', createdBy: REPAIR_ACTOR });
    expect(s.like('AUDIT#PEOPLE#').map((a) => a.action).sort()).toEqual(['ROLE_ENDED_WITH_STAFF', 'STAFF_LIFECYCLE_REPAIRED']);
    const audit = s.like('AUDIT#PEOPLE#').filter((a) => a.action === 'STAFF_LIFECYCLE_REPAIRED');
    expect(audit[0]).toMatchObject({
      action: 'STAFF_LIFECYCLE_REPAIRED', actor: { userId: REPAIR_ACTOR, kind: 'system' }, target: { type: 'STAFF', id: STAFF },
      before: { employmentStatus: 'terminated' }, after: { employmentStatus: 'terminated' },
    });
    const outbox = s.like('OUTBOX#');
    expect(outbox.map((o) => o.kind)).toEqual(['STAFF_ACCOUNT_EFFECTS']);
    expect(outbox[0]).toMatchObject({ status: 'delivered', payload: { reason: 'staff_lifecycle_repair', force: true, actorUserId: REPAIR_ACTOR } });
  });

  it('a USER row already inactive is disabled again (Cognito can still be enabled)', async () => {
    const s = setup({ userStatus: 'inactive', roleLive: false });
    await s.svc.repair(STAFF, system, {}, NOW);
    expect(s.calls).toEqual(['sessions', 'status:inactive']);
  });

  it('a TenantAdmin is demoted first; a guardian keeps Parent and the login', async () => {
    const admin = setup({ globalRole: 'TenantAdmin' });
    await admin.svc.repair(STAFF, system, {}, NOW);
    expect(admin.calls).toEqual(['role:TenantUser', 'sessions', 'status:inactive']);

    const parent = setup({ parent: true });
    await parent.svc.repair(STAFF, system, {}, NOW);
    expect(parent.calls).toEqual(['sessions']);
    expect(parent.role()).toMatchObject({ isActive: true, roles: ['Parent'] });
    expect(parent.user().status).toBe('active');
  });

  it('a second run is safe: nothing left to end, the login stays disabled', async () => {
    const s = setup();
    await s.svc.repair(STAFF, system, {}, NOW);
    const r = await s.svc.repair(STAFF, system, {}, NOW);
    expect(r.plan.effects.map((e) => e.kind)).toEqual(['end_sessions', 'disable_login']);
    expect(s.endAssignment).toHaveBeenCalledTimes(1);
    expect(s.user().status).toBe('inactive');
    expect(s.like(`STAFF#${STAFF}#EMPHIST#`)).toHaveLength(2);
  });

  it.each(['active', 'on_leave', 'suspended'])('%s staff are refused with 409 STAFF_EMPLOYMENT_NOT_ENDED, nothing written', async (status) => {
    const s = setup({ status });
    const before = new Map(s.table.rows);
    const err = await s.svc.repair(STAFF, system, {}, NOW).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'STAFF_EMPLOYMENT_NOT_ENDED' });
    expect(s.table.rows).toEqual(before);
  });

  it('a rehire between load and write loses the status condition: 409, no history or repair audit row', async () => {
    const s = setup();
    s.endAssignment.mockImplementationOnce(async () => {
      s.table.rows.set(`${T}|STAFF#${STAFF}`, { ...s.staff(), employmentStatus: 'active' });
    });
    const err = await s.svc.repair(STAFF, system, {}, NOW).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'EMPLOYMENT_STATUS_CHANGED' });
    expect(s.like(`STAFF#${STAFF}#EMPHIST#`)).toHaveLength(0);
    expect(s.like('AUDIT#PEOPLE#').filter((a) => a.action === 'STAFF_LIFECYCLE_REPAIRED')).toHaveLength(0);
  });
});
