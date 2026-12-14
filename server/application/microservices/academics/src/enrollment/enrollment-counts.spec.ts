/**
 * CORE-12.B01 (UX-20) — one enrollment count definition: `active` is the
 * same status as `enrolled`, every page is read, and the dashboard overview,
 * its attendance denominator and the enrollment summary agree.
 */
import { Logger } from '@nestjs/common';
import { readYearEnrollments, summariseEnrollments } from './enrollment-counts';
import { EnrollmentService } from './enrollment.service';
import { DashboardService } from '../dashboard/dashboard.service';
import { AttendanceService } from '../attendance/attendance.service';
import type { Enrollment } from '../common/entities/enrollment.entity';

const T = 'tenant-1';
const SCHOOL = 'school-1';
const AY = 'ay-1';
const ctx = { tenantId: T, userId: 'principal', jwtToken: 'j', role: 'TenantUser' } as never;
const NOW = new Date('2026-11-17T00:00:00Z');

let n = 0;
const enrollment = (status: string, over: Partial<Enrollment> = {}): Enrollment => ({
  tenantId: T, studentId: `s-${++n}`, schoolId: SCHOOL, academicYearId: AY, gradeLevel: '5', status, enrollmentDate: '2026-04-01', ...over,
} as Enrollment);
const section = (over: Record<string, unknown>) => ({ tenantId: T, sectionId: `sec-${++n}`, schoolId: SCHOOL, courseId: 'c1', academicYearId: AY, isActive: true, ...over });
const page = (items: unknown[], next?: Record<string, unknown>) => ({ items, hasMore: !!next, ...(next && { lastEvaluatedKey: Buffer.from(JSON.stringify(next)).toString('base64') }) });

describe('summariseEnrollments (CORE-12.B01)', () => {
  it('active counts as enrolled, in the total, the grade breakdown and the status breakdown', () => {
    const counts = summariseEnrollments([
      enrollment('enrolled'), enrollment('active', { gradeLevel: '6' }), enrollment('pending'), enrollment('provisional'), enrollment('withdrawn'),
    ], NOW);
    expect(counts).toMatchObject({
      totalEnrolled: 2,
      byGradeLevel: { 5: 1, 6: 1 },
      byStatus: { enrolled: 2, pending: 1, provisional: 1, withdrawn: 1, graduated: 0, transferred: 0 },
    });
    expect(counts.byStatus).not.toHaveProperty('active');
  });

  it('recent enrollments and withdrawals are the last 30 days', () => {
    const counts = summariseEnrollments([
      enrollment('enrolled', { enrollmentDate: '2026-11-01' }), enrollment('active', { enrollmentDate: '2026-10-20' }), enrollment('enrolled', { enrollmentDate: '2026-09-01' }),
      enrollment('withdrawn', { withdrawalDate: '2026-11-10' }), enrollment('withdrawn', { withdrawalDate: '2026-01-10' }),
    ], NOW);
    expect(counts).toMatchObject({ recentEnrollments: 2, recentWithdrawals: 1 });
  });

  it('nothing to count is all zeros', () => {
    expect(summariseEnrollments([], NOW)).toEqual({
      totalEnrolled: 0, byGradeLevel: {}, byStatus: { enrolled: 0, pending: 0, withdrawn: 0, graduated: 0, transferred: 0 }, recentEnrollments: 0, recentWithdrawals: 0,
    });
  });
});

describe('readYearEnrollments (CORE-12.B01)', () => {
  it('reads every page, for this year only (the prefix ends at the year)', async () => {
    const queryGSI = jest.fn()
      .mockResolvedValueOnce(page([enrollment('enrolled')], { tenantId: T, entityKey: 'k1', gsi1pk: 'p', gsi1sk: 's1' }))
      .mockResolvedValueOnce(page([enrollment('enrolled'), enrollment('active')]));
    const items = await readYearEnrollments({ queryGSI } as never, {} as never, T, SCHOOL, AY);
    expect(items).toHaveLength(3);
    expect(queryGSI).toHaveBeenCalledTimes(2);
    expect(queryGSI.mock.calls[0][3]).toBe(`ENROLLMENT#${AY}#`);
    expect(queryGSI.mock.calls[1][10]).toEqual({ tenantId: T, entityKey: 'k1', gsi1pk: 'p', gsi1sk: 's1' });
  });
});

