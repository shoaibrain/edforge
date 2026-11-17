/**
 * CORE-2.B09 (SEC-17): school-wide academic aggregates under flag
 * `academicAggregatesStaffOnly`, through the real guard chain over identity's
 * real role logic; and the dashboard overview cache key carries the caller's
 * scope.
 */
import { createAccessHarness, PERSONAS, roleTable, SCHOOL, type Persona } from '../../../../../test/access-harness';
import { AcademicAggregatesStaffOnlyGuard } from './academic-aggregates-staff-only.guard';
import { DashboardController } from '../../dashboard/dashboard.controller';
import { DashboardService } from '../../dashboard/dashboard.service';
import { AttendanceController } from '../../attendance/attendance.controller';

const noop = async () => undefined;
const harness = () =>
  createAccessHarness({
    service: 'academics',
    guards: new Map([[AcademicAggregatesStaffOnlyGuard, (_r, identity) => new AcademicAggregatesStaffOnlyGuard(identity)]]),
  });
const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { academicAggregatesStaffOnly: mode } });
};

const q = { schoolId: SCHOOL };
const ROUTES = [
  ['GET /academics/dashboard/overview', DashboardController, DashboardController.prototype.getOverview],
  ['GET /academics/attendance/overview', AttendanceController, AttendanceController.prototype.getAttendanceOverview],
  ['GET /academics/attendance/trend', AttendanceController, AttendanceController.prototype.getAttendanceTrend],
  ['GET /academics/attendance/alerts', AttendanceController, AttendanceController.prototype.getAttendanceAlerts],
] as const;

const STAFF = new Set<Persona>(['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Staff', 'Counselor', 'Nurse']);

let write: jest.SpyInstance;
beforeEach(() => {
  write = jest.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
});
afterEach(() => {
  write.mockRestore();
  withFlag(undefined);
});

describe('academic aggregates role table (CORE-2.B09)', () => {
  it.each(ROUTES)('%s — enforce: staff keep today\'s result; Parent, Student and roleless callers 403', async (_n, controller, handler) => {
    withFlag('off');
    const today = await roleTable(harness(), { controller, handler, query: q }, noop);
    withFlag('enforce');
    const out = await roleTable(harness(), { controller, handler, query: q }, noop);
    for (const p of PERSONAS) {
      // InactiveRole/ExpiredRole still resolve a role until revokedRoleNoScope
      // (CORE-2.B08) is enforced; that is SEC-09, not this flag.
      if (p === 'InactiveRole' || p === 'ExpiredRole') continue;
      expect([p, out[p]]).toEqual([p, STAFF.has(p) ? today[p] : 403]);
    }
  });

  it('dashboard overview, off and warn: Parent and Student read it (today, SEC-17)', async () => {
    for (const mode of [undefined, 'off', 'warn']) {
      withFlag(mode);
      const out = await roleTable(harness(), { controller: DashboardController, handler: DashboardController.prototype.getOverview, query: q }, noop, ['Parent', 'Student']);
      expect(out).toEqual({ Parent: 'allow', Student: 'allow' });
    }
  });

  it('enforce refusal carries ACADEMIC_AGGREGATES_STAFF_ONLY', async () => {
    withFlag('enforce');
    const h = harness();
    const res = await h.call(await h.persona('Parent'), { controller: DashboardController, handler: DashboardController.prototype.getOverview, query: q }, noop);
    expect(res).toEqual({ allowed: false, status: 403, code: 'ACADEMIC_AGGREGATES_STAFF_ONLY' });
  });
});

describe('dashboard overview cache key carries the caller\'s scope (CORE-2.B09)', () => {
  function service(scopeByUser: Record<string, { type: string }>) {
    const dataScope = {
      resolveScope: jest.fn(async (userId: string) => ({ schoolId: SCHOOL, ...scopeByUser[userId] })),
      isSectionInScope: () => true,
      filterByStudentScope: (_s: unknown, items: unknown[]) => items,
    };
    const svc = new DashboardService({} as never, dataScope as never);
    return svc as unknown as { scopeCacheKey(schoolId: string, ctx: unknown): Promise<string> };
  }

  it('school-scope callers share an entry; a section-scoped Teacher gets their own', async () => {
    const svc = service({ principal: { type: 'school' }, teacher: { type: 'section' } });
    const ctx = (userId: string) => ({ userId, tenantId: 't', email: '', role: 'TenantUser', jwtToken: 'j' });
    expect(await svc.scopeCacheKey(SCHOOL, ctx('principal'))).toBe('school');
    expect(await svc.scopeCacheKey(SCHOOL, ctx('teacher'))).toBe('user:teacher');
    expect(await svc.scopeCacheKey(SCHOOL, { ...ctx('admin'), role: 'TenantAdmin' })).toBe('school');
  });
});
