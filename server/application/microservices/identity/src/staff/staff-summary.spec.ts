/**
 * CORE-7.B05 (UX-01, UX-05, UX-10) — `GET /staff/summary?schoolId=`: counts
 * over the school directory's population by employment status, employment
 * type and access status, every key present. TenantAdmin and the school's
 * Principal or VicePrincipal only; any other staff caller is 403
 * STAFF_SUMMARY_RESTRICTED, and portal accounts never pass StaffReadGuard.
 */
import { ForbiddenException } from '@nestjs/common';
import { staffRoleSchema, staffSummarySchema } from '@aibrains/shared-types';
import { createAccessHarness, PERSONAS, roleTable } from '../../../../test/access-harness';
import { StaffController } from './staff.controller';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import { staffSummary } from './staff-summary';
import { LeaveService } from '../leave/leave.service';

const SCHOOL = '33333333-3333-4333-8333-333333333333';

describe('staffSummary (CORE-7.B05)', () => {
  it('counts each staff member once per breakdown, every key present; access statuses only for people on staff (contract)', () => {
    const summary = staffSummary(SCHOOL, [
      ...Array.from({ length: 7 }, () => ({ employmentStatus: 'active', employmentType: 'full_time', accessStatus: 'active' as const })),
      { employmentStatus: 'terminated', employmentType: 'full_time', accessStatus: 'disabled' },
      { employmentStatus: 'terminated', employmentType: 'part_time', accessStatus: 'disabled' },
      { employmentStatus: 'resigned', employmentType: 'contract' },
      { employmentStatus: 'on_leave', employmentType: 'full_time', accessStatus: 'invited' },
      { employmentStatus: 'retired', employmentType: 'full_time', accessStatus: 'active' },
      { employmentStatus: 'suspended', employmentType: 'full_time', accessStatus: 'disabled' },
    ]);
    expect(staffSummarySchema.parse(summary)).toEqual({
      schoolId: SCHOOL,
      total: 13,
      byEmploymentStatus: { active: 7, on_leave: 1, suspended: 1, terminated: 2, retired: 1, resigned: 1 },
      byEmploymentType: { full_time: 11, part_time: 1, contract: 1, temporary: 0, volunteer: 0 },
      byAccessStatus: { none: 0, invited: 1, active: 7, disabled: 1 },
      byAccessStatusScope: 'on_staff',
      byRole: expect.any(Object),
      byDepartment: [{ departmentId: null, departmentName: null, active: 9, inactive: 4 }],
    });
  });

  it('someone who has left and still signs in is not counted as signing in', () => {
    const summary = staffSummary(SCHOOL, [
      { employmentStatus: 'resigned', accessStatus: 'active' },
      { employmentStatus: 'terminated' },
      { employmentStatus: 'active', accessStatus: 'invited' },
      { accessStatus: 'none' },
    ]);
    expect(summary.total).toBe(4);
    expect(summary.byAccessStatus).toEqual({ none: 1, invited: 1, active: 0, disabled: 0 });
  });

  it('an empty school is all zeros; an unknown value is not counted under any key', () => {
    const summary = staffSummary(SCHOOL, [{ employmentStatus: 'legacy-value', employmentType: undefined, accessStatus: 'none' }]);
    expect(summary.total).toBe(1);
    expect(Object.values(summary.byEmploymentStatus).reduce((a, b) => a + b, 0)).toBe(0);
    expect(staffSummary(SCHOOL, [])).toMatchObject({ total: 0, byAccessStatus: { none: 0, invited: 0, active: 0, disabled: 0 }, byAccessStatusScope: 'on_staff' });
  });
});

