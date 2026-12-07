/**
 * Home's attendance trend and at-risk count, folded into the dashboard
 * overview as opt-in includes (#873 /home).
 */
import { Logger } from '@nestjs/common';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';

const SCHOOL = 'school-1';
const AY = 'ay-1';
const TREND = [{ date: '2026-12-06', schoolId: SCHOOL, totalStudents: 2, present: 2, absent: 0, late: 0, excused: 0, halfDay: 0, attendanceRate: 100 }];
const BASE_KEYS = ['schoolId', 'academicYearId', 'date', 'enrollment', 'activeSectionsCount', 'attendance', '_cached'];

let n = 0;
const ctx = (over: Record<string, unknown> = {}) => ({ tenantId: 't', userId: `user-${++n}`, jwtToken: 'j', role: 'TenantUser', ...over }) as never;

function make(opts: { allowed?: boolean; alerts?: unknown; trend?: jest.Mock } = {}) {
  const ddb = { getClient: jest.fn().mockResolvedValue({}), getTableName: () => 'table', queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }) };
  // Section scope keys the overview cache by caller, so each test's caller has its own entries.
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue({ type: 'section', schoolId: SCHOOL, sectionIds: [] }),
    isSectionInScope: () => true,
    filterByStudentScope: (_s: unknown, items: unknown[]) => items,
  };
  const identity = {
    checkPermission: jest.fn().mockResolvedValue({ allowed: opts.allowed ?? true }),
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
  };
  const attendance = {
    getAttendanceTrend: opts.trend ?? jest.fn().mockResolvedValue(TREND),
    getAttendanceAlerts: jest.fn().mockResolvedValue(opts.alerts ?? { alerts: [{ studentId: 's' }], totalAtRiskCount: 7, hasMore: true }),
  };
  const svc = new DashboardService(ddb as never, dataScope as never, identity as never, attendance as never);
  return { svc, identity, attendance };
}

