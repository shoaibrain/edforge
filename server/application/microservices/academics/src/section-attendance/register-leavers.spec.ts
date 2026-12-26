/**
 * A classroom's teacher marks and reads the register of a day by who was on
 * the roll that day, not by who is in the classroom now.
 */
import { ForbiddenException } from '@nestjs/common';
import { SectionAttendanceService } from './section-attendance.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const SCHOOL = '33333333-3333-3333-3333-333333333333';
const SECTION = '22222222-2222-2222-2222-222222222222';
const STAYS = '11111111-1111-1111-1111-111111111111';
const LEFT = '11111111-1111-1111-1111-111111111112';
const STRANGER = '11111111-1111-1111-1111-111111111113';
const LAST_DAY = '2027-01-05';
const context = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as any;

const rows = [
  { studentId: STAYS, isActive: true, enrolledAt: '2026-04-14T00:00:00Z' },
  { studentId: LEFT, isActive: false, enrolledAt: '2026-04-14T00:00:00Z', endDate: LAST_DAY, dropReason: 'withdrawn' },
];

function build({ sectionIds = [SECTION], staff = [{ staffId: 'me', classroomPosition: 'TeacherOfRecord' }] as object[], pastRosters = undefined as object[] | undefined } = {}) {
  const marks = [STAYS, LEFT].map((studentId) => ({ studentId, schoolId: SCHOOL, sectionId: SECTION, date: LAST_DAY, status: 'present', version: 1 }));
  const db: any = {
    getClient: jest.fn().mockResolvedValue({}),
    batchGetItems: jest.fn().mockResolvedValue([]),
    putItem: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn().mockResolvedValue(undefined),
    queryGSI: jest.fn(async (_c: unknown, index: string) => ({ items: index === 'GSI3' ? marks : rows, hasMore: false })),
    getItem: jest.fn(async (_c: unknown, _t: unknown, key: string) => (key.startsWith('SECTION#') ? { academicYearId: 'y', courseName: 'Math', staff } : null)),
  };
  const events: any = new Proxy({}, { get: () => jest.fn().mockResolvedValue(undefined) });
  const teacher = { type: 'section', schoolId: SCHOOL, role: 'Teacher', staffId: 'me', sectionIds, studentIds: [STAYS], pastRosters };
  const scope: any = {
    resolveScope: jest.fn().mockResolvedValue(teacher),
    withCover: jest.fn(async (s: unknown) => s),
    isStudentInScope: (s: { studentIds: string[] }, id: string) => s.studentIds.includes(id),
    checkSectionWrite: jest.fn().mockResolvedValue(undefined),
  };
  const service = new SectionAttendanceService(db, events, {} as any, scope, { deriveSchoolAttendance: jest.fn().mockResolvedValue(undefined) } as any, new AcademicAuditService(db));
  jest.spyOn(service as any, 'validateInstructionalDay').mockResolvedValue(undefined);
  jest.spyOn(service as any, 'assertTakesRollCall').mockResolvedValue(undefined);
  jest.spyOn(service as any, 'attendanceYear').mockResolvedValue('y');
  const names = new Map([[LEFT, 'Asha Rai'], [STRANGER, 'Other School']]);
  jest.spyOn(service as any, 'resolveStudentNames').mockImplementation(async (...args: unknown[]) => new Map((args[2] as string[]).filter((id) => names.has(id)).map((id) => [id, names.get(id)!])));
  jest.spyOn(service as any, 'refreshTaken').mockResolvedValue(undefined);
  return { service, db };
}

const save = (date: string, ...ids: string[]) => ({ schoolId: SCHOOL, sectionId: SECTION, date, records: ids.map((studentId) => ({ studentId, status: 'present' })) }) as any;

describe('the register of a day, after a student has left the classroom', () => {
  it('saves the whole register on the student\'s last day, and on an earlier day', async () => {
    for (const date of [LAST_DAY, '2027-01-04']) {
      const { service, db } = build();
      const res = await service.recordBulkSectionAttendance(save(date, STAYS, LEFT), context);
      expect(res.errors).toEqual([]);
      expect(db.putItem).toHaveBeenCalledTimes(2);
    }
  });

  it('after the last day, saves nothing and names who was not in the classroom', async () => {
    const { service, db } = build();
    await expect(service.recordBulkSectionAttendance(save('2027-01-06', STAYS, LEFT), context)).rejects.toMatchObject({
      response: { code: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER', message: 'Asha Rai was not in this classroom on 2027-01-06.', meta: { studentIds: [LEFT] } },
    });
    expect(db.putItem).not.toHaveBeenCalled();
  });

  it('a student never in the classroom is refused the same way, without their name', async () => {
    const { service, db } = build();
    await expect(service.recordBulkSectionAttendance(save(LAST_DAY, STAYS, STRANGER), context)).rejects.toMatchObject({
      response: { code: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER', message: `A student was not in this classroom on ${LAST_DAY}.` },
    });
    expect(db.putItem).not.toHaveBeenCalled();
  });

  it('opens nothing in a classroom the teacher does not have', async () => {
    const { service, db } = build({ sectionIds: ['other'] });
    await expect(service.recordBulkSectionAttendance(save(LAST_DAY, STAYS, LEFT), context)).rejects.toThrow(ForbiddenException);
    expect(db.putItem).not.toHaveBeenCalled();
  });

  it('opens nothing for a day the teacher did not yet teach the classroom', async () => {
    const { service, db } = build({ staff: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord', beginDate: '2027-02-01' }] });
    await expect(service.recordBulkSectionAttendance(save(LAST_DAY, STAYS, LEFT), context)).rejects.toMatchObject({
      response: { code: 'ATTENDANCE_CLASSROOM_NOT_TAUGHT_ON_DATE' },
    });
    expect(db.putItem).not.toHaveBeenCalled();
  });

  it('opens nothing in a classroom of a year that has ended', async () => {
    const { service, db } = build({ pastRosters: [{ sectionId: SECTION, studentIds: [] }] });
    await expect(service.recordBulkSectionAttendance(save(LAST_DAY, STAYS, LEFT), context)).rejects.toThrow(ForbiddenException);
    expect(db.putItem).not.toHaveBeenCalled();
  });

  it('corrects and clears the mark of a student who has since left, for that day', async () => {
    const { service, db } = build();
    db.getItem.mockImplementation(async (_c: unknown, _t: unknown, key: string) => (key.startsWith('SECTION#')
      ? { academicYearId: 'y', staff: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord' }] }
      : { studentId: LEFT, schoolId: SCHOOL, sectionId: SECTION, date: LAST_DAY, status: 'present', version: 1 }));
    db.deleteItem = jest.fn().mockResolvedValue(undefined);
    db.transactWrite = jest.fn().mockResolvedValue(undefined);
    db.getTableName = () => 'tbl';
    await expect(service.updateSectionAttendance(LAST_DAY, SECTION, LEFT, { status: 'absent' } as any, context, SCHOOL)).resolves.toBeDefined();
    await expect(service.clearSectionAttendance(LAST_DAY, SECTION, LEFT, SCHOOL, context)).resolves.toBeUndefined();
  });

  it('shows the mark of a student who has since left on that day', async () => {
    const { service } = build();
    const res = await service.getSectionAttendanceByDate(SECTION, SCHOOL, LAST_DAY, context);
    expect(res.items.map((i) => i.studentId)).toEqual([STAYS, LEFT]);
  });
});
