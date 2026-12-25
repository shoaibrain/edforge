/** #2554: a late mark can also be excused. The status stays `late`; `excused` is stored beside it. */
import { academicFlagOn } from '@app/common-utils';
import { bulkSectionAttendanceRecordSchema, createSectionAttendanceSchema, updateSectionAttendanceSchema } from '@aibrains/shared-types';
import { SectionAttendanceService } from './section-attendance.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { sectionAttendanceEntityToDto } from '../common/mappers/section-attendance.mapper';

jest.mock('@app/common-utils', () => ({ ...jest.requireActual('@app/common-utils'), academicFlagOn: jest.fn() }));

const SCHOOL = '33333333-3333-3333-3333-333333333333';
const SECTION = '22222222-2222-2222-2222-222222222222';
const S1 = '11111111-1111-1111-1111-111111111111';
const DATE = '2027-01-05';
const context = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as any;

function build(stored?: Record<string, unknown>, dayState = false) {
  const mark = stored && { entityKey: `SEC_ATTEND#${DATE}#${SECTION}#${S1}`, schoolId: SCHOOL, sectionId: SECTION, studentId: S1, date: DATE, status: 'late', academicYearId: 'y', version: 1, ...stored };
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: unknown, key: string) => (key.startsWith('SEC_ATTEND#') ? mark ?? null : null)),
    batchGetItems: jest.fn().mockResolvedValue(mark ? [mark] : []),
    putItem: jest.fn(), updateItem: jest.fn(), transactWrite: jest.fn(), getTableName: () => 'tbl',
  };
  const derivation: any = { deriveSchoolAttendance: jest.fn().mockResolvedValue(undefined), projectDayState: jest.fn().mockResolvedValue(null), requiredPolicy: jest.fn().mockResolvedValue('daily_presence') };
  const scope: any = { resolveScope: jest.fn().mockResolvedValue({}), isStudentInScope: jest.fn().mockReturnValue(true), checkSectionWrite: jest.fn() };
  const events: any = new Proxy({}, { get: () => jest.fn().mockResolvedValue(undefined) });
  const service = new SectionAttendanceService(ddb, events, {} as any, scope, derivation, new AcademicAuditService(ddb));
  const writer = { write: jest.fn().mockResolvedValue([{ studentId: S1, result: 'updated', version: 2 }]) };
  Object.assign(service as any, { writer });
  jest.spyOn(service as any, 'dayStateOn').mockResolvedValue(dayState);
  jest.spyOn(service as any, 'validateInstructionalDay').mockResolvedValue(undefined);
  jest.spyOn(service as any, 'loadSection').mockResolvedValue({ courseId: 'c', courseName: 'Math', academicYearId: 'y' });
  jest.spyOn(service as any, 'attendanceYear').mockResolvedValue('y');
  jest.spyOn(service as any, 'assertOnRoster').mockResolvedValue(undefined);
  jest.spyOn(service as any, 'offRoster').mockResolvedValue([]);
  jest.spyOn(service as any, 'resolveStudentNames').mockResolvedValue(new Map());
  jest.spyOn(service as any, 'refreshTaken').mockResolvedValue(undefined);
  return { service, ddb, writer };
}

const bulk = (record: Record<string, unknown>) =>
  ({ schoolId: SCHOOL, sectionId: SECTION, date: DATE, records: [{ studentId: S1, studentName: 'Asha', ...record }] }) as any;
const updateOf = (ddb: any) => ({ expr: ddb.updateItem.mock.calls[0][3] as string, values: ddb.updateItem.mock.calls[0][4] as Record<string, unknown> });

