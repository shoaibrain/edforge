/**
 * CORE-2.B09 (SEC-17): school-wide academic aggregates, through the real
 * guard chain over identity's real role logic; and the dashboard overview
 * cache key carries the caller's scope.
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
/** The same chain with this guard passing everything: what the route's own permission allows. */
const baseline = () =>
  createAccessHarness({
    service: 'academics',
    guards: new Map([[AcademicAggregatesStaffOnlyGuard, () => ({ canActivate: async () => true })]]),
  });

const q = { schoolId: SCHOOL };
const ROUTES = [
  ['GET /academics/dashboard/overview', DashboardController, DashboardController.prototype.getOverview],
  ['GET /academics/attendance/overview', AttendanceController, AttendanceController.prototype.getAttendanceOverview],
  ['GET /academics/attendance/trend', AttendanceController, AttendanceController.prototype.getAttendanceTrend],
  ['GET /academics/attendance/alerts', AttendanceController, AttendanceController.prototype.getAttendanceAlerts],
  ['GET /academics/attendance/chronic', AttendanceController, AttendanceController.prototype.getChronicAbsence],
] as const;

const STAFF = new Set<Persona>(['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Staff', 'Counselor', 'Nurse']);

describe('academic aggregates role table (CORE-2.B09)', () => {
  it.each(ROUTES)('%s — staff get what they get without the guard; everyone else 403', async (_n, controller, handler) => {
    const withoutGuard = await roleTable(baseline(), { controller, handler, query: q }, noop);
    const out = await roleTable(harness(), { controller, handler, query: q }, noop);
    for (const p of PERSONAS) expect([p, out[p]]).toEqual([p, STAFF.has(p) ? withoutGuard[p] : 403]);
  });

  it('a Parent or Student refusal carries ACADEMIC_AGGREGATES_STAFF_ONLY', async () => {
    const h = harness();
    for (const p of ['Parent', 'Student'] as const) {
      const res = await h.call(await h.persona(p), { controller: DashboardController, handler: DashboardController.prototype.getOverview, query: q }, noop);
      expect(res).toEqual({ allowed: false, status: 403, code: 'ACADEMIC_AGGREGATES_STAFF_ONLY' });
    }
  });

  it('dashboard overview: every staff role passes', async () => {
    const out = await roleTable(harness(), { controller: DashboardController, handler: DashboardController.prototype.getOverview, query: q }, noop, [...STAFF]);
    expect(out).toEqual(Object.fromEntries([...STAFF].map((p) => [p, 'allow'])));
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
