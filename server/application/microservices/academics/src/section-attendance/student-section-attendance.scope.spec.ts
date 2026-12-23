/**
 * GET /academics/section-attendance/student/:studentId checks the caller's
 * scope on every call, as the school-day read does: with no schoolId, at the
 * student's own school. Out of scope reads nothing.
 */
import { SectionAttendanceService } from './section-attendance.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'TenantUser' } as never;
const rows = [
  { studentId: 'student-1', sectionId: 's-1', schoolId: 'school-1', date: '2026-12-01', status: 'present' },
  { studentId: 'student-1', sectionId: 's-9', schoolId: 'school-9', date: '2026-12-02', status: 'absent' },
];

function build(opts: { inScope: boolean; student?: unknown }) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(opts.student === undefined ? { studentId: 'student-1', primarySchoolId: 'school-9' } : opts.student),
    queryGSI2: jest.fn().mockResolvedValue({ items: rows, hasMore: false }),
    queryGSI2Range: jest.fn().mockResolvedValue(rows),
  };
  const dataScope = {
    resolveScope: jest.fn(async (_u: string, schoolId: string) => ({ type: 'student', schoolId, role: 'Parent', studentIds: [] })),
    checkStudentInScope: jest.fn().mockResolvedValue(opts.inScope),
  };
  const svc = new SectionAttendanceService(ddb as never, {} as never, {} as never, dataScope as never, {} as never, {} as never);
  return { svc, ddb, dataScope };
}

describe('getStudentSectionAttendance scope', () => {
  it.each([
    ['no school and no dates', [undefined, undefined, undefined, undefined]],
    ['no school, with dates', [undefined, '2026-12-01', '2026-12-31', undefined]],
    ['an empty school', [undefined, undefined, undefined, '']],
  ])('%s: checks scope at the student\'s own school and reads nothing when out of scope', async (_n, args) => {
    const { svc, ddb, dataScope } = build({ inScope: false });
    const [sectionId, startDate, endDate, schoolId] = args as Array<string | undefined>;
    await expect(svc.getStudentSectionAttendance('student-1', ctx, sectionId, startDate, endDate, schoolId)).resolves.toEqual([]);
    expect(dataScope.resolveScope).toHaveBeenCalledWith('u', 'school-9', ctx);
    expect(dataScope.checkStudentInScope).toHaveBeenCalledWith(expect.anything(), 'student-1', ctx);
    expect(ddb.queryGSI2).not.toHaveBeenCalled();
    expect(ddb.queryGSI2Range).not.toHaveBeenCalled();
  });

  it('an unknown student, or one with no school: nothing read, nothing returned', async () => {
    for (const student of [null, { studentId: 'student-1' }]) {
      const { svc, ddb, dataScope } = build({ inScope: true, student });
      await expect(svc.getStudentSectionAttendance('student-1', ctx)).resolves.toEqual([]);
      expect(dataScope.resolveScope).not.toHaveBeenCalled();
      expect(ddb.queryGSI2).not.toHaveBeenCalled();
    }
  });

  it('a school that was sent is the scope, checked before any read', async () => {
    const { svc, ddb, dataScope } = build({ inScope: false });
    await expect(svc.getStudentSectionAttendance('student-1', ctx, undefined, undefined, undefined, 'school-1')).resolves.toEqual([]);
    expect(dataScope.resolveScope).toHaveBeenCalledWith('u', 'school-1', ctx);
    expect(ddb.getItem).not.toHaveBeenCalled();
    expect(ddb.queryGSI2).not.toHaveBeenCalled();
  });

  it('in scope: returns the student\'s records at their own school only', async () => {
    const { svc } = build({ inScope: true });
    const out = await svc.getStudentSectionAttendance('student-1', ctx);
    expect(out.map((r) => r.sectionId)).toEqual(['s-9']);
  });

  it('in scope at a named school: only that school\'s records, with or without dates', async () => {
    for (const dates of [[undefined, undefined], ['2026-12-01', '2026-12-31']]) {
      const { svc } = build({ inScope: true });
      const out = await svc.getStudentSectionAttendance('student-1', ctx, undefined, dates[0], dates[1], 'school-1');
      expect(out.map((r) => r.sectionId)).toEqual(['s-1']);
    }
  });

  it('TenantAdmin still reads every school\'s records', async () => {
    const { svc } = build({ inScope: true });
    const admin = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'TenantAdmin' } as never;
    const out = await svc.getStudentSectionAttendance('student-1', admin);
    expect(out.map((r) => r.sectionId)).toEqual(['s-1', 's-9']);
  });
});
