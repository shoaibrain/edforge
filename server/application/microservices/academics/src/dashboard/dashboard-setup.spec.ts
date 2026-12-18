/**
 * First-day setup steps on the dashboard overview (include=setup, #1859):
 * what a new school has done, read from what it already has.
 */
import { Logger } from '@nestjs/common';
import { staffRoleSchema } from '@aibrains/shared-types';
import { DashboardService } from './dashboard.service';

const SCHOOL = 'school-1';
const YEAR = { yearId: 'ay-1', schoolId: SCHOOL, name: '2083', startDate: '2026-04-14', endDate: '2027-04-13', status: 'active', isCurrent: true };
const SCHOOL_ROW = { schoolId: SCHOOL, name: 'Scoggins', address: { city: 'X' }, phone: '9800000000', enabledGradeLevels: ['1', '2'] };
const DAY = (recorded: number) => ({ date: '2026-12-01', schoolId: SCHOOL, totalStudents: 5, totalRecorded: recorded, present: recorded, absent: 0, late: 0, excused: 0, halfDay: 0 });

let day = 0;
const nextDate = () => `2026-11-${String(++day).padStart(2, '0')}`;
const admin = () => ({ tenantId: 't', userId: 'admin', jwtToken: 'j', role: 'TenantAdmin' }) as never;

function make(o: {
  school?: unknown; years?: unknown; staff?: unknown; fees?: unknown; trend?: unknown;
  enrolled?: number; sections?: number; recordedToday?: number; scope?: string;
} = {}) {
  const reject = (v: unknown) => (v instanceof Error ? jest.fn().mockRejectedValue(v) : jest.fn().mockResolvedValue(v));
  const ddb = { getClient: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items: [] }) };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: o.scope ?? 'school', schoolId: SCHOOL, sectionIds: [] }), isSectionInScope: () => true };
  const identity = {
    getSchool: reject('school' in o ? o.school : SCHOOL_ROW),
    getAcademicYears: reject('years' in o ? o.years : [YEAR]),
    getSchoolStaff: reject('staff' in o ? o.staff : { items: [{ staffId: 's1' }], hasMore: false }),
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    checkPermission: jest.fn().mockResolvedValue({ allowed: true }),
  };
  const attendance = { getAttendanceTrend: reject('trend' in o ? o.trend : [DAY(0), DAY(3)]), getAttendanceAlerts: jest.fn() };
  const http = { get: reject('fees' in o ? o.fees : { data: { items: [{ feeStructureId: 'f' }], hasMore: false } }) };
  const svc = new DashboardService(ddb as never, dataScope as never, identity as never, attendance as never, undefined, http as never);
  const s = svc as unknown as Record<string, jest.Mock>;
  jest.spyOn(s, 'queryEnrollmentSummary' as never).mockResolvedValue({ totalEnrolled: o.enrolled ?? 40, byGradeLevel: {}, byStatus: {}, recentEnrollments: 0, recentWithdrawals: 0 } as never);
  jest.spyOn(s, 'queryActiveSectionsCount' as never).mockResolvedValue((o.sections ?? 4) as never);
  jest.spyOn(s, 'queryAttendanceSummary' as never).mockResolvedValue((o.recordedToday === undefined ? null : { totalRecorded: o.recordedToday }) as never);
  return { svc, identity, attendance, http };
}

const steps = (out: { setup?: { steps: Array<{ key: string; done: boolean | null }> } }) =>
  Object.fromEntries(out.setup!.steps.map((s) => [s.key, s.done]));

