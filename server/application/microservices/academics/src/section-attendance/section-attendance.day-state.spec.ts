/**
 * ATT-S1.03 (#1659): with `acadDayState` on, every roll-call write goes
 * through AttendanceDayWriter, and its per-row outcomes reach the caller.
 * The writer itself is covered in attendance-day-writer.spec.ts.
 */
import { ServiceUnavailableException } from '@nestjs/common';
import { SectionAttendanceService } from './section-attendance.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { academicFlagOn } from '@app/common-utils';

jest.mock('@app/common-utils', () => ({ ...jest.requireActual('@app/common-utils'), academicFlagOn: jest.fn() }));

const SCHOOL = '33333333-3333-3333-3333-333333333333';
const SECTION = '22222222-2222-2222-2222-222222222222';
const S1 = '11111111-1111-1111-1111-111111111111';
const S2 = '11111111-1111-1111-1111-111111111112';
const S3 = '11111111-1111-1111-1111-111111111113';
const DATE = '2027-01-05';
const MUTATION = '55555555-5555-4555-8555-555555555555';
const context = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as any;

function build(dayState = true) {
  const mark = { entityKey: `SEC_ATTEND#${DATE}#${SECTION}#${S1}`, schoolId: SCHOOL, sectionId: SECTION, studentId: S1, date: DATE, status: 'present', note: 'n', reason: undefined, checkInTime: '08:00', academicYearId: 'y', version: 2 };
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: unknown, key: string) => (key.startsWith('SEC_ATTEND#') ? mark : null)),
    batchGetItems: jest.fn().mockResolvedValue([]),
    putItem: jest.fn(), updateItem: jest.fn(), transactWrite: jest.fn(),
    getTableName: () => 'tbl',
  };
  const derivation: any = { deriveSchoolAttendance: jest.fn().mockResolvedValue(undefined), projectDayState: jest.fn().mockResolvedValue(null), requiredPolicy: jest.fn().mockResolvedValue('daily_presence') };
  const scope: any = { resolveScope: jest.fn().mockResolvedValue({}), isStudentInScope: jest.fn().mockReturnValue(true), checkSectionWrite: jest.fn() };
  const events: any = new Proxy({}, { get: () => jest.fn().mockResolvedValue(undefined) });
  const service = new SectionAttendanceService(ddb, events, {} as any, scope, derivation, new AcademicAuditService(ddb));
  const writer = { write: jest.fn() };
  Object.assign(service as any, { writer });
  jest.spyOn(service as any, 'dayStateOn').mockResolvedValue(dayState);
  jest.spyOn(service as any, 'validateInstructionalDay').mockResolvedValue(undefined);
  jest.spyOn(service as any, 'loadSection').mockResolvedValue({ courseId: 'c', courseName: 'Math', academicYearId: 'y' });
  jest.spyOn(service as any, 'attendanceYear').mockResolvedValue('y');
  jest.spyOn(service as any, 'assertOnRoster').mockResolvedValue(undefined);
  jest.spyOn(service as any, 'offRoster').mockResolvedValue([]);
  jest.spyOn(service as any, 'resolveStudentNames').mockResolvedValue(new Map([[S1, 'Asha']]));
  jest.spyOn(service as any, 'refreshTaken').mockResolvedValue(undefined);
  return { service, ddb, derivation, writer, mark };
}

const bulk = {
  schoolId: SCHOOL, sectionId: SECTION, date: DATE, mutationId: MUTATION,
  records: [
    { studentId: S1, status: 'absent', excuseReason: ' sick ', expectedVersion: 2 },
    { studentId: S2, status: 'present' },
    { studentId: S3, status: 'present' },
  ],
};