describe('staffSummary by role and department (#1550)', () => {
  const SCIENCE = '44444444-4444-4444-8444-444444444444';
  const ARTS = '55555555-5555-4555-8555-555555555555';
  const OFFICE = '66666666-6666-4666-8666-666666666666';
  const OTHER_SCHOOL = '77777777-7777-4777-8777-777777777777';

  it('every role is present with active and inactive zeros, and there is no department bucket for an empty school', () => {
    const summary = staffSummary(SCHOOL, []);
    expect(Object.keys(summary.byRole!).sort()).toEqual([...staffRoleSchema.options].sort());
    for (const counts of Object.values(summary.byRole!)) expect(counts).toEqual({ active: 0, inactive: 0 });
    expect(summary.byDepartment).toEqual([]);
    expect(staffSummarySchema.parse(summary)).toEqual(summary);
  });

  it('the role at this school wins over the staff member\'s own: assignment row, then the embedded assignment, then the top-level role', () => {
    const summary = staffSummary(SCHOOL, [
      { employmentStatus: 'active', role: 'support_staff', assignment: { role: 'teacher' } },
      {
        employmentStatus: 'active',
        role: 'admin_staff',
        schoolAssignments: [
          { schoolId: OTHER_SCHOOL, role: 'principal' },
          { schoolId: SCHOOL, role: 'librarian', endDate: '2026-01-31' },
          { schoolId: SCHOOL, role: 'teacher' },
        ],
      },
      { employmentStatus: 'active', role: 'support_staff', schoolAssignments: [{ schoolId: OTHER_SCHOOL, role: 'teacher' }] },
      { employmentStatus: 'on_leave', role: 'teacher' },
      { employmentStatus: 'active', role: 'janitor' },
    ]);
    expect(summary.byRole).toMatchObject({
      teacher: { active: 3, inactive: 0 },
      support_staff: { active: 1, inactive: 0 },
      admin_staff: { active: 0, inactive: 0 },
      librarian: { active: 0, inactive: 0 },
      principal: { active: 0, inactive: 0 },
    });
    const counted = Object.values(summary.byRole!).reduce((n, c) => n + c.active + c.inactive, 0);
    expect(counted).toBe(4);
  });

  it('active is on staff (as byAccessStatus counts it); terminated, resigned and retired are inactive', () => {
    const summary = staffSummary(SCHOOL, [
      { employmentStatus: 'active', role: 'teacher' },
      { employmentStatus: 'on_leave', role: 'teacher' },
      { employmentStatus: 'suspended', role: 'teacher' },
      { role: 'teacher' },
      { employmentStatus: 'terminated', role: 'teacher' },
      { employmentStatus: 'resigned', role: 'teacher' },
      { employmentStatus: 'retired', role: 'nurse' },
    ]);
    expect(summary.byRole!.teacher).toEqual({ active: 4, inactive: 2 });
    expect(summary.byRole!.nurse).toEqual({ active: 0, inactive: 1 });
  });

  it('departments at this school, with a null bucket for no department, sorted by name with the null bucket last', () => {
    const summary = staffSummary(SCHOOL, [
      { employmentStatus: 'active', departmentId: OFFICE, departmentName: 'Office', assignment: { role: 'teacher', departmentId: SCIENCE, departmentName: 'Science' } },
      { employmentStatus: 'resigned', assignment: { role: 'teacher', departmentId: SCIENCE, departmentName: 'Science' } },
      { employmentStatus: 'active', schoolAssignments: [{ schoolId: SCHOOL, role: 'teacher', departmentId: ARTS, departmentName: 'Arts' }] },
      { employmentStatus: 'active', departmentId: OFFICE, departmentName: 'Office', assignment: { role: 'admin_staff' } },
      { employmentStatus: 'active', assignment: { role: 'support_staff' } },
      { employmentStatus: 'terminated' },
    ]);
    expect(summary.byDepartment).toEqual([
      { departmentId: ARTS, departmentName: 'Arts', active: 1, inactive: 0 },
      { departmentId: OFFICE, departmentName: 'Office', active: 1, inactive: 0 },
      { departmentId: SCIENCE, departmentName: 'Science', active: 1, inactive: 1 },
      { departmentId: null, departmentName: null, active: 1, inactive: 1 },
    ]);
    expect(staffSummarySchema.parse(summary)).toEqual(summary);
  });

  it('a department without a name sorts after the named ones and before the null bucket', () => {
    const summary = staffSummary(SCHOOL, [
      { employmentStatus: 'active' },
      { employmentStatus: 'active', departmentId: OFFICE },
      { employmentStatus: 'active', departmentId: SCIENCE, departmentName: 'Science' },
    ]);
    expect(summary.byDepartment!.map((d) => [d.departmentId, d.departmentName])).toEqual([[SCIENCE, 'Science'], [OFFICE, null], [null, null]]);
  });
});

