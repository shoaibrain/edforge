/**
 * #1958 — new active students are refused past the plan's active-student cap,
 * read from the platform table (plan row and latest usage snapshot).
 */
import { SCHOOL } from '../../../../test/access-harness';
import { EnrollmentService } from './enrollment.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const YEAR = '6b9c3d5e-7f80-4192-a3b4-d5e6f7a8b9c0';
const ctx = { tenantId: 'quota-tenant', userId: 'op', email: 'op', jwtToken: 'j', role: 'TenantAdmin' } as any;
const body = { gradeLevel: '6', entryDate: '2026-05-01', enrollmentType: 'returning' as const };

function build(student: any, platform: { cap?: number; activeStudents?: number }) {
  const transactWrite = jest.fn().mockResolvedValue({});
  const platformSend = jest.fn(async (cmd: any) => {
    const input = cmd.params ?? cmd.input;
    if (input.Key) return { Item: platform.cap === undefined ? undefined : { activeStudentCap: platform.cap } };
    return { Items: platform.activeStudents === undefined ? [] : [{ activeStudents: platform.activeStudents, asOf: '2026-12-16T18:30:00Z' }] };
  });
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({ send: platformSend }),
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('STUDENT#') ? student : undefined)),
    transactWrite,
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const identity: any = { getTenantTimezone: jest.fn().mockResolvedValue(null), getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR, status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' }]) };
  const dataScope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }), isStudentInScope: () => true, checkStudentInScope: async () => true };
  const events: any = { publishEnrollmentCompleted: jest.fn().mockResolvedValue(undefined) };
  const svc = new EnrollmentService(ddb, identity, dataScope, events, {} as never, new AcademicAuditService(ddb));
  svc.financeWebhooks = { send: jest.fn().mockResolvedValue(undefined) } as never;
  return { svc, transactWrite, platformSend };
}
const leaver = { studentId: 's1', firstName: 'Priya', lastName: 'Adhikari', status: 'withdrawn', primarySchoolId: SCHOOL, currentGradeLevel: '5' };

describe('student quota on new enrollments (#1958)', () => {
  it('refuses re-enrolling a student who left when the school is at its cap, before any write', async () => {
    const { svc, transactWrite } = build(leaver, { cap: 50, activeStudents: 50 });
    await expect(svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx)).rejects.toMatchObject({
      status: 403, response: { code: 'PLAN_STUDENT_CAP' },
    });
    await expect(svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx)).rejects.toMatchObject({ response: { message: expect.stringContaining('Enrolling this student') } });
    expect(transactWrite).not.toHaveBeenCalled();
  });

  it('allows it while there is room', async () => {
    const { svc, transactWrite } = build(leaver, { cap: 50, activeStudents: 49 });
    await expect(svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx)).resolves.toMatchObject({ status: 'enrolled' });
    expect(transactWrite).toHaveBeenCalledTimes(1);
  });

  it('allows it before the first nightly count (no snapshot is never read as zero)', async () => {
    const { svc } = build(leaver, { cap: 50 });
    await expect(svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx)).resolves.toMatchObject({ status: 'enrolled' });
  });

  it('allows it when the plan has no cap (trial, paid, or a tenant that predates sign-up)', async () => {
    const { svc, platformSend } = build(leaver, {});
    await expect(svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx)).resolves.toMatchObject({ status: 'enrolled' });
    expect(platformSend).toHaveBeenCalledTimes(1);
  });

  it('does not check an already active student (a transfer moves a counted student)', async () => {
    const { svc, platformSend } = build({ ...leaver, status: 'active' }, { cap: 50, activeStudents: 50 });
    await svc.buildEnrollment({ studentId: 's1', schoolId: SCHOOL, academicYearId: YEAR, gradeLevel: '6', entryDate: '2026-05-01' } as any, { ...leaver, status: 'active' } as any, {} as any, ctx, new Date().toISOString());
    expect(platformSend).not.toHaveBeenCalled();
  });

  it('assertStudentRoom counts a batch against the room left', async () => {
    const { svc } = build(leaver, { cap: 50, activeStudents: 45 });
    await expect(svc.assertStudentRoom(ctx, 5)).resolves.toBeUndefined();
    await expect(svc.assertStudentRoom(ctx, 6)).rejects.toMatchObject({ response: { code: 'PLAN_STUDENT_CAP', message: expect.stringContaining('Adding 6 students') } });
  });
});

describe('a new enrollment with no date starts on the school\'s day', () => {
  afterEach(() => jest.useRealTimers());
  function atNepalMidnight() {
    jest.useFakeTimers({ now: new Date('2026-12-15T19:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    const built = build(leaver, {});
    const putItem = jest.fn().mockResolvedValue(undefined);
    Object.assign((built.svc as any).dynamoDBClient, { putItem, updateItem: jest.fn().mockResolvedValue({}) });
    (built.svc as any).identityClient.getTenantTimezone.mockResolvedValue('Asia/Kathmandu');
    return built;
  }

  it('for an imported student', async () => {
    const { svc } = atNepalMidnight();
    const year = { yearId: YEAR, status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' } as never;
    await svc.createEnrollmentForImport({ studentId: 's1', studentName: 'P A', schoolId: SCHOOL, gradeLevel: '6', year, sharedClient: { send: jest.fn().mockResolvedValue({}) } as never, context: ctx });
    expect(JSON.stringify((svc as any).dynamoDBClient.putItem.mock.calls)).toContain('"entryDate":"2026-12-16"');
  });
});

describe('an enrollment entered with no date starts on the school\'s day', () => {
  afterEach(() => jest.useRealTimers());

  it('for one student', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-15T19:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    const { svc } = build(leaver, {});
    (svc as any).identityClient.getTenantTimezone.mockResolvedValue('Asia/Kathmandu');
    const built = jest.spyOn(svc, 'buildEnrollment');
    await svc.createEnrollment({ studentId: 's1', schoolId: SCHOOL, academicYearId: YEAR, gradeLevel: '6' } as never, ctx).catch(() => undefined);
    expect(JSON.stringify(await built.mock.results[0]?.value)).toContain('"entryDate":"2026-12-16"');
  });
});
