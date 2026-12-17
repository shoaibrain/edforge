/**
 * #1934 — QR scan station: which classroom a scan marks, and the batch route
 * behind `acadQrScan`. The writer's scan rules are in attendance-day-writer.spec.ts.
 */
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { attendanceScanBatchSchema, parseStudentCardCode, studentCardCode } from '@aibrains/shared-types';
import { SectionAttendanceService } from './section-attendance.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { membershipsOn, scanMutationId, scanTargets } from './attendance-scan';

const flags: Record<string, boolean> = {};
jest.mock('@app/common-utils', () => ({
  ...jest.requireActual('@app/common-utils'),
  academicFlagOn: jest.fn(async (key: string) => !!flags[key]),
}));

const SCHOOL = '33333333-3333-3333-3333-333333333333';
const REGISTER = '22222222-2222-2222-2222-222222222222';
const MATHS = '22222222-2222-2222-2222-222222222223';
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '11111111-1111-4111-8111-111111111112';
const DATE = '2027-01-05'; // a Tuesday
const M1 = '55555555-5555-4555-8555-555555555551';
const M2 = '55555555-5555-4555-8555-555555555552';
const context = { tenantId: 't1', userId: 'gate-1', jwtToken: 'jwt' } as any;
const WEEK = [0, 1, 2, 3, 4, 5];

const section = (sectionId: string, extra: Record<string, unknown> = {}) =>
  ({ sectionId, schoolId: SCHOOL, courseId: 'c', status: 'active', isActive: true, ...extra }) as any;

describe('student card code (#1934)', () => {
  it('round-trips a student id and refuses anything that is not an EdForge student card', () => {
    expect(parseStudentCardCode(studentCardCode(S1))).toBe(S1);
    expect(parseStudentCardCode(` EDFORGE:STUDENT:${S1.toUpperCase()} `)).toBe(S1);
    expect(parseStudentCardCode(S1)).toBeUndefined();
    expect(parseStudentCardCode('edforge:student:not-a-uuid')).toBeUndefined();
    expect(parseStudentCardCode(`edforge:staff:${S1}`)).toBeUndefined();
  });

  it('a batch holds 1 to 50 scans, each with a date, a time and a save id', () => {
    const scan = { code: studentCardCode(S1), date: DATE, checkInTime: '7:42', mutationId: M1 };
    expect(attendanceScanBatchSchema.parse({ schoolId: SCHOOL, scans: [scan] }).scans[0].checkInTime).toBe('07:42');
    expect(attendanceScanBatchSchema.safeParse({ schoolId: SCHOOL, scans: [] }).success).toBe(false);
    expect(attendanceScanBatchSchema.safeParse({ schoolId: SCHOOL, scans: Array(51).fill(scan) }).success).toBe(false);
    expect(attendanceScanBatchSchema.safeParse({ schoolId: SCHOOL, scans: [{ ...scan, mutationId: undefined }] }).success).toBe(false);
  });
});

describe('scan targets (#1934)', () => {
  it('marks only register classrooms that are open and meet that day', () => {
    const sections = [
      section(REGISTER, { keepsDailyRegister: true }),
      section(MATHS),
      section('closed', { keepsDailyRegister: true, status: 'closed' }),
      section('deleted', { keepsDailyRegister: true, isActive: false }),
      section('no-course', { keepsDailyRegister: true, courseId: undefined }),
    ];
    expect(scanTargets(sections, DATE, WEEK).map((s) => s.sectionId)).toEqual([REGISTER]);
  });

  it('a school with no register classroom gets no target, so a gate scan never marks every period', () => {
    expect(scanTargets([section(REGISTER), section(MATHS)], DATE, WEEK)).toEqual([]);
  });

  it('a register classroom that does not meet that weekday is not a target', () => {
    const fridayOnly = section(REGISTER, { keepsDailyRegister: true, meetings: [{ dayOfWeek: 5, startTime: '10:00', endTime: '11:00' }] });
    expect(scanTargets([fridayOnly], DATE, WEEK)).toEqual([]);
  });

  it('keeps only memberships of the tenant, in the school, that cover the date', () => {
    const m = (extra: Record<string, unknown>) => ({ tenantId: 't1', schoolId: SCHOOL, sectionId: REGISTER, isActive: true, beginDate: '2026-04-14', ...extra }) as any;
    expect(membershipsOn([m({}), m({ schoolId: 'other' }), m({ beginDate: '2027-02-01' }), m({ isActive: false, endDate: '2026-12-01' }), m({ tenantId: 't2' })], 't1', SCHOOL, DATE)).toHaveLength(1);
  });

  it('gives each classroom of a scan its own save id', () => {
    expect(scanMutationId(M1, REGISTER)).toBe(`${M1}#${REGISTER}`);
  });
});

