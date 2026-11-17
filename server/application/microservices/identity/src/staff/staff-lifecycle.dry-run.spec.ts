/**
 * CORE-6.B02 — `PATCH /staff/:staffId/employment-status?dryRun=true` returns
 * the effect plan and writes nothing: the open assignments (STAFF_ASSIGNMENT
 * rows, and legacy embedded ones at schools without a row), the linked
 * user's live grants, account effects deferred while `lifecycleRevoke` is
 * off, and 409 for a transition the table refuses. TenantAdmin only.
 */
import { ConflictException } from '@nestjs/common';
import { createAccessHarness, PERSONAS, roleTable } from '../../../../test/access-harness';
import { StaffController } from './staff.controller';
import { StaffLifecycleService } from './staff-lifecycle.service';

const T = 'tenant-1';
const STAFF = 'staff-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

function table(over: Record<string, unknown> = {}) {
  const rows: Record<string, Record<string, unknown>> = {
    [`STAFF#${STAFF}`]: {
      staffId: STAFF, employmentStatus: 'active', userId: 'u1',
      schoolAssignments: [{ schoolId: 'A', role: 'teacher' }, { schoolId: 'C', role: 'staff', endDate: '2026-01-01' }, { schoolId: 'D', role: 'nurse' }],
      ...over,
    },
    'USER#u1': { userId: 'u1', globalRole: 'TenantUser' },
  };
  const lists: Record<string, unknown[]> = {
    [`STAFF#${STAFF}#ASSIGN#`]: [
      { assignmentId: 'as-1', schoolId: 'A', role: 'Teacher', assignmentStatus: 'active' },
      { assignmentId: 'as-2', schoolId: 'B', role: 'Counselor', assignmentStatus: 'ended', endDate: '2026-05-01' },
    ],
    'USER#u1#ROLE#': [
      { userId: 'u1', schoolId: 'A', role: 'Teacher', roles: ['Teacher', 'Parent'], isActive: true,
        grants: [{ role: 'Teacher', source: 'staff' }, { role: 'Parent', source: 'guardian', sourceId: 'child-1' }] },
      { userId: 'u1', schoolId: 'D', role: 'Nurse', isActive: true },
      { userId: 'u1', schoolId: 'E', role: 'Teacher', isActive: false },
      { userId: 'u1', schoolId: 'F', role: 'Teacher', isActive: true, expiresAt: '2020-01-01T00:00:00.000Z' },
    ],
  };
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: lists[prefix] ?? [], hasMore: false })),
    putItem: jest.fn(), updateItem: jest.fn(), transactWrite: jest.fn(),
  };
  return { ddb, svc: new StaffLifecycleService(ddb as never, {} as never, {} as never, {} as never, {} as never) };
}

const dto = (employmentStatus: string, effectiveDate = '2026-11-17') => ({ employmentStatus, effectiveDate }) as never;
const NOW = new Date('2026-11-17T10:00:00Z');

describe('staff lifecycle dry run (CORE-6.B02)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('terminate: open assignments (the row, and the legacy one with no row), staff grants removed, Parent kept; account effects deferred while lifecycleRevoke is off', async () => {
    const { svc, ddb } = table();
    const plan = await svc.plan(STAFF, dto('terminated'), ctx, NOW);
    expect(plan).toEqual({
      staffId: STAFF, from: 'active', to: 'terminated', effectiveDate: '2026-11-17', scheduled: false,
      effects: [
        { kind: 'end_assignment', schoolId: 'A', role: 'Teacher', endDate: '2026-11-17' },
        { kind: 'end_assignment', schoolId: 'D', role: 'nurse', endDate: '2026-11-17' },
        { kind: 'remove_staff_grant', schoolId: 'A', role: 'Teacher' },
        { kind: 'remove_staff_grant', schoolId: 'D', role: 'Nurse' },
        { kind: 'keep_grant', schoolId: 'A', role: 'Parent', source: 'guardian' },
        { kind: 'end_sessions', deferred: true },
      ],
    });
    expect(ddb.putItem).not.toHaveBeenCalled();
    expect(ddb.updateItem).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('with lifecycleRevoke on, account effects are not deferred', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { lifecycleRevoke: 'on' } });
    const plan = await table().svc.plan(STAFF, dto('suspended'), ctx, NOW);
    expect(plan.effects).toEqual([{ kind: 'end_sessions' }, { kind: 'disable_login' }]);
  });

  it('a future date is scheduled; a staff member without a login gets assignment effects only', async () => {
    expect((await table().svc.plan(STAFF, dto('resigned', '2026-12-31'), ctx, NOW)).scheduled).toBe(true);
    const plan = await table({ userId: undefined }).svc.plan(STAFF, dto('terminated'), ctx, NOW);
    expect(plan.effects.map((e) => e.kind)).toEqual(['end_assignment', 'end_assignment']);
  });

  it('an unchanged or refused transition is 409 with the allowed statuses; an unknown staff member is 404', async () => {
    const same = await table().svc.plan(STAFF, dto('active'), ctx, NOW).catch((e) => e);
    expect(same).toBeInstanceOf(ConflictException);
    expect(same.getResponse()).toMatchObject({ code: 'EMPLOYMENT_STATUS_UNCHANGED' });
    const refused = await table({ employmentStatus: 'terminated' }).svc.plan(STAFF, dto('suspended'), ctx, NOW).catch((e) => e);
    expect(refused.getResponse()).toMatchObject({ code: 'INVALID_EMPLOYMENT_TRANSITION', allowed: ['active'] });
    await expect(table().svc.plan('nobody', dto('terminated'), ctx, NOW)).rejects.toMatchObject({ status: 404 });
  });

  it('the controller returns the plan for dryRun=true and never calls the status write', async () => {
    const { svc } = table();
    const staffService = { updateEmploymentStatus: jest.fn() };
    const controller = new StaffController(staffService as never, {} as never, {} as never, svc, {} as never, {} as never);
    const out = await controller.updateEmploymentStatus(STAFF, dto('terminated'), { tenantId: T, userId: 'admin-1', globalRole: 'TenantAdmin' } as never, { headers: {} } as never, 'true');
    expect(out).toMatchObject({ outcome: 'planned', plan: { to: 'terminated' } });
    expect(staffService.updateEmploymentStatus).not.toHaveBeenCalled();
  });

  it('role table: TenantAdmin only', async () => {
    const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
    const out = await roleTable(h, { controller: StaffController, handler: StaffController.prototype.updateEmploymentStatus, params: { staffId: STAFF }, query: { dryRun: 'true' } }, async () => undefined);
    expect(out).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' ? 'allow' : 403])));
  });
});
