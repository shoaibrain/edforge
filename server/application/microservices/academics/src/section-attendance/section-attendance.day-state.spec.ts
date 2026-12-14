/**
 * ATT-S1.03 (#1659): with `acadDayState` on, every roll-call write goes
 * through AttendanceDayWriter, and its per-row outcomes reach the caller.
 * The writer itself is covered in attendance-day-writer.spec.ts.
 */
import { ServiceUnavailableException } from '@nestjs/common';
import { SectionAttendanceService } from './section-attendance.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';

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
  const derivation: any = { deriveSchoolAttendance: jest.fn().mockResolvedValue(undefined), requiredPolicy: jest.fn().mockResolvedValue('daily_presence') };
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
  jest.spyOn(service as any, 'resolveStudentNames').mockResolvedValue(new Map([[S1, 'Asha']]));
  jest.spyOn(service as any, 'recordAttendanceTaken').mockResolvedValue(undefined);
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
      { studentId: S2, result: 'refused', code: 'ATTENDANCE_DAY_OWNED', ownerSectionId: 'other', ownerStatus: 'present' },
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
    expect(res).toMatchObject({ success: false, recordsCreated: 0, recordsUpdated: 1, errors: [{ studentId: S2, error: 'ATTENDANCE_DAY_OWNED' }, { studentId: S3, error: 'ATTENDANCE_CONTENDED' }] });
    expect(res.outcomes).toHaveLength(3);
    expect(h.ddb.batchGetItems).not.toHaveBeenCalled();
    expect(h.ddb.putItem).not.toHaveBeenCalled();
    expect(h.derivation.deriveSchoolAttendance).toHaveBeenCalledTimes(1);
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

  it('single save: a day owned by another classroom is 409 with the owner', async () => {
    const h = build();
    h.writer.write.mockResolvedValue([{ studentId: S1, result: 'refused', code: 'ATTENDANCE_DAY_OWNED', ownerSectionId: 'other', ownerStatus: 'present' }]);
    await expect(h.service.recordSectionAttendance({ schoolId: SCHOOL, sectionId: SECTION, date: DATE, studentId: S1, status: 'absent' } as any, context))
      .rejects.toMatchObject({ status: 409, response: { code: 'ATTENDANCE_DAY_OWNED', meta: { ownerSectionId: 'other', ownerStatus: 'present' } } });
  });

  it('correction: keeps the fields it does not change, sends the loaded version, and returns the saved mark', async () => {
    const h = build();
    h.writer.write.mockResolvedValue([{ studentId: S1, result: 'updated', version: 3 }]);
    const res = await h.service.updateSectionAttendance(DATE, SECTION, S1, { excuseReason: 'late bus', expectedVersion: 2 } as any, context);
    expect(h.writer.write.mock.calls[0][2].rows).toEqual([{ studentId: S1, op: 'set', status: 'present', reason: 'late bus', note: 'n', checkInTime: '08:00', expectedVersion: 2 }]);
    expect(res).toMatchObject({ studentId: S1 });
  });

  it('correction: a stale version is 409 with the current one; a mark change mixed with other fields is 400', async () => {
    const h = build();
    h.writer.write.mockResolvedValue([{ studentId: S1, result: 'conflict', code: 'ATTENDANCE_VERSION_CONFLICT', currentVersion: 3 }]);
    await expect(h.service.updateSectionAttendance(DATE, SECTION, S1, { status: 'absent', expectedVersion: 2 } as any, context))
      .rejects.toMatchObject({ status: 409, response: { code: 'ATTENDANCE_VERSION_CONFLICT', meta: { currentVersion: 3 } } });
    await expect(h.service.updateSectionAttendance(DATE, SECTION, S1, { status: 'absent', parentNotified: true } as any, context))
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
});