describe('recordScans (#1934)', () => {
  // The school's today in Kathmandu is DATE (06:00 UTC is 11:45 there).
  beforeAll(() => jest.useFakeTimers({ now: new Date(`${DATE}T06:00:00Z`), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask'] }));
  afterAll(() => jest.useRealTimers());

  beforeEach(() => {
    flags.acadQrScan = true;
    flags.acadDayState = true;
  });

  function build(
    sections: Record<string, any[]> = { [S1]: [section(REGISTER, { keepsDailyRegister: true }), section(MATHS)] },
    gate: unknown = { parityAt: '2027-01-01T00:00:00Z' },
  ) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(gate),
      queryGSI: jest.fn(async (_c: unknown, _i: string, studentId: string) => ({
        items: (sections[studentId] ?? []).map((s) => ({ tenantId: s.tenantId ?? context.tenantId, schoolId: SCHOOL, sectionId: s.sectionId, studentId, isActive: true, beginDate: '2026-04-14' })),
      })),
      getTableName: () => 'tbl',
    };
    const all = Object.values(sections).flat();
    const derivation: any = { projectDayState: jest.fn().mockResolvedValue(null), requiredPolicy: jest.fn().mockResolvedValue('daily_presence') };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({}), isStudentInScope: jest.fn().mockReturnValue(true), checkSectionWrite: jest.fn() };
    const events: any = new Proxy({}, { get: () => jest.fn().mockResolvedValue(undefined) });
    const service = new SectionAttendanceService(ddb, events, { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') } as any, scope, derivation, new AcademicAuditService(ddb));
    const writer = { write: jest.fn().mockResolvedValue([{ studentId: S1, result: 'created', version: 1 }]) };
    Object.assign(service as any, { writer });
    jest.spyOn(service as any, 'validateInstructionalDay').mockResolvedValue(WEEK);
    jest.spyOn(service as any, 'loadSection').mockImplementation(async (...a: unknown[]) => all.find((s) => s.sectionId === a[3]) ?? null);
    jest.spyOn(service as any, 'attendanceYear').mockResolvedValue('y');
    jest.spyOn(service as any, 'resolveStudentNames').mockResolvedValue(new Map([[S1, 'Asha']]));
    const refresh = jest.spyOn(service as any, 'refreshTaken').mockResolvedValue(undefined);
    return { service, writer, scope, refresh, ddb };
  }

  const batch = (...scans: Array<Partial<{ code: string; date: string; checkInTime: string; mutationId: string }>>) => ({
    schoolId: SCHOOL,
    scans: scans.map((s, i) => ({ code: studentCardCode(S1), date: DATE, checkInTime: '07:42', mutationId: [M1, M2][i], ...s })),
  });

  it('is 404 with the flag off, and writes nothing', async () => {
    flags.acadQrScan = false;
    const h = build();
    await expect(h.service.recordScans(batch({}), context)).rejects.toMatchObject({ status: 404, response: { code: 'ATTENDANCE_SCAN_OFF' } });
    expect(h.writer.write).not.toHaveBeenCalled();
  });

  it('is 409 while the cutover gate is not recorded, even with the day-state flag on (#1661)', async () => {
    const h = build(undefined, null);
    await expect(h.service.recordScans(batch({}), context)).rejects.toMatchObject({ status: 409, response: { code: 'ATTENDANCE_SCAN_NEEDS_DAY_STATE' } });
    expect(h.writer.write).not.toHaveBeenCalled();
  });

  it('is 409 while the day-state protocol is off: there is one write path', async () => {
    flags.acadDayState = false;
    const h = build();
    await expect(h.service.recordScans(batch({}), context)).rejects.toMatchObject({ status: 409, response: { code: 'ATTENDANCE_SCAN_NEEDS_DAY_STATE' } });
    expect(h.writer.write).not.toHaveBeenCalled();
  });

  it('marks the student present in the register classroom only, as a scan with its time and a per-classroom save id', async () => {
    const h = build();
    const res = await h.service.recordScans(batch({}), context);
    expect(h.writer.write).toHaveBeenCalledTimes(1);
    const req = h.writer.write.mock.calls[0][2];
    expect(req).toMatchObject({ schoolId: SCHOOL, sectionId: REGISTER, date: DATE, academicYearId: 'y', policy: 'daily_presence', mutationId: `${M1}#${REGISTER}` });
    expect(req.rows).toEqual([{ studentId: S1, op: 'set', status: 'present', checkInTime: '07:42', studentName: 'Asha', expectedVersion: 'any', source: 'scan' }]);
    expect(res).toEqual({ schoolId: SCHOOL, results: [{ mutationId: M1, studentId: S1, marks: [{ sectionId: REGISTER, result: 'created' }] }] });
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.ddb.queryGSI.mock.calls[0][5]).toMatch(/tenantId = :tenantId/);
  });

  it('answers each scan in order: a bad code, a student out of scope, a student with no register classroom', async () => {
    const h = build({ [S1]: [section(REGISTER, { keepsDailyRegister: true })], [S2]: [section(MATHS)] });
    h.scope.isStudentInScope.mockImplementation((_s: unknown, id: string) => id !== S1);
    const res = await h.service.recordScans({
      schoolId: SCHOOL,
      scans: [
        { code: 'hello', date: DATE, checkInTime: '07:40', mutationId: M1 },
        { code: studentCardCode(S1), date: DATE, checkInTime: '07:41', mutationId: M2 },
        { code: studentCardCode(S2), date: DATE, checkInTime: '07:42', mutationId: '55555555-5555-4555-8555-555555555553' },
      ],
    }, context);
    expect(res.results.map((r) => r.code)).toEqual(['ATTENDANCE_SCAN_CODE_INVALID', 'ATTENDANCE_SCAN_OUT_OF_SCOPE', 'ATTENDANCE_SCAN_NO_REGISTER_CLASSROOM']);
    expect(h.writer.write).not.toHaveBeenCalled();
  });

  it('a card of another tenant\'s student marks nothing, even if its classroom row comes back from the index', async () => {
    const h = build({ [S1]: [section(REGISTER, { keepsDailyRegister: true, tenantId: 't2' })] });
    const load = jest.spyOn(h.service as any, 'loadSection');
    const res = await h.service.recordScans(batch({}), context);
    expect(res.results).toEqual([{ mutationId: M1, studentId: S1, code: 'ATTENDANCE_SCAN_NO_REGISTER_CLASSROOM', marks: [] }]);
    expect(h.ddb.queryGSI.mock.calls[0][6]).toEqual({ ':tenantId': 't1', ':schoolId': SCHOOL });
    expect(load).not.toHaveBeenCalled();
    expect(h.writer.write).not.toHaveBeenCalled();
    expect(h.refresh).not.toHaveBeenCalled();
  });

  it('a scan dated after the school\'s today is refused and never reaches the calendar; an earlier day still marks', async () => {
    const h = build();
    const day = jest.spyOn(h.service as any, 'validateInstructionalDay');
    const res = await h.service.recordScans(batch({ date: '2027-01-06' }, { date: '2027-01-04' }), context);
    expect(res.results[0]).toEqual({ mutationId: M1, studentId: S1, code: 'ATTENDANCE_SCAN_FUTURE_DATE', marks: [] });
    expect(res.results[1].marks).toEqual([{ sectionId: REGISTER, result: 'created' }]);
    expect(day.mock.calls.map((c) => c[1])).toEqual(['2027-01-04']);
    expect(h.writer.write).toHaveBeenCalledTimes(1);
  });

  it('a classroom the scanning staff may not write is refused for that classroom only', async () => {
    const h = build();
    const { ForbiddenException } = jest.requireActual('@nestjs/common');
    h.scope.checkSectionWrite.mockRejectedValue(new ForbiddenException('no'));
    const res = await h.service.recordScans(batch({}), context);
    expect(res.results[0].marks).toEqual([{ sectionId: REGISTER, result: 'refused', code: 'ATTENDANCE_SCAN_OUT_OF_SCOPE' }]);
    expect(h.writer.write).not.toHaveBeenCalled();
  });

  it('a day the calendar refuses answers those scans; an outage fails the batch so the station retries', async () => {
    const h = build();
    jest.spyOn(h.service as any, 'validateInstructionalDay').mockRejectedValueOnce(new BadRequestException({ code: 'ATTENDANCE_DATE_HOLIDAY' }));
    const res = await h.service.recordScans(batch({}), context);
    expect(res.results[0]).toEqual({ mutationId: M1, studentId: S1, code: 'ATTENDANCE_DATE_HOLIDAY', marks: [] });

    jest.spyOn(h.service as any, 'validateInstructionalDay').mockRejectedValueOnce(new ServiceUnavailableException({ code: 'CALENDAR_UNAVAILABLE' }));
    await expect(h.service.recordScans(batch({}), context)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('a mark already there comes back unchanged, and a retried scan comes back replayed', async () => {
    const h = build();
    h.writer.write
      .mockResolvedValueOnce([{ studentId: S1, result: 'unchanged', version: 1 }])
      .mockResolvedValueOnce([{ studentId: S1, result: 'created', version: 1, replayed: true }]);
    const res = await h.service.recordScans(batch({}, {}), context);
    expect(res.results.map((r) => r.marks[0])).toEqual([
      { sectionId: REGISTER, result: 'unchanged' },
      { sectionId: REGISTER, result: 'created', replayed: true },
    ]);
  });
});
