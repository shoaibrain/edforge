/**
 * #2404 — families with a child enrolled, on the dashboard overview's
 * include=families.
 */
import { Logger } from '@nestjs/common';
import { dashboardOverviewFamilyCountSchema } from '@aibrains/shared-types';
import { DashboardService } from './dashboard.service';
import { countHouseholds, enrolledStudentIds } from './family-count';

const SCHOOL = 'school-1';
const AY = 'ay-1';
const DATE = '2026-12-07';

const enrollment = (studentId: string, over: Record<string, unknown> = {}) => ({ entityType: 'ENROLLMENT', studentId, schoolId: SCHOOL, status: 'enrolled', gradeLevel: '1', enrollmentDate: '2026-04-01', ...over });
const assoc = (studentId: string, contactId: string, over: Record<string, unknown> = {}) => ({ entityType: 'STUDENT_CONTACT', studentId, contactId, isPrimary: false, isActive: true, ...over });
const member = (familyId: string, studentId: string) => ({ entityType: 'FAMILY_MEMBER', familyId, studentId });

describe('enrolledStudentIds', () => {
  it('keeps enrolled students with no exit on or before the date; drops test records and other statuses', () => {
    const ids = enrolledStudentIds([
      enrollment('a'),
      enrollment('b', { status: 'active' }),
      enrollment('c', { status: 'withdrawn', withdrawalDate: '2026-10-01' }),
      enrollment('d', { isTestRecord: true }),
      enrollment('e', { exitWithdrawDate: '2026-12-07' }),
      enrollment('f', { exitWithdrawDate: '2027-01-15' }),
      enrollment('g', { status: 'pending' }),
    ] as never, DATE);
    expect([...ids].sort()).toEqual(['a', 'b', 'f']);
  });
});

describe('countHouseholds', () => {
  const students = new Set(['s1', 's2', 's3', 's4', 's5']);

  it('a student linked to nobody is a household of one', () => {
    expect(countHouseholds(students, [], [], new Set())).toBe(5);
  });

  it('siblings sharing a contact are one household, joined transitively', () => {
    const links = [assoc('s1', 'mother'), assoc('s2', 'mother'), assoc('s2', 'father'), assoc('s3', 'father')];
    expect(countHouseholds(students, links as never, [], new Set())).toBe(3);
  });

  it('an active family group joins its members; an inactive one does not', () => {
    const members = [member('f1', 's1'), member('f1', 's4'), member('f2', 's2'), member('f2', 's3')];
    expect(countHouseholds(students, [], members as never, new Set(['f1']))).toBe(4);
  });

  it('a contact and a family group over the same children count once', () => {
    const links = [assoc('s1', 'mother'), assoc('s2', 'mother')];
    const members = [member('f1', 's1'), member('f1', 's2')];
    expect(countHouseholds(students, links as never, members as never, new Set(['f1']))).toBe(4);
  });

  it('an emergency-only, ended or deleted association joins nobody; an emergency contact who is primary does', () => {
    const links = [
      assoc('s1', 'grandparent', { isEmergencyContact: true }), assoc('s2', 'grandparent', { isEmergencyContact: true }),
      assoc('s3', 'old', { endDate: '2026-06-01' }), assoc('s4', 'old'),
      assoc('s4', 'gone', { isActive: false }), assoc('s5', 'gone'),
      assoc('s1', 'aunt', { isEmergencyContact: true, isPrimary: true }), assoc('s5', 'aunt', { isEmergencyContact: true, isLegalGuardian: true }),
    ];
    expect(countHouseholds(students, links as never, [], new Set())).toBe(4);
  });

  it('children not enrolled here neither count nor join enrolled ones', () => {
    const links = [assoc('s1', 'mother'), assoc('elsewhere', 'mother'), assoc('elsewhere', 'father'), assoc('s2', 'father')];
    expect(countHouseholds(students, links as never, [member('f1', 'gone'), member('f1', 's3')] as never, new Set(['f1']))).toBe(5);
  });
});

