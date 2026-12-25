/** The classroom record: who reads it, what it carries, and what a family role reads instead. */
import { createAccessHarness, roleTable, SCHOOL, TENANT } from '../../../../test/access-harness';
import { sectionEntityToDto } from '../common/mappers/section.mapper';
import { assertFamilyOwnStudent } from '../students/family-own-student';
import { SectionsController } from './sections.controller';

const RECORD_FIELDS = [
  'academicYearId', 'classPeriodId', 'closeReason', 'closedAt', 'coTeacherIds', 'courseCode', 'courseId', 'courseName', 'courseOfferingId',
  'createdAt', 'createdBy', 'currentEnrollment', 'educationalEnvironment', 'endDate', 'gradeLevel', 'instructionLanguage', 'isActive',
  'keepsDailyRegister', 'locationId', 'locationRoomNumber', 'maxEnrollment', 'meetingHistory', 'meetings', 'meetingsBeginDate', 'periodName',
  'primaryTeacherId', 'primaryTeacherName', 'roomId', 'roomNumber', 'schoolId', 'sectionId', 'sectionName', 'sectionNumber', 'staff',
  'staffHistory', 'status', 'subjectArea', 'tenantId', 'termId', 'updatedAt', 'updatedBy', 'version',
];

describe('classroom record', () => {
  it('is read by staff of the school, not by family roles or another school', async () => {
    const out = await roleTable(createAccessHarness({ service: 'academics' }), {
      controller: SectionsController, handler: SectionsController.prototype.getSection, params: { id: 'section-1' }, query: { schoolId: SCHOOL },
    }, async () => undefined);

    expect(out.Teacher).toBe('allow');
    expect([out.Parent, out.Student, out.NoRole, out.OtherSchoolRole]).toEqual([403, 403, 403, 403]);
  });

  // A new field fails here: names of students, marks, attendance and contacts belong on their own scoped reads.
  it('carries the classroom fields only, whatever else the stored row holds', () => {
    const row = {
      ...Object.fromEntries(RECORD_FIELDS.map((f) => [f, 'x'])),
      tenantId: TENANT, gradeLevel: '5', keepsDailyRegister: true, coTeacherIds: [], staff: [],
      students: ['x'], studentIds: ['x'], roster: ['x'], grades: ['x'], scores: ['x'], attendance: ['x'], guardians: ['x'], contacts: ['x'],
    };

    expect(Object.keys(sectionEntityToDto(row as never)).sort()).toEqual(RECORD_FIELDS);
  });

  it.each(['Parent', 'Student'])('a %s reads per-student classes for their own student only', async (role) => {
    const dataScope = {
      resolveScope: async () => ({ type: 'student', schoolId: SCHOOL, studentIds: ['own'], role }),
      isStudentInScope: (scope: { studentIds: string[] }, id: string) => scope.studentIds.includes(id),
    };
    const read = (studentId: string) =>
      assertFamilyOwnStudent(dataScope as never, { userId: 'u', tenantId: TENANT, role: 'TenantUser' } as never, studentId, SCHOOL, 'sections', { warn: () => undefined } as never);

    await expect(read('own')).resolves.toEqual({ family: true });
    await expect(read('another')).rejects.toMatchObject({ status: 404 });
  });
});
