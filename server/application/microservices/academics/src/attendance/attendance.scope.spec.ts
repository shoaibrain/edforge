/**
 * CORE-2.B02b: per-student attendance reads use checkStudentInScope, which
 * also checks the student's school for school-scope
 * roles. Out of scope keeps each read's existing answer: [] or an empty summary.
 */
import { AttendanceService } from './attendance.service';
import { SectionAttendanceService } from '../section-attendance/section-attendance.service';

const ctx = { userId: 'u', tenantId: 't', email: '', role: 'TenantUser', jwtToken: 'j' };

function build(inScope: boolean) {
  const ddb = { getClient: jest.fn().mockResolvedValue({}), query: jest.fn(), queryGSI: jest.fn(), getItem: jest.fn().mockResolvedValue(null) };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: 'school-1', role: 'Principal' }),
    checkStudentInScope: jest.fn().mockResolvedValue(inScope),
  };
  return { svc: new AttendanceService(ddb as never, {} as never, {} as never, dataScope as never), ddb, dataScope };
}

describe('AttendanceService per-student reads — scope (CORE-2.B02b)', () => {
  it('getStudentAttendance: out of scope → [] without reading attendance', async () => {
    const { svc, ddb, dataScope } = build(false);
    await expect(svc.getStudentAttendance('student-1', '2026-01-01', '2026-01-31', ctx, 'school-1')).resolves.toEqual([]);
    expect(dataScope.checkStudentInScope).toHaveBeenCalledWith(expect.objectContaining({ type: 'school' }), 'student-1', ctx);
    expect(ddb.query).not.toHaveBeenCalled();
  });

  it('getStudentAttendanceSummary: out of scope → an empty summary', async () => {
    const { svc, dataScope } = build(false);
    const summary = await svc.getStudentAttendanceSummary('student-1', 'school-1', 'year-1', undefined, undefined, ctx);
    expect(summary).toMatchObject({ studentId: 'student-1', totalDays: 0, present: 0, attendanceRate: null });
    expect(dataScope.checkStudentInScope).toHaveBeenCalledWith(expect.anything(), 'student-1', ctx);
  });
});


describe('per-student reads with no schoolId (#1891)', () => {
  it('check the scope at the student\'s own school', async () => {
    const { svc, ddb, dataScope } = build(false);
    ddb.getItem.mockResolvedValue({ studentId: 'student-1', primarySchoolId: 'school-9' });
    await expect(svc.getStudentAttendance('student-1', '2026-01-01', '2026-01-31', ctx)).resolves.toEqual([]);
    expect(dataScope.resolveScope).toHaveBeenCalledWith('u', 'school-9', ctx);
    expect(ddb.queryGSI).not.toHaveBeenCalled();
    const summary = await svc.getStudentAttendanceSummary('student-1', '', '', undefined, undefined, ctx);
    expect(summary).toMatchObject({ totalDays: 0, attendanceRate: null });
    expect(ddb.query).not.toHaveBeenCalled();
  });

  it('read nothing for an unknown student', async () => {
    const { svc, ddb, dataScope } = build(true);
    await expect(svc.getStudentAttendance('ghost', '2026-01-01', '2026-01-31', ctx)).resolves.toEqual([]);
    expect(dataScope.resolveScope).not.toHaveBeenCalled();
    expect(ddb.queryGSI).not.toHaveBeenCalled();
  });
});

describe('SectionAttendanceService.getStudentSectionAttendance — scope (CORE-2.B02b)', () => {
  it('out of scope → []', async () => {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn().mockResolvedValue({ items: [{ studentId: 'student-1', sectionId: 's' }], hasMore: false }),
      queryGSI2: jest.fn().mockResolvedValue({ items: [{ studentId: 'student-1', sectionId: 's' }], hasMore: false }),
      queryGSI2Range: jest.fn().mockResolvedValue([{ studentId: 'student-1', sectionId: 's' }]),
    };
    const dataScope = {
      resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: 'school-1', role: 'Accountant' }),
      checkStudentInScope: jest.fn().mockResolvedValue(false),
    };
    const svc = new SectionAttendanceService(ddb as never, {} as never, {} as never, dataScope as never, {} as never, {} as never);
    await expect(svc.getStudentSectionAttendance('student-1', ctx, undefined, undefined, undefined, 'school-1')).resolves.toEqual([]);
    expect(dataScope.checkStudentInScope).toHaveBeenCalledWith(expect.anything(), 'student-1', ctx);
  });
});

describe('markedByName on a student\'s attendance (acadAttendanceMarkerName)', () => {
  const rows = [
    { schoolAttendanceId: 'a', date: '2026-01-05', status: 'absent', createdBy: 'teacher-1', updatedBy: 'office-1' },
    { schoolAttendanceId: 'b', date: '2026-01-06', status: 'present', createdBy: 'teacher-1' },
  ];
  const saved = process.env.CORE_FLAGS_JSON;
  afterEach(() => { process.env.CORE_FLAGS_JSON = saved; });

  async function read(scopeType: 'school' | 'student', flag: 'on' | 'off') {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAttendanceMarkerName: flag } });
    const ddb = { getClient: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items: rows }) };
    const dataScope = {
      resolveScope: jest.fn().mockResolvedValue({ type: scopeType, schoolId: 'school-1' }),
      checkStudentInScope: jest.fn().mockResolvedValue(true),
    };
    const identity = { getUserDisplayName: jest.fn(async (id: string) => `Name of ${id}`) };
    const svc = new AttendanceService(ddb as never, {} as never, {} as never, dataScope as never);
    Object.assign(svc, { identityClient: identity });
    const out = await svc.getStudentAttendance('student-1', '2026-01-01', '2026-01-31', ctx, 'school-1');
    return { names: out.map((r) => r.markedByName), lookups: identity.getUserDisplayName.mock.calls.map((c) => c[0]) };
  }

  it('names staff the last marker of a mark other than present', async () => {
    await expect(read('school', 'on')).resolves.toEqual({ names: ['Name of office-1', undefined], lookups: ['office-1'] });
  });

  it.each([['student', 'on'], ['school', 'off']] as const)('looks no one up for a %s scope with the switch %s', async (scope, flag) => {
    await expect(read(scope, flag)).resolves.toEqual({ names: [undefined, undefined], lookups: [] });
  });
});