describe('the dashboard overview and the enrollment summary agree (CORE-12.B01)', () => {
  beforeEach(() => { for (const l of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  const enrollments = [enrollment('enrolled'), enrollment('active'), enrollment('withdrawn')];
  const sections = [
    section({}), section({ isActive: 'true' }),
    section({ isActive: false }),
    section({ academicYearId: 'ay-0' }),
    section({ courseId: undefined }),
  ];
  // DynamoDB applies the filter; the fake applies it the same way.
  function ddb() {
    return {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 'table',
      queryGSI: jest.fn(async (_c: unknown, index: string, _pk: string, sk: string, _op: string, _f: string, values?: Record<string, unknown>) => {
        if (index !== 'GSI1') return page([]);
        if (sk.startsWith('ENROLLMENT#')) return page(enrollments);
        if (sk === 'SECTION#') return page(sections.filter((s) => s.courseId && s.academicYearId === values?.[':academicYearId']));
        return page([]);
      }),
    };
  }
  const dataScope = (type: string, sectionIds: string[] = []) => ({
    resolveScope: jest.fn().mockResolvedValue({ type, schoolId: SCHOOL, sectionIds }),
    isSectionInScope: (scope: { sectionIds: string[] }, id: string) => scope.sectionIds.includes(id),
    filterByStudentScope: (_s: unknown, items: unknown[]) => items,
  });

  it('the overview counts the year\'s active sections with a course, and the enrolled total includes active', async () => {
    const db = ddb();
    const overview = await new DashboardService(db as never, dataScope('school') as never).getOverview(SCHOOL, AY, '2026-11-17', ctx);
    expect(overview.activeSectionsCount).toBe(2);
    expect(overview.enrollment.totalEnrolled).toBe(2);
    const sectionQuery = db.queryGSI.mock.calls.find((c) => c[3] === 'SECTION#')!;
    expect(sectionQuery[5]).toBe('attribute_exists(courseId) AND academicYearId = :academicYearId');
  });

  it('a Teacher counts only their own sections', async () => {
    const overview = await new DashboardService(ddb() as never, dataScope('section', [sections[0].sectionId]) as never).getOverview(SCHOOL, 'ay-teacher', '2026-11-17', { ...(ctx as object), userId: 'teacher' } as never);
    expect(overview.activeSectionsCount).toBe(0);
    const own = await new DashboardService(ddb() as never, dataScope('section', [sections[0].sectionId]) as never).getOverview(SCHOOL, AY, '2026-11-18', { ...(ctx as object), userId: 'teacher-2' } as never);
    expect(own.activeSectionsCount).toBe(1);
  });

  it('no year named: the school\'s current year is used', async () => {
    const identity = { getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'ay-0', isCurrent: false }, { yearId: AY, isCurrent: true }]) };
    const overview = await new DashboardService(ddb() as never, dataScope('school') as never, identity as never).getOverview(SCHOOL, undefined, '2026-11-19', { ...(ctx as object), userId: 'p-current' } as never);
    expect(overview).toMatchObject({ academicYearId: AY, activeSectionsCount: 2 });
  });

  it('no year named and none current: zero, not every year\'s sections', async () => {
    const identity = { getAcademicYears: jest.fn().mockResolvedValue([]) };
    const overview = await new DashboardService(ddb() as never, dataScope('school') as never, identity as never).getOverview(SCHOOL, undefined, '2026-11-20', { ...(ctx as object), userId: 'p-none' } as never);
    expect(overview).toMatchObject({ activeSectionsCount: 0, enrollment: { totalEnrolled: 0 } });
  });

  it('the attendance denominator is the same enrolled count', async () => {
    const db = ddb();
    db.queryGSI.mockImplementation(async (_c: unknown, index: string, _pk: string, sk: string) => {
      if (index === 'GSI3') return page([{ studentId: 's-x', status: 'present' }]);
      if (sk.startsWith('ENROLLMENT#')) return page(enrollments);
      return page([]);
    });
    // #1796: the dashboard reads the attendance service's daily figure.
    const attendance = new AttendanceService(db as never, {} as never, {} as never, dataScope('school') as never);
    const overview = await new DashboardService(db as never, dataScope('school') as never, undefined, attendance).getOverview(SCHOOL, AY, '2026-11-21', { ...(ctx as object), userId: 'p-att' } as never);
    expect(overview.attendance?.totalStudents).toBe(2);
  });

  it('the enrollment summary returns the same counts as the overview', async () => {
    const db = ddb();
    const svc = new EnrollmentService(db as never, {} as never, {} as never, {} as never, {} as never);
    const summary = await svc.getEnrollmentSummary(SCHOOL, AY, ctx);
    const overview = await new DashboardService(ddb() as never, dataScope('school') as never).getOverview(SCHOOL, AY, '2026-11-22', { ...(ctx as object), userId: 'p-sum' } as never);
    expect(summary).toEqual({ schoolId: SCHOOL, academicYearId: AY, ...overview.enrollment });
  });
});
