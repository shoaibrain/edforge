/**
 * Validation F-01 — the public trend took no academicYearId, so its rate was
 * over the students recorded that day (75% for 12 recorded) where the
 * overview's was over the year's 42 enrolled (21.43%).
 */
import { describe, expect, it, jest } from '@jest/globals';
import { AttendanceService } from './attendance.service';

const ctx = { tenantId: 'ten-1', userId: 'u-1', jwtToken: 'jwt' } as any;
const school = { resolveScope: jest.fn<any>().mockResolvedValue({ type: 'school' }), filterByStudentScope: (_s: unknown, a: unknown[]) => a, isStudentInScope: () => true };
const marks = Array.from({ length: 12 }, (_, i) => ({ studentId: `s${i}`, status: i < 9 ? 'present' : 'absent', date: '2026-12-11' }));
const enrolled = Array.from({ length: 42 }, (_, i) => ({ studentId: `s${i}`, status: 'enrolled', entityType: 'ENROLLMENT' }));

function build(current: () => Promise<unknown>) {
  const queryGSI = jest.fn<any>(async (...args: any[]) => ({ items: args[3] === 'SCH_ATTEND#' ? marks : enrolled, hasMore: false }));
  const identity = { getCurrentAcademicYear: jest.fn<any>(current) };
  const svc = new (AttendanceService as any)({ getClient: jest.fn<any>().mockResolvedValue({}), queryGSI }, {}, identity, school);
  return { svc, queryGSI, identity };
}

describe('GET /academics/attendance/trend uses the year (F-01)', () => {
  it("without academicYearId it counts the current year's enrolled students", async () => {
    const { svc, identity } = build(async () => ({ yearId: 'ay-1' }));
    const [day] = await svc.getSchoolAttendanceTrend('sch-1', '2026-12-11', '2026-12-11', ctx);
    expect(identity.getCurrentAcademicYear).toHaveBeenCalledWith('sch-1', ctx);
    expect(day.totalStudents).toBe(42);
    expect(day.present).toBe(9);
  });

  it('an explicit academicYearId is used as given', async () => {
    const { svc, identity, queryGSI } = build(async () => ({ yearId: 'other' }));
    await svc.getSchoolAttendanceTrend('sch-1', '2026-12-11', '2026-12-11', ctx, 'ay-7');
    expect(identity.getCurrentAcademicYear).not.toHaveBeenCalled();
    expect(queryGSI.mock.calls.some((c: any[]) => String(c[3]).startsWith('ENROLLMENT#ay-7'))).toBe(true);
  });

  it('when no year can be read it falls back to the recorded students', async () => {
    const { svc } = build(async () => { throw new Error('identity down'); });
    const [day] = await svc.getSchoolAttendanceTrend('sch-1', '2026-12-11', '2026-12-11', ctx);
    expect(day.totalStudents).toBe(12);
  });
});
