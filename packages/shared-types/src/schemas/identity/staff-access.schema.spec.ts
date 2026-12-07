import { staffResponseSchema, staffRoleSchema } from './staff.schema';
import { createStaffAccountSchema, staffAccountResultSchema, staffSummaryQuerySchema, staffSummarySchema } from './staff-access.schema';

const SCHOOL = '22222222-2222-4222-8222-222222222222';
const zeros = <K extends string>(keys: K[]) => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

describe('staff access schemas (CORE-7.B00)', () => {
  it('a summary carries every key of each breakdown', () => {
    const summary = {
      schoolId: SCHOOL,
      total: 11,
      byEmploymentStatus: { ...zeros(['active', 'on_leave', 'suspended', 'terminated', 'retired', 'resigned']), active: 7, terminated: 4 },
      byEmploymentType: { ...zeros(['full_time', 'part_time', 'contract', 'temporary', 'volunteer']), full_time: 11 },
      byAccessStatus: { none: 3, invited: 2, active: 4, disabled: 2 },
    };
    expect(staffSummarySchema.parse(summary)).toEqual(summary);
    const missing = Object.fromEntries(Object.entries(summary.byEmploymentStatus).filter(([k]) => k !== 'resigned'));
    expect(staffSummarySchema.safeParse({ ...summary, byEmploymentStatus: missing }).success).toBe(false);
    expect(staffSummarySchema.safeParse({ ...summary, total: -1 }).success).toBe(false);
  });

  it('byRole and byDepartment are optional; byRole carries every role, byDepartment allows a null department (#1550)', () => {
    const summary = {
      schoolId: SCHOOL,
      total: 3,
      byEmploymentStatus: { ...zeros(['active', 'on_leave', 'suspended', 'terminated', 'retired', 'resigned']), active: 2, retired: 1 },
      byEmploymentType: { ...zeros(['full_time', 'part_time', 'contract', 'temporary', 'volunteer']), full_time: 3 },
      byAccessStatus: { none: 2, invited: 0, active: 0, disabled: 0 },
    };
    expect(staffSummarySchema.parse(summary)).toEqual(summary);

    const split = { active: 0, inactive: 0 };
    const byRole = Object.fromEntries(staffRoleSchema.options.map((r) => [r, split]));
    const byDepartment = [
      { departmentId: SCHOOL, departmentName: 'Science', active: 2, inactive: 0 },
      { departmentId: null, departmentName: null, active: 0, inactive: 1 },
    ];
    const full = { ...summary, byRole: { ...byRole, teacher: { active: 2, inactive: 1 } }, byDepartment };
    expect(staffSummarySchema.parse(full)).toEqual(full);

    const missingTeacher = Object.fromEntries(Object.entries(full.byRole).filter(([r]) => r !== 'teacher'));
    expect(staffSummarySchema.safeParse({ ...full, byRole: missingTeacher }).success).toBe(false);
    expect(staffSummarySchema.safeParse({ ...full, byRole: { ...full.byRole, nurse: { active: 1 } } }).success).toBe(false);
    expect(staffSummarySchema.safeParse({ ...full, byDepartment: [{ ...byDepartment[0], inactive: -1 }] }).success).toBe(false);
  });

  it('the summary needs a school', () => {
    expect(staffSummaryQuerySchema.safeParse({}).success).toBe(false);
    expect(staffSummaryQuerySchema.parse({ schoolId: SCHOOL })).toEqual({ schoolId: SCHOOL });
  });

  it('the account request takes an optional temporary password and nothing else', () => {
    expect(createStaffAccountSchema.parse({})).toEqual({});
    expect(createStaffAccountSchema.parse({ temporaryPassword: 'Temp-pass-1' })).toEqual({ temporaryPassword: 'Temp-pass-1' });
    expect(createStaffAccountSchema.safeParse({ globalRole: 'TenantAdmin' }).success).toBe(false);
    expect(createStaffAccountSchema.safeParse({ temporaryPassword: 'short' }).success).toBe(false);
  });

  it('the account result says whether the login was created or linked', () => {
    const result = { staffId: SCHOOL, userId: SCHOOL, outcome: 'linked', accessStatus: 'active' };
    expect(staffAccountResultSchema.parse(result)).toEqual(result);
    expect(staffAccountResultSchema.safeParse({ ...result, outcome: 'reused' }).success).toBe(false);
  });

  it('accessStatus on the staff response is optional and one of four values', () => {
    const shape = staffResponseSchema.shape.accessStatus;
    expect(shape.safeParse(undefined).success).toBe(true);
    for (const v of ['none', 'invited', 'active', 'disabled']) expect(shape.safeParse(v).success).toBe(true);
    expect(shape.safeParse('pending').success).toBe(false);
  });
});