describe('GET /academics/dashboard/overview include', () => {
  beforeEach(() => { for (const l of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  describe('parsing', () => {
    const tenant = { tenantId: 't', userId: 'u', globalRole: 'TenantUser' } as never;
    const req = { headers: {} } as never;
    const controller = () => {
      const service = { getOverview: jest.fn().mockResolvedValue({ _cached: false }) };
      return { service, controller: new DashboardController(service as never) };
    };

    it('passes the include set to the service; no include is an empty set', async () => {
      const { service, controller: c } = controller();
      await c.getOverview(SCHOOL, AY, '2026-12-07', tenant, req, 'trend, alerts,');
      await c.getOverview(SCHOOL, AY, '2026-12-07', tenant, req);
      expect([...service.getOverview.mock.calls[0][4]]).toEqual(['trend', 'alerts']);
      expect([...service.getOverview.mock.calls[1][4]]).toEqual([]);
    });

    it('refuses an unknown value with 400 DASHBOARD_INCLUDE_INVALID', async () => {
      const { service, controller: c } = controller();
      for (const include of ['attendance', 'trend,exams', 'TREND']) {
        await expect(c.getOverview(SCHOOL, AY, '2026-12-07', tenant, req, include))
          .rejects.toMatchObject({ status: 400, response: { code: 'DASHBOARD_INCLUDE_INVALID' } });
      }
      expect(service.getOverview).not.toHaveBeenCalled();
    });
  });

  it('without include the response keeps today\'s keys, reads no attendance and checks no permission', async () => {
    const { svc, identity, attendance } = make();
    const out = await svc.getOverview(SCHOOL, AY, '2026-12-07', ctx());
    expect(Object.keys(out)).toEqual(BASE_KEYS);
    expect(identity.checkPermission).not.toHaveBeenCalled();
    expect(attendance.getAttendanceTrend).not.toHaveBeenCalled();
    expect(attendance.getAttendanceAlerts).not.toHaveBeenCalled();
  });

  it('include=trend,alerts adds the trend route\'s 30 days and the alerts route\'s at-risk total over 90 days', async () => {
    const { svc, identity, attendance } = make();
    const caller = ctx();
    const out = await svc.getOverview(SCHOOL, AY, '2026-12-07', caller, new Set(['trend', 'alerts']));
    expect(out.attendanceTrend).toEqual(TREND);
    expect(out.alertCount).toBe(7);
    expect(Object.keys(out)).toEqual([...BASE_KEYS.slice(0, -1), 'attendanceTrend', 'alertCount', '_cached']);
    expect(attendance.getAttendanceTrend).toHaveBeenCalledWith(SCHOOL, '2026-11-07', '2026-12-07', caller);
    expect(attendance.getAttendanceAlerts).toHaveBeenCalledWith(SCHOOL, AY, undefined, '2026-09-08', '2026-12-07', caller, { limit: 1, offset: 0 });
    expect(identity.checkPermission).toHaveBeenCalledWith(expect.any(String), 'attendance', 'view', SCHOOL, expect.objectContaining({ tenantId: 't' }));
  });

  it('only the asked include is added; with no date the window ends on the tenant\'s today', async () => {
    const { svc, attendance, identity } = make();
    const out = await svc.getOverview(SCHOOL, AY, '', ctx(), new Set(['alerts']));
    expect(out).not.toHaveProperty('attendanceTrend');
    expect(out.alertCount).toBe(7);
    expect(identity.getTenantTimezone).toHaveBeenCalled();
    expect(attendance.getAttendanceAlerts.mock.calls[0][4]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('refuses a caller without attendance:view with 403; a TenantAdmin is not checked', async () => {
    const { svc, attendance } = make({ allowed: false });
    await expect(svc.getOverview(SCHOOL, AY, '2026-12-07', ctx(), new Set(['trend']))).rejects.toMatchObject({ status: 403 });
    expect(attendance.getAttendanceTrend).not.toHaveBeenCalled();

    const admin = make({ allowed: false });
    const out = await admin.svc.getOverview(SCHOOL, AY, '2026-12-07', ctx({ role: 'TenantAdmin' }), new Set(['trend']));
    expect(out.attendanceTrend).toEqual(TREND);
    expect(admin.identity.checkPermission).not.toHaveBeenCalled();
  });

  it('a cached response does not skip the permission check', async () => {
    const { svc, identity } = make();
    const caller = ctx({ userId: 'cached-caller' });
    await svc.getOverview(SCHOOL, AY, '2026-12-08', caller, new Set(['trend']));
    identity.checkPermission.mockResolvedValue({ allowed: false });
    await expect(svc.getOverview(SCHOOL, AY, '2026-12-08', caller, new Set(['trend']))).rejects.toMatchObject({ status: 403 });
  });

  it('keeps a separate cache entry per include set, the same for any order', async () => {
    const { svc, attendance } = make();
    const caller = ctx({ userId: 'cache-keys' });
    const plain = await svc.getOverview(SCHOOL, AY, '2026-12-09', caller);
    const withTrend = await svc.getOverview(SCHOOL, AY, '2026-12-09', caller, new Set(['trend']));
    expect([plain._cached, withTrend._cached]).toEqual([false, false]);
    expect(withTrend.attendanceTrend).toEqual(TREND);
    const plainAgain = await svc.getOverview(SCHOOL, AY, '2026-12-09', caller);
    expect(plainAgain._cached).toBe(true);
    expect(plainAgain).not.toHaveProperty('attendanceTrend');

    const both = await svc.getOverview(SCHOOL, AY, '2026-12-09', caller, new Set(['trend', 'alerts']));
    const reversed = await svc.getOverview(SCHOOL, AY, '2026-12-09', caller, new Set(['alerts', 'trend']));
    expect([both._cached, reversed._cached]).toEqual([false, true]);
    expect(attendance.getAttendanceTrend).toHaveBeenCalledTimes(2);
  });

  it('leaves out an alert count that is partial or unreadable, and a trend that fails', async () => {
    const partial = make({ alerts: { alerts: [], totalAtRiskCount: 3, hasMore: false, partial: true } });
    expect(await partial.svc.getOverview(SCHOOL, AY, '2026-12-07', ctx(), new Set(['alerts']))).not.toHaveProperty('alertCount');

    const down = make({ trend: jest.fn().mockRejectedValue(new Error('throttled')) });
    down.attendance.getAttendanceAlerts.mockRejectedValue(new Error('throttled'));
    const out = await down.svc.getOverview(SCHOOL, AY, '2026-12-07', ctx(), new Set(['trend', 'alerts']));
    expect(out).not.toHaveProperty('attendanceTrend');
    expect(out).not.toHaveProperty('alertCount');
    expect(out.activeSectionsCount).toBe(0);
  });

  it('refuses a malformed date when an include needs a window', async () => {
    const { svc } = make();
    await expect(svc.getOverview(SCHOOL, AY, '07-12-2026', ctx(), new Set(['trend']))).rejects.toMatchObject({ status: 400, response: { code: 'INVALID_DATE' } });
  });
});
