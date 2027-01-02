/**
 * ATT-S5.05 (#1688) — every attendance route over the 14 personas, from the
 * guards the route declares (identity's real role logic behind them). A
 * denied call never reaches the handler, so it can leave no attendance,
 * day-state, audit, marker or event row. The matrix is the contract; a new
 * route, or a changed gate, fails here until the matrix says so.
 */
import { createAccessHarness, PERSONAS, roleTable, routesOf, SCHOOL, type Persona } from '../../../../test/access-harness';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { SectionAttendanceController } from '../section-attendance/section-attendance.controller';
import { AttendanceController } from './attendance.controller';

const harness = () => createAccessHarness({
  service: 'academics',
  guards: new Map([[AcademicAggregatesStaffOnlyGuard, (_r, identity) => new AcademicAggregatesStaffOnlyGuard(identity)]]),
});

async function matrix(controller: typeof AttendanceController | typeof SectionAttendanceController) {
  const out: Record<string, string> = {};
  for (const route of routesOf(controller)) {
    const h = harness();
    let reached = 0;
    const table = await roleTable(h, { controller, handler: route.handler, query: { schoolId: SCHOOL } }, async () => { reached++; });
    const allowed = PERSONAS.filter((p) => table[p] === 'allow');
    expect(reached).toBe(allowed.length);
    out[`${route.method} ${route.path} ${route.name}`] = allowed.join(',');
  }
  return out;
}

const READ = 'TenantAdmin,Principal,VicePrincipal,Teacher,Staff,Parent,Student';
const STAFF_AGGREGATE = 'TenantAdmin,Principal,VicePrincipal,Teacher,Staff';
const WRITE = 'TenantAdmin,Principal,VicePrincipal,Teacher';
const EXPORT = 'TenantAdmin,Principal,VicePrincipal';

/**
 * Gate only. Row scope behind the gate — a teacher's own classrooms, a
 * parent's children, a student's own record — is DataScopeService's, covered
 * by attendance.scope.spec, attendance-list.spec and the section role tables.
 */
const EXPECTED = {
  attendance: {
    'GET policy getAttendancePolicy': READ,
    'GET school-calendar getSchoolCalendar': 'TenantAdmin,Principal,VicePrincipal,Teacher,Accountant,Staff,Counselor,Nurse,Parent,Student',
    'GET presence-locks getPresenceLocks': READ,
    'POST iemis-export getIemisAttendanceExport': EXPORT,
    'GET monthly-report/downloads getMonthlyReportDownloads': EXPORT,
    'GET monthly-report getMonthlyReport': EXPORT,
    'POST / recordAttendance': WRITE,
    'POST bulk recordBulkAttendance': WRITE,
    'GET / getAttendanceByDate': READ,
    'GET summary getDailyAttendanceSummary': READ,
    'GET student/:studentId getStudentAttendance': READ,
    'GET student/:studentId/summary getStudentAttendanceSummary': READ,
    'GET overview getAttendanceOverview': STAFF_AGGREGATE,
    'GET trend getAttendanceTrend': STAFF_AGGREGATE,
    'GET alerts getAttendanceAlerts': STAFF_AGGREGATE,
    'GET chronic getChronicAbsence': STAFF_AGGREGATE,
    // #2393: the gate is students:view; the service then allows only Counselor and Principal (follow-ups.spec).
    'GET follow-ups getFollowUps': 'TenantAdmin,Principal,VicePrincipal,Teacher,Accountant,Staff,Counselor,Nurse,Parent,Student',
    'GET student-trends getStudentTrends': READ,
    'PATCH :date/:studentId updateAttendance': WRITE,
  },
  section: {
    'POST / recordSectionAttendance': WRITE,
    'POST bulk recordBulkSectionAttendance': WRITE,
    'POST scans recordScans': WRITE,
    'GET / getSectionAttendanceByDate': READ,
    'GET student/:studentId getStudentSectionAttendance': READ,
    'PATCH :date/:sectionId/:studentId updateSectionAttendance': WRITE,
    'DELETE :date/:sectionId/:studentId clearSectionAttendance': WRITE,
  },
};

describe('attendance RBAC matrix (#1688)', () => {
  it('every school-day and report route, gate by gate; a denied call never reaches the handler', async () => {
    expect(await matrix(AttendanceController)).toEqual(EXPECTED.attendance);
  });

  it('every section roll-call route', async () => {
    expect(await matrix(SectionAttendanceController)).toEqual(EXPECTED.section);
  });

  it('no role outside staff ever writes or exports; inactive, expired, other-school and role-less users read nothing', () => {
    const all = [...Object.values(EXPECTED.attendance), ...Object.values(EXPECTED.section)];
    for (const persona of ['NoRole', 'InactiveRole', 'ExpiredRole', 'OtherSchoolRole'] satisfies Persona[]) {
      expect(all.some((a) => a.split(',').includes(persona))).toBe(false);
    }
    for (const a of [WRITE, EXPORT]) for (const p of ['Parent', 'Student', 'Accountant', 'Nurse', 'Counselor', 'Staff']) expect(a.split(',')).not.toContain(p);
  });

  it('the tenant is the token\'s: a query naming another tenant changes nothing', async () => {
    const report = jest.fn().mockResolvedValue({ rows: [] });
    const controller = new AttendanceController({} as never, {} as never, {} as never, { report } as never, {} as never);
    const tenant = { userId: 'u', tenantId: 'tenant-a', email: '', globalRole: 'TenantAdmin' };
    await controller.getMonthlyReport(SCHOOL, undefined, '2083-07', tenant as never, { headers: {}, query: { tenantId: 'tenant-b' } } as never);
    expect(report.mock.calls[0][2]).toMatchObject({ tenantId: 'tenant-a' });
  });
});
