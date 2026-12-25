/** The classroom record: its role table, its fields, and the per-student classes read. */
import { createAccessHarness, roleTable, SCHOOL, TENANT } from '../../../../test/access-harness';
import { sectionEntityToDto } from '../common/mappers/section.mapper';
import { SectionEnrollmentService } from './section-enrollment.service';
import { SectionsController } from './sections.controller';

const RECORD_FIELDS = [
  'academicYearId', 'classPeriodId', 'closeReason', 'closedAt', 'coTeacherIds', 'courseCode', 'courseId', 'courseName', 'courseOfferingId',
  'createdAt', 'createdBy', 'currentEnrollment', 'educationalEnvironment', 'endDate', 'gradeLevel', 'instructionLanguage', 'isActive',
  'keepsDailyRegister', 'locationId', 'locationRoomNumber', 'maxEnrollment', 'meetingHistory', 'meetings', 'meetingsBeginDate', 'periodName',
  'primaryTeacherId', 'primaryTeacherName', 'roomId', 'roomNumber', 'schoolId', 'sectionId', 'sectionName', 'sectionNumber', 'staff',
  'staffHistory', 'status', 'subjectArea', 'tenantId', 'termId', 'updatedAt', 'updatedBy', 'version',
];

describe('classroom record', () => {
  it('follows the role table of the school', async () => {
    const out = await roleTable(createAccessHarness({ service: 'academics' }), {
      controller: SectionsController, handler: SectionsController.prototype.getSection, params: { id: 'section-1' }, query: { schoolId: SCHOOL },
    }, async () => undefined);

    expect(out.Teacher).toBe('allow');
    expect([out.Parent, out.Student, out.NoRole, out.OtherSchoolRole]).toEqual([403, 403, 403, 403]);
  });

  // A new field fails here: anything about a student belongs on that student's own read.
  it('carries the classroom fields only, whatever else the stored row holds', () => {
    const row = {
      ...Object.fromEntries(RECORD_FIELDS.map((f) => [f, 'x'])),
      tenantId: TENANT, gradeLevel: '5', keepsDailyRegister: true, coTeacherIds: [], staff: [],
      students: ['x'], studentIds: ['x'], roster: ['x'], grades: ['x'], scores: ['x'], attendance: ['x'], guardians: ['x'], contacts: ['x'],
    };

    expect(Object.keys(sectionEntityToDto(row as never)).sort()).toEqual(RECORD_FIELDS);
  });

  it.each(['Parent', 'Student'])('a %s gets the classes of their own student', async (role) => {
    const service = new SectionEnrollmentService(
      {
        getClient: async () => ({}),
        getItem: async () => ({ primarySchoolId: SCHOOL }),
        queryGSI: async () => ({ items: [], hasMore: false }),
      } as never,
      {} as never,
      {
        resolveScope: async () => ({ type: 'student', schoolId: SCHOOL, studentIds: ['own'], role }),
        isStudentInScope: (scope: { studentIds: string[] }, id: string) => scope.studentIds.includes(id),
      } as never,
      {} as never,
      {} as never,
    );
    const read = (studentId: string) =>
      service.getStudentSections(studentId, 'year-1', { userId: 'u', tenantId: TENANT, role: 'TenantUser' } as never, SCHOOL);

    await expect(read('own')).resolves.toEqual([]);
    await expect(read('another')).rejects.toMatchObject({ status: 404 });
  });
});
