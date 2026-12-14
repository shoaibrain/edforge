/**
 * CORE-6.B08 (LC-02; POL-07 recommended default A) — DELETE /staff/:staffId
 * archives: only after employment ended (409 with the endpoint otherwise,
 * unless ?terminate=true runs the termination first), once, audited, and
 * nothing is removed. TenantAdmin only.
 */
import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { createAccessHarness, PERSONAS, roleTable } from '../../../../test/access-harness';
import { LifecycleTable } from './staff-lifecycle-table.fixture';
import { RoleSyncService } from '../roles/role-sync.service';
import { StaffLifecycleService } from './staff-lifecycle.service';
import { StaffController } from './staff.controller';
import { staffEntityToDto } from './staff.service';

const T = 'tenant-1';
const STAFF = 'staff-1';
const admin = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const NOW = new Date('2026-11-17T10:00:00Z');

function setup(employmentStatus = 'terminated') {
  const table = new LifecycleTable();
  table.rows.set(`${T}|STAFF#${STAFF}`, {
    tenantId: T, entityKey: `STAFF#${STAFF}`, entityType: 'STAFF', staffId: STAFF, firstName: 'Asha', lastSurname: 'Rai',
    employmentStatus, status: employmentStatus === 'active' ? 'active' : 'inactive', userId: 'u1', schoolAssignments: [], version: 1,
  });
  table.rows.set(`${T}|USER#u1`, { tenantId: T, entityKey: 'USER#u1', entityType: 'USER', userId: 'u1', globalRole: 'TenantUser', status: 'active' });
  table.rows.set(`${T}|USER#u1#ROLE#A`, { tenantId: T, entityKey: 'USER#u1#ROLE#A', entityType: 'ROLE_ASSIGNMENT', userId: 'u1', schoolId: 'A', role: 'Teacher', roles: ['Teacher'], isActive: employmentStatus === 'active', grants: [{ role: 'Teacher', source: 'staff', grantedBy: 'a', grantedAt: 't' }], version: 1 });
  const svc = new StaffLifecycleService(table as never, new RoleSyncService(table as never), { endAssignment: jest.fn().mockRejectedValue(new BadRequestException('none')) } as never, undefined, { publish: jest.fn().mockResolvedValue(undefined) } as never);
  const staff = () => table.rows.get(`${T}|STAFF#${STAFF}`)!;
  const audit = (action: string) => [...table.rows.values()].filter((r) => r.action === action);
  return { svc, table, staff, audit };
}

describe('staff archive (CORE-6.B08)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('an ended employment is archived once: archivedAt set, audited, nothing removed', async () => {
    const { svc, staff, audit, table } = setup('resigned');
    const archived = await svc.archive(STAFF, admin, {}, NOW);
    expect(archived).toMatchObject({ archivedAt: NOW.toISOString(), archivedBy: 'admin-1', employmentStatus: 'resigned', version: 2 });
    expect(staffEntityToDto(archived)).toMatchObject({ archivedAt: NOW.toISOString() });
    expect(audit('STAFF_ARCHIVED')).toEqual([expect.objectContaining({ target: { type: 'STAFF', id: STAFF }, subject: { staffId: STAFF, userId: 'u1' } })]);
    expect(table.rows.has(`${T}|STAFF#${STAFF}`)).toBe(true);
    const again = await svc.archive(STAFF, admin, {}, NOW).catch((e) => e);
    expect(again.getResponse()).toMatchObject({ code: 'STAFF_ALREADY_ARCHIVED' });
    expect(staff().version).toBe(2);
  });

  it.each(['active', 'on_leave', 'suspended'])('%s: 409 with the employment-status endpoint, nothing written', async (status) => {
    const { svc, staff, audit } = setup(status);
    const err = await svc.archive(STAFF, admin, {}, NOW).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'STAFF_EMPLOYMENT_NOT_ENDED', use: 'PATCH /staff/:staffId/employment-status' });
    expect(staff()).not.toHaveProperty('archivedAt');
    expect(audit('STAFF_ARCHIVED')).toHaveLength(0);
  });

  it('?terminate=true terminates today through the lifecycle command, then archives', async () => {
    const { svc, staff, table, audit } = setup('active');
    await svc.archive(STAFF, admin, { terminateFirst: true }, NOW);
    expect(staff()).toMatchObject({ employmentStatus: 'terminated', terminationDate: '2026-11-17', terminationReason: 'archived', archivedAt: NOW.toISOString() });
    expect(table.rows.get(`${T}|USER#u1#ROLE#A`)).toMatchObject({ isActive: false });
    expect(audit('STAFF_EMPLOYMENT_CHANGED')).toHaveLength(1);
    expect(audit('STAFF_ARCHIVED')).toHaveLength(1);
  });

  it('the controller passes ?terminate through and returns nothing', async () => {
    const lifecycle = { archive: jest.fn().mockResolvedValue({}) };
    const controller = new StaffController({} as never, {} as never, {} as never, lifecycle as never, {} as never, {} as never, {} as never, {} as never);
    await expect(controller.deleteStaff(STAFF, { tenantId: T, userId: 'admin-1', globalRole: 'TenantAdmin' } as never, { headers: {} } as never, 'true')).resolves.toBeUndefined();
    expect(lifecycle.archive).toHaveBeenCalledWith(STAFF, expect.objectContaining({ tenantId: T }), { terminateFirst: true, confirmOpenClasses: false });
  });

  it('role table: TenantAdmin only', async () => {
    const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
    const out = await roleTable(h, { controller: StaffController, handler: StaffController.prototype.deleteStaff, params: { staffId: STAFF } }, async () => undefined);
    expect(out).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' ? 'allow' : 403])));
  });
});