describe('GET /staff/summary (CORE-7.B05)', () => {
  function build(leadSchools: string[]) {
    const staffService = {
      schoolStaff: jest.fn().mockResolvedValue([
        { staff: { staffId: 'a', userId: 'u1', employmentStatus: 'active', employmentType: 'full_time' } },
        { staff: { staffId: 'b', employmentStatus: 'terminated', employmentType: 'contract' } },
      ]),
    };
    const readScope = { leadSchools: jest.fn().mockResolvedValue(new Set(leadSchools)) };
    const access = { withAccess: jest.fn(async (items: Array<{ userId?: string }>) => items.map((i) => ({ ...i, accessStatus: i.userId ? 'active' : 'none' }))) };
    const controller = new StaffController(staffService as never, {} as never, readScope as never, {} as never, {} as never, access as never, {} as never, {} as never);
    const call = (globalRole: string) =>
      controller.getStaffSummary({ schoolId: SCHOOL } as never, { tenantId: 't1', userId: 'caller', globalRole } as never, { headers: {} } as never);
    return { call, staffService, access };
  }

  it('TenantAdmin gets the school summary from the directory population, with access statuses', async () => {
    const { call, staffService } = build([]);
    await expect(call('TenantAdmin')).resolves.toMatchObject({
      total: 2, byEmploymentStatus: { active: 1, terminated: 1 }, byEmploymentType: { full_time: 1, contract: 1 }, byAccessStatus: { active: 1, none: 0 }, byAccessStatusScope: 'on_staff',
    });
    expect(staffService.schoolStaff).toHaveBeenCalledWith(SCHOOL, expect.objectContaining({ tenantId: 't1' }));
  });

  it('roles and departments come from the active assignment at the school that schoolStaff returns (#1550)', async () => {
    const { call, staffService } = build([]);
    staffService.schoolStaff.mockResolvedValue([
      { staff: { staffId: 'a', employmentStatus: 'active', role: 'support_staff' }, assignment: { role: 'teacher', departmentId: 'dept-1', departmentName: 'Science' } },
      { staff: { staffId: 'b', employmentStatus: 'retired', role: 'teacher' } },
    ]);
    const summary = await call('TenantAdmin');
    expect(summary.byRole).toMatchObject({ teacher: { active: 1, inactive: 1 }, support_staff: { active: 0, inactive: 0 } });
    expect(summary.byDepartment).toEqual([
      { departmentId: 'dept-1', departmentName: 'Science', active: 1, inactive: 0 },
      { departmentId: null, departmentName: null, active: 0, inactive: 1 },
    ]);
  });

  it('a Principal or VicePrincipal of the school gets it; one of another school, or any other staff, is 403', async () => {
    await expect(build([SCHOOL]).call('TenantUser')).resolves.toMatchObject({ total: 2 });
    for (const lead of [['another-school'], []]) {
      const { call, staffService } = build(lead);
      const err = await call('TenantUser').catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err.getResponse()).toMatchObject({ code: 'STAFF_SUMMARY_RESTRICTED' });
      expect(staffService.schoolStaff).not.toHaveBeenCalled();
    }
  });

  it('role table (guard): portal accounts never reach the handler', async () => {
    const ref: { table?: any } = {};
    const h = createAccessHarness({
      service: 'identity',
      includeClassGuards: true,
      guards: new Map<any, any>([[StaffReadGuard, () => ({ canActivate: (c: any) => new StaffReadGuard(ref.table).canActivate(c) })]]),
    });
    ref.table = h.table;
    const table = await roleTable(h, { controller: StaffController, handler: StaffController.prototype.getStaffSummary, query: { schoolId: SCHOOL } } as never, async () => undefined);
    for (const p of PERSONAS) {
      if (/Parent|Student/.test(p)) expect([p, table[p]]).toEqual([p, 403]);
    }
    expect(table.TenantAdmin).toBe('allow');
  });
});