describe('roll call through the day-state protocol (ATT-S1.03, #1659)', () => {
  it('bulk: rows carry their loaded version (or none), the save id, and every row comes back with its own outcome', async () => {
    const h = build();
    h.writer.write.mockResolvedValue([
      { studentId: S1, result: 'updated', version: 3, ownerSectionId: SECTION },
      { studentId: S2, result: 'refused', code: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER' },
      { studentId: S3, result: 'failed', code: 'ATTENDANCE_CONTENDED' },
    ]);
    const res = await h.service.recordBulkSectionAttendance(bulk as any, context);
    const req = h.writer.write.mock.calls[0][2];
    expect(req).toMatchObject({ schoolId: SCHOOL, sectionId: SECTION, date: DATE, academicYearId: 'y', policy: 'daily_presence', mutationId: MUTATION });
    expect(req.rows).toEqual([
      expect.objectContaining({ studentId: S1, op: 'set', status: 'absent', reason: 'sick', expectedVersion: 2, studentName: 'Asha' }),
      expect.objectContaining({ studentId: S2, expectedVersion: 'any' }),
      expect.objectContaining({ studentId: S3, expectedVersion: 'any' }),
    ]);
    expect(res).toMatchObject({ success: false, recordsCreated: 0, recordsUpdated: 1, errors: [{ studentId: S2, error: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER' }, { studentId: S3, error: 'ATTENDANCE_CONTENDED' }] });
    expect(res.outcomes).toHaveLength(3);
    expect(h.ddb.batchGetItems).not.toHaveBeenCalled();
    expect(h.ddb.putItem).not.toHaveBeenCalled();
    expect(h.derivation.projectDayState).toHaveBeenCalledTimes(1);
    expect(h.derivation.deriveSchoolAttendance).not.toHaveBeenCalled();
  });

  it('bulk: a student who was not in the classroom that day is still sent to the writer, which refuses that row alone', async () => {
    const h = build();
    (h.service as any).offRoster.mockResolvedValue([S2]);
    h.writer.write.mockResolvedValue([
      { studentId: S1, result: 'updated', version: 3, ownerSectionId: SECTION },
      { studentId: S2, result: 'refused', code: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER' },
      { studentId: S3, result: 'created', version: 1, ownerSectionId: SECTION },
    ]);
    const res = await h.service.recordBulkSectionAttendance(bulk as any, context);
    expect(h.writer.write.mock.calls[0][2].rows).toHaveLength(3);
    expect(res).toMatchObject({ recordsCreated: 1, recordsUpdated: 1, errors: [{ studentId: S2, error: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER' }] });
  });

  it('with the flag off the writer is not used and the response has no outcomes', async () => {
    const h = build(false);
    const res = await h.service.recordBulkSectionAttendance(bulk as any, context);
    expect(h.writer.write).not.toHaveBeenCalled();
    expect(res.outcomes).toBeUndefined();
  });

  it('an unreadable policy refuses the save before anything is written', async () => {
    const h = build();
    h.derivation.requiredPolicy.mockRejectedValue(new ServiceUnavailableException({ code: 'ATTENDANCE_POLICY_UNAVAILABLE' }));
    await expect(h.service.recordBulkSectionAttendance(bulk as any, context)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(h.writer.write).not.toHaveBeenCalled();
  });

  it('single save: a closed classroom is 409 with its code', async () => {
    const h = build();
    h.writer.write.mockResolvedValue([{ studentId: S1, result: 'refused', code: 'SECTION_CLOSED' }]);
    await expect(h.service.recordSectionAttendance({ schoolId: SCHOOL, sectionId: SECTION, date: DATE, studentId: S1, status: 'absent' } as any, context))
      .rejects.toMatchObject({ status: 409, response: { code: 'SECTION_CLOSED' } });
  });

  it('correction: keeps the fields it does not change, sends the loaded version, and returns the saved mark', async () => {
    const h = build();
    h.writer.write.mockResolvedValue([{ studentId: S1, result: 'updated', version: 3 }]);
    const res = await h.service.updateSectionAttendance(DATE, SECTION, S1, { excuseReason: 'late bus', expectedVersion: 2 } as any, context, SCHOOL);
    expect(h.writer.write.mock.calls[0][2].rows).toEqual([{ studentId: S1, op: 'set', status: 'present', reason: 'late bus', note: 'n', checkInTime: '08:00', expectedVersion: 2 }]);
    expect(res).toMatchObject({ studentId: S1 });
  });

  it('correction: a stale version is 409 with the current one; a mark change mixed with other fields is 400', async () => {
    const h = build();
    h.writer.write.mockResolvedValue([{ studentId: S1, result: 'conflict', code: 'ATTENDANCE_VERSION_CONFLICT', currentVersion: 3 }]);
    await expect(h.service.updateSectionAttendance(DATE, SECTION, S1, { status: 'absent', expectedVersion: 2 } as any, context, SCHOOL))
      .rejects.toMatchObject({ status: 409, response: { code: 'ATTENDANCE_VERSION_CONFLICT', meta: { currentVersion: 3 } } });
    await expect(h.service.updateSectionAttendance(DATE, SECTION, S1, { status: 'absent', parentNotified: true } as any, context, SCHOOL))
      .rejects.toMatchObject({ status: 400, response: { code: 'ATTENDANCE_PATCH_MIXED' } });
  });

  it('clear goes through the protocol; a mark already gone is 404', async () => {
    const h = build();
    h.writer.write.mockResolvedValueOnce([{ studentId: S1, result: 'cleared', version: 0 }]);
    await h.service.clearSectionAttendance(DATE, SECTION, S1, SCHOOL, context);
    expect(h.writer.write.mock.calls[0][2].rows).toEqual([{ studentId: S1, op: 'clear', expectedVersion: 'any' }]);
    expect(h.ddb.transactWrite).not.toHaveBeenCalled();
    h.writer.write.mockResolvedValueOnce([{ studentId: S1, result: 'unchanged', version: 0 }]);
    await expect(h.service.clearSectionAttendance(DATE, SECTION, S1, SCHOOL, context)).rejects.toMatchObject({ status: 404 });
  });

  it('#1658: single save, correction and clear carry the client version and save id', async () => {
    const h = build();
    h.writer.write.mockResolvedValue([{ studentId: S1, result: 'created', version: 1 }]);
    await h.service.recordSectionAttendance({ schoolId: SCHOOL, sectionId: SECTION, date: DATE, studentId: S1, status: 'present', expectedVersion: 0, mutationId: MUTATION } as any, context);
    expect(h.writer.write.mock.calls[0][2]).toMatchObject({ mutationId: MUTATION, rows: [expect.objectContaining({ expectedVersion: 0 })] });
    h.writer.write.mockResolvedValue([{ studentId: S1, result: 'updated', version: 3 }]);
    await h.service.updateSectionAttendance(DATE, SECTION, S1, { status: 'absent', expectedVersion: 2, mutationId: MUTATION } as any, context, SCHOOL);
    expect(h.writer.write.mock.calls[1][2]).toMatchObject({ mutationId: MUTATION });
    h.writer.write.mockResolvedValue([{ studentId: S1, result: 'conflict', code: 'ATTENDANCE_VERSION_CONFLICT', currentVersion: 4 }]);
    await expect(h.service.clearSectionAttendance(DATE, SECTION, S1, SCHOOL, context, { expectedVersion: 2, mutationId: MUTATION }))
      .rejects.toMatchObject({ status: 409, response: { code: 'ATTENDANCE_VERSION_CONFLICT', meta: { currentVersion: 4 } } });
    expect(h.writer.write.mock.calls[2][2]).toMatchObject({ mutationId: MUTATION, rows: [{ studentId: S1, op: 'clear', expectedVersion: 2 }] });
  });

  it('#1666: every saved write refreshes the taken marker from the records', async () => {
    const h = build();
    const refresh = (h.service as any).refreshTaken as jest.Mock;
    h.writer.write.mockResolvedValue([{ studentId: S1, result: 'cleared', version: 0 }]);
    await h.service.clearSectionAttendance(DATE, SECTION, S1, SCHOOL, context);
    expect(refresh).toHaveBeenCalledWith(expect.anything(), context, SCHOOL, SECTION, DATE);
  });

  it('#1667: a new mark on a day the classroom does not meet is refused before the writer', async () => {
    const h = build();
    jest.spyOn(h.service as any, 'validateInstructionalDay').mockResolvedValue([0, 1, 2, 3, 4, 5]);
    jest.spyOn(h.service as any, 'loadSection').mockResolvedValue({ courseId: 'c', academicYearId: 'y', meetings: [{ dayOfWeek: 0, classPeriodId: 'p' }] });
    // 2027-01-05 is a Tuesday; the classroom meets on Sundays only.
    await expect(h.service.recordBulkSectionAttendance(bulk as any, context)).rejects.toMatchObject({ status: 400, response: { code: 'ATTENDANCE_SECTION_NOT_MEETING' } });
    expect(h.writer.write).not.toHaveBeenCalled();
    const off = build(false);
    jest.spyOn(off.service as any, 'validateInstructionalDay').mockResolvedValue([0, 1, 2, 3, 4, 5]);
    jest.spyOn(off.service as any, 'loadSection').mockResolvedValue({ courseId: 'c', academicYearId: 'y', meetings: [{ dayOfWeek: 0, classPeriodId: 'p' }] });
    await off.service.recordBulkSectionAttendance(bulk as any, context);
  });
});

describe('a PATCH of times or notified flags only (#1661 review)', () => {
  it.each([true, false])('updates the mark without re-deriving the day (day-state path: %s)', async (dayState) => {
    const h = build(dayState);
    await h.service.updateSectionAttendance(DATE, SECTION, S1, { checkOutTime: '14:00', parentNotified: true } as any, context, SCHOOL);
    expect(h.ddb.transactWrite.mock.calls.length + h.ddb.updateItem.mock.calls.length).toBeGreaterThan(0);
    expect(h.writer.write).not.toHaveBeenCalled();
    expect(h.derivation.deriveSchoolAttendance).not.toHaveBeenCalled();
  });

  it('a status change on the legacy path still re-derives the day', async () => {
    const h = build(false);
    await h.service.updateSectionAttendance(DATE, SECTION, S1, { status: 'absent', excuseReason: 'sick' } as any, context, SCHOOL);
    expect(h.derivation.deriveSchoolAttendance).toHaveBeenCalledTimes(1);
  });
});

describe('acadDayState takes effect only behind the cutover gate (#1661)', () => {
  function withFlag(on: boolean, gateRecord: unknown) {
    const spy = (academicFlagOn as jest.Mock).mockResolvedValue(on);
    const ddb: any = { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn().mockResolvedValue(gateRecord) };
    const service = new SectionAttendanceService(ddb, {} as any, {} as any, {} as any, {} as any, {} as any);
    return { service, ddb, spy };
  }

  it('flag off: the gate is not read', async () => {
    const h = withFlag(false, { parityAt: 'x' });
    expect(await (h.service as any).dayStateOn(context)).toBe(false);
    expect(h.ddb.getItem).not.toHaveBeenCalled();
  });

  it('flag on without a recorded gate: stays on the legacy path', async () => {
    const h = withFlag(true, null);
    expect(await (h.service as any).dayStateOn(context)).toBe(false);
    expect(h.ddb.getItem).toHaveBeenCalledWith({}, 't1', 'ATTEND_CUTOVER', true);
  });

  it('flag on with the gate recorded: the day-state path', async () => {
    expect(await (withFlag(true, { parityAt: '2026-12-17T00:00:00Z' }).service as any).dayStateOn(context)).toBe(true);
  });
});
