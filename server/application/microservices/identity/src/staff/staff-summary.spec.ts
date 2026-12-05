/**
 * CORE-7.B05 (UX-01, UX-05, UX-10) — `GET /staff/summary?schoolId=`: counts
 * over the school directory's population by employment status, employment
 * type and access status, every key present. TenantAdmin and the school's
 * Principal or VicePrincipal only; any other staff caller is 403
 * STAFF_SUMMARY_RESTRICTED, and portal accounts never pass StaffReadGuard.
 */
import { ForbiddenException } from '@nestjs/common';
import { staffSummarySchema } from '@aibrains/shared-types';
import { createAccessHarness, PERSONAS, roleTable } from '../../../../test/access-harness';
import { StaffController } from './staff.controller';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import { staffSummary } from './staff-summary';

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
    const controller = new StaffController(staffService as never, {} as never, readScope as never, {} as never, {} as never, access as never);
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