describe('GET /staff/summary leaveWaiting', () => {
  const context = { tenantId: 't1', userId: 'caller', jwtToken: '' };

  function build(roles: { lead?: string[]; principal?: string[] }, waiting: () => Promise<number | undefined>) {
    const staffService = { schoolStaff: jest.fn().mockResolvedValue([]) };
    const readScope = {
      leadSchools: jest.fn().mockResolvedValue(new Set(roles.lead ?? [])),
      principalSchools: jest.fn().mockResolvedValue(new Set(roles.principal ?? [])),
    };
    const access = { withAccess: jest.fn().mockResolvedValue([]) };
    const leave = { schoolLeaveWaiting: jest.fn(waiting) };
    const controller = new StaffController(staffService as never, {} as never, readScope as never, {} as never, {} as never, access as never, {} as never, {} as never, undefined, leave as never);
    const call = (globalRole: string) =>
      controller.getStaffSummary({ schoolId: SCHOOL } as never, { ...context, globalRole } as never, { headers: {} } as never);
    return { call, leave };
  }

  it('TenantAdmin and the school\'s Principal get the count, a real zero included', async () => {
    await expect(build({}, async () => 3).call('TenantAdmin')).resolves.toMatchObject({ leaveWaiting: 3 });
    const principal = await build({ lead: [SCHOOL], principal: [SCHOOL] }, async () => 0).call('TenantUser');
    expect(principal.leaveWaiting).toBe(0);
    expect(staffSummarySchema.parse(principal)).toEqual(principal);
  });

  it('a VicePrincipal, also one who is Principal elsewhere, gets no count and it is not read', async () => {
    for (const principal of [[], ['another-school']]) {
      const { call, leave } = build({ lead: [SCHOOL], principal }, async () => 3);
      expect(await call('TenantUser')).not.toHaveProperty('leaveWaiting');
      expect(leave.schoolLeaveWaiting).not.toHaveBeenCalled();
    }
  });

  it('anyone else is refused before any leave is read', async () => {
    const { call, leave } = build({}, async () => 3);
    await expect(call('TenantUser')).rejects.toBeInstanceOf(ForbiddenException);
    expect(leave.schoolLeaveWaiting).not.toHaveBeenCalled();
  });

  it('a failed or cut-short read leaves the field out and keeps the summary', async () => {
    for (const waiting of [async () => { throw new Error('down'); }, async () => undefined]) {
      const summary = await build({}, waiting).call('TenantAdmin');
      expect(summary).toMatchObject({ total: 0 });
      expect(summary).not.toHaveProperty('leaveWaiting');
    }
  });

  function leaveService(pages: number) {
    let page = 0;
    const db = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue({ regional: { defaultTimezone: 'Asia/Kathmandu' } }),
      queryGSI: jest.fn(async () => {
        page += 1;
        const row = { tenantId: 't1', staffName: 'A', startDate: '2026-12-25', status: 'pending' };
        return { items: [row, row], lastEvaluatedKey: page < pages ? Buffer.from('{"k":1}').toString('base64') : undefined };
      }),
    };
    return { service: new LeaveService(db as never, {} as never), db };
  }

  it('counts every page, from the school\'s today to 90 days on', async () => {
    const { service, db } = leaveService(3);
    await expect(service.schoolLeaveWaiting(SCHOOL, context as never, new Date('2026-12-24T20:00:00Z'))).resolves.toBe(6);
    expect(db.queryGSI).toHaveBeenCalledTimes(3);
    const [, , , sortKey, , , values] = db.queryGSI.mock.calls[0] as unknown[];
    expect(sortKey).toContain('2027-03-25');
    expect(values).toMatchObject({ ':from': '2026-12-25', ':to': '2027-03-25', ':status': 'pending' });
  });

  it('gives no part count when the page cap is hit', async () => {
    await expect(leaveService(11).service.schoolLeaveWaiting(SCHOOL, context as never)).resolves.toBeUndefined();
  });
});