describe('excused late (#2554)', () => {
  beforeEach(() => (academicFlagOn as jest.Mock).mockResolvedValue(false));

  it('the three write schemas and the response carry the flag', () => {
    for (const schema of [createSectionAttendanceSchema, updateSectionAttendanceSchema, bulkSectionAttendanceRecordSchema]) {
      expect(schema.shape.excused.safeParse(true).success).toBe(true);
    }
    expect(sectionAttendanceEntityToDto({ status: 'late', excused: true } as any)).toMatchObject({ status: 'late', excused: true });
    expect(sectionAttendanceEntityToDto({ status: 'late' } as any)).not.toHaveProperty('excused');
  });

  it('bulk: a new mark stores it, as Tardy with the reason', async () => {
    const h = build();
    await h.service.recordBulkSectionAttendance(bulk({ status: 'late', excused: true, excuseReason: 'bus' }), context);
    expect(h.ddb.putItem.mock.calls[0][1]).toMatchObject({ status: 'late', excused: true, attendanceEventCategory: 'Tardy', attendanceEventReason: 'bus' });
  });

  it('bulk: setting only the flag is saved', async () => {
    const h = build({});
    await h.service.recordBulkSectionAttendance(bulk({ status: 'late', excused: true }), context);
    expect(updateOf(h.ddb).values[':excused']).toBe(true);
  });

  it('bulk: a caller that sends no flag keeps it on an unchanged mark', async () => {
    const h = build({ excused: true });
    await h.service.recordBulkSectionAttendance(bulk({ status: 'late' }), context);
    expect(h.ddb.updateItem).not.toHaveBeenCalled();
  });

  it.each([[{ status: 'late', excused: false }], [{ status: 'present' }]])('bulk: %j removes it', async (record) => {
    const h = build({ excused: true });
    await h.service.recordBulkSectionAttendance(bulk(record), context);
    expect(updateOf(h.ddb).expr).toContain('REMOVE excused');
  });

  it.each([['present'], ['absent'], ['excused']])('refuses the flag on a %s mark before anything is written', async (status) => {
    const h = build();
    await expect(h.service.recordBulkSectionAttendance(bulk({ status, excused: true }), context))
      .rejects.toMatchObject({ status: 400, response: { code: 'ATTENDANCE_EXCUSED_NEEDS_LATE' } });
    await expect(h.service.recordSectionAttendance({ schoolId: SCHOOL, sectionId: SECTION, date: DATE, studentId: S1, status, excused: true } as any, context))
      .rejects.toMatchObject({ response: { code: 'ATTENDANCE_EXCUSED_NEEDS_LATE' } });
    expect(h.ddb.putItem).not.toHaveBeenCalled();
  });

  it('single save: a new mark stores it', async () => {
    const h = build();
    await h.service.recordSectionAttendance({ schoolId: SCHOOL, sectionId: SECTION, date: DATE, studentId: S1, status: 'late', excused: true } as any, context);
    expect(h.ddb.putItem.mock.calls[0][1]).toMatchObject({ status: 'late', excused: true });
  });

  it('correction: the flag alone can be set, and is refused on a mark that is not late', async () => {
    const h = build({});
    await h.service.updateSectionAttendance(DATE, SECTION, S1, { excused: true } as any, context, SCHOOL);
    expect(updateOf(h.ddb).values[':excused']).toBe(true);
    const absent = build({ status: 'absent' });
    await expect(absent.service.updateSectionAttendance(DATE, SECTION, S1, { excused: true } as any, context, SCHOOL))
      .rejects.toMatchObject({ response: { code: 'ATTENDANCE_EXCUSED_NEEDS_LATE' } });
  });

  it('correction: leaving late removes it', async () => {
    const h = build({ excused: true });
    await h.service.updateSectionAttendance(DATE, SECTION, S1, { status: 'present' } as any, context, SCHOOL);
    expect(updateOf(h.ddb).expr).toContain('REMOVE excused');
  });

  it('day-state: every write path hands the flag to the writer', async () => {
    const h = build({}, true);
    await h.service.recordBulkSectionAttendance(bulk({ status: 'late', excused: true }), context);
    await h.service.recordSectionAttendance({ schoolId: SCHOOL, sectionId: SECTION, date: DATE, studentId: S1, status: 'late', excused: true } as any, context);
    await h.service.updateSectionAttendance(DATE, SECTION, S1, { excused: false } as any, context, SCHOOL);
    expect(h.writer.write.mock.calls.map((c) => c[2].rows[0].excused)).toEqual([true, true, false]);
  });
});