describe('dashboard overview include=setup', () => {
  beforeEach(() => { for (const l of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('a school that has done everything: every step done, in order, and complete', async () => {
    const { svc, http, identity } = make();
    const out = await svc.getOverview(SCHOOL, '', nextDate(), admin(), new Set(['setup']));
    expect(out.setup!.steps.map((s) => s.key)).toEqual(['schoolProfile', 'gradeLevels', 'academicYear', 'sections', 'staff', 'students', 'fees', 'attendance']);
    expect(out.setup).toMatchObject({ doneCount: 8, complete: true });
    expect(out.setup!.steps.every((s) => s.done === true)).toBe(true);
    expect(http.get.mock.calls[0][0]).toMatch(/\/finance\/schools\/school-1\/fee-structures\?academicYear=2083&isActive=true&limit=50$/);
    expect(identity.getSchoolStaff).toHaveBeenCalledWith(SCHOOL, expect.anything(), { role: 'teacher', limit: 50 });
    // Identity filters on its stored role exactly, so the value must be one of its roles.
    expect(staffRoleSchema.options).toContain(identity.getSchoolStaff.mock.calls[0][2].role);
    expect(out).not.toHaveProperty('attendanceTrend');
  });

  it('a new school: nothing done yet is false, not unknown', async () => {
    const { svc, http } = make({
      school: { schoolId: SCHOOL, name: 'New', enabledGradeLevels: [] }, years: [], staff: { items: [], hasMore: false },
      trend: [DAY(0)], enrolled: 0, sections: 0,
    });
    const out = await svc.getOverview(SCHOOL, '', nextDate(), admin(), new Set(['setup']));
    expect(steps(out)).toEqual({ schoolProfile: false, gradeLevels: false, academicYear: false, sections: false, staff: false, students: false, fees: false, attendance: false });
    expect(out.setup).toMatchObject({ doneCount: 0, complete: false });
    expect(http.get).not.toHaveBeenCalled();
  });

  it('a failed or cut-short read is unknown (null), never false, and the school is not complete', async () => {
    const { svc } = make({
      school: new Error('identity down'), years: new Error('identity down'), staff: { items: [], hasMore: true }, trend: new Error('x'),
    });
    const out = await svc.getOverview(SCHOOL, '', nextDate(), admin(), new Set(['setup']));
    expect(steps(out)).toMatchObject({ schoolProfile: null, gradeLevels: null, academicYear: null, staff: null, fees: null, attendance: null });
    expect(out.setup!.complete).toBe(false);
  });

  it('fees: a finance failure or an empty page with more to read is unknown; none for the year is false', async () => {
    for (const [fees, want] of [
      [new Error('finance down'), null],
      [{ data: { items: [], hasMore: true } }, null],
      [{ data: {} }, null],
      [{ data: { items: [], hasMore: false } }, false],
    ] as const) {
      const { svc } = make({ fees });
      expect(steps(await svc.getOverview(SCHOOL, '', nextDate(), admin(), new Set(['setup']))).fees).toBe(want);
    }
  });

  it('attendance marked today counts even when the 30-day read fails', async () => {
    const { svc } = make({ recordedToday: 12, trend: new Error('x') });
    expect(steps(await svc.getOverview(SCHOOL, '', nextDate(), admin(), new Set(['setup']))).attendance).toBe(true);
  });

  it('school profile needs a name, an address and a phone (own or contact)', async () => {
    const viaContact = make({ school: { ...SCHOOL_ROW, phone: undefined, contactInfo: { primaryPhone: '9811111111' } } });
    expect(steps(await viaContact.svc.getOverview(SCHOOL, '', nextDate(), admin(), new Set(['setup']))).schoolProfile).toBe(true);
    const noAddress = make({ school: { ...SCHOOL_ROW, address: undefined } });
    expect(steps(await noAddress.svc.getOverview(SCHOOL, '', nextDate(), admin(), new Set(['setup']))).schoolProfile).toBe(false);
  });

  it('refuses a caller whose scope is narrower than the school with 403', async () => {
    const { svc, identity } = make({ scope: 'section' });
    const teacher = { tenantId: 't', userId: 'teacher', jwtToken: 'j', role: 'TenantUser' } as never;
    await expect(svc.getOverview(SCHOOL, '', nextDate(), teacher, new Set(['setup']))).rejects.toMatchObject({ status: 403 });
    expect(identity.getSchool).not.toHaveBeenCalled();
  });

  it('setup alone checks no attendance:view permission; trend still does', async () => {
    const { svc, identity } = make();
    const principal = { tenantId: 't', userId: 'principal', jwtToken: 'j', role: 'TenantUser' } as never;
    await svc.getOverview(SCHOOL, '', nextDate(), principal, new Set(['setup']));
    expect(identity.checkPermission).not.toHaveBeenCalled();
    await svc.getOverview(SCHOOL, '', nextDate(), principal, new Set(['setup', 'trend']));
    expect(identity.checkPermission).toHaveBeenCalledWith('principal', 'attendance', 'view', SCHOOL, expect.anything());
  });
});