describe('GET /academics/dashboard/overview?include=families', () => {
  beforeEach(() => {
    for (const l of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {});
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadFamilyCount: 'on' } });
  });
  afterEach(() => { jest.restoreAllMocks(); delete process.env.CORE_FLAGS_JSON; });

  let n = 0;
  const ctx = (over: Record<string, unknown> = {}) => ({ tenantId: 't', userId: `fam-user-${++n}`, jwtToken: 'j', role: 'TenantUser', ...over }) as never;

  function make(opts: { scope?: string; contactsFail?: boolean } = {}) {
    const enrollments = [enrollment('s1'), enrollment('s2'), enrollment('s3'), enrollment('s4', { status: 'withdrawn' })];
    const queryGSI = jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => {
      if (sk.startsWith('ENROLLMENT#')) return { items: enrollments, hasMore: false };
      if (sk === 'FAMILY#') return { items: [{ familyId: 'f1', isActive: true }], hasMore: false };
      return { items: [], hasMore: false };
    });
    const query = jest.fn(async (_c: unknown, _t: string, prefix: string) => {
      if (prefix === 'STUDENT_CONTACT#') {
        if (opts.contactsFail) throw new Error('throttled');
        return { items: [assoc('s1', 'mother'), assoc('s2', 'mother'), assoc('s4', 'mother')], hasMore: false };
      }
      if (prefix === 'FAMILY_MEMBER#') return { items: [member('f1', 's3'), member('f1', 's4')], hasMore: false };
      return { items: [], hasMore: false };
    });
    const ddb = { getClient: jest.fn().mockResolvedValue({}), getTableName: () => 'table', queryGSI, query };
    const dataScope = {
      resolveScope: jest.fn().mockResolvedValue({ type: opts.scope ?? 'school', schoolId: SCHOOL, sectionIds: [], role: 'Accountant' }),
      isSectionInScope: () => true,
      filterByStudentScope: (_s: unknown, items: unknown[]) => items,
    };
    const identity = { checkPermission: jest.fn(), getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
    const svc = new DashboardService(ddb as never, dataScope as never, identity as never, {} as never);
    return { svc, ddb, dataScope };
  }

  it('flag off (the default): 404 FAMILY_COUNT_DISABLED before any read or scope check', async () => {
    delete process.env.CORE_FLAGS_JSON;
    const { svc, ddb, dataScope } = make();
    await expect(svc.getOverview(SCHOOL, AY, '2026-12-01', ctx(), new Set(['families'])))
      .rejects.toMatchObject({ status: 404, response: { code: 'FAMILY_COUNT_DISABLED', meta: { flag: 'acadFamilyCount' } } });
    expect(ddb.query).not.toHaveBeenCalled();
    expect(ddb.queryGSI).not.toHaveBeenCalled();
    expect(dataScope.resolveScope).not.toHaveBeenCalled();
  });

  it('flag off: the overview without the include is unchanged', async () => {
    delete process.env.CORE_FLAGS_JSON;
    const { svc } = make();
    const out = await svc.getOverview(SCHOOL, AY, '2026-12-02', ctx());
    expect(out).not.toHaveProperty('familyCount');
    expect(out.enrollment.totalEnrolled).toBe(3);
  });

  it('a per-tenant override switches it on for that tenant only', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { 'acadFamilyCount@tenant:t': 'on' } });
    const mine = make();
    await expect(mine.svc.getOverview(SCHOOL, AY, '2026-12-03', ctx(), new Set(['families']))).resolves.toMatchObject({ familyCount: 2 });
    const other = make();
    await expect(other.svc.getOverview(SCHOOL, AY, '2026-12-03', ctx({ tenantId: 't-other' }), new Set(['families'])))
      .rejects.toMatchObject({ status: 404, response: { code: 'FAMILY_COUNT_DISABLED' } });
  });

  it('adds familyCount for a school-wide caller, reading the year\'s enrollments once and nothing per student', async () => {
    const { svc, ddb } = make();
    const out = await svc.getOverview(SCHOOL, AY, DATE, ctx(), new Set(['families']));
    expect(out.familyCount).toBe(2);
    expect(dashboardOverviewFamilyCountSchema.safeParse(out).error?.issues).toBeUndefined();
    expect(out.enrollment.totalEnrolled).toBe(3);
    expect(ddb.queryGSI.mock.calls.filter((c) => String(c[3]).startsWith('ENROLLMENT#'))).toHaveLength(1);
    expect(ddb.query.mock.calls.map((c) => c[2]).sort()).toEqual(['FAMILY_MEMBER#', 'STUDENT_CONTACT#']);
  });

  it('without the include the overview reads no contacts and has no familyCount', async () => {
    const { svc, ddb } = make();
    const out = await svc.getOverview(SCHOOL, AY, DATE, ctx());
    expect(out).not.toHaveProperty('familyCount');
    expect(ddb.query).not.toHaveBeenCalled();
  });

  it('refuses a section-scoped caller with 403; a TenantAdmin is allowed', async () => {
    const teacher = make({ scope: 'section' });
    await expect(teacher.svc.getOverview(SCHOOL, AY, DATE, ctx(), new Set(['families']))).rejects.toMatchObject({ status: 403 });
    expect(teacher.ddb.query).not.toHaveBeenCalled();

    const admin = make({ scope: 'section' });
    const out = await admin.svc.getOverview(SCHOOL, AY, '2026-12-09', ctx({ role: 'TenantAdmin' }), new Set(['families']));
    expect(out.familyCount).toBe(2);
  });

  // School-wide callers share the module-level overview cache, so each test uses its own date.
  it('a failed read leaves familyCount out and keeps the rest of the overview', async () => {
    const { svc } = make({ contactsFail: true });
    const out = await svc.getOverview(SCHOOL, AY, '2026-12-08', ctx(), new Set(['families']));
    expect(out).not.toHaveProperty('familyCount');
    expect(out.enrollment.totalEnrolled).toBe(3);
  });
});
