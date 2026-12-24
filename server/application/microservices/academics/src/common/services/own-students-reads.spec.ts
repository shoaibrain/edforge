/**
 * A teacher reads only the students of their own classrooms, and a parent only
 * their own children. Runs the real DataScopeService behind the real
 * per-student reads, over one small school:
 *
 *   the teacher's classroom holds `class-kid`; the parent's child is
 *   `own-child`; `other-kid` is neither.
 */
import { DataScopeService } from './data-scope.service';
import { StudentsService } from '../../students/students.service';
import { GradesService } from '../../grades/grades.service';
import { AttendanceService } from '../../attendance/attendance.service';
import { SectionAttendanceService } from '../../section-attendance/section-attendance.service';
import type { RequestContext } from '../entities';

const SCHOOL = 'school-1';
const YEAR = 'year-1';

const student = (studentId: string, guardianUserId: string) => ({
  studentId, entityType: 'STUDENT', tenantId: 't', entityKey: `STUDENT#${studentId}`, primarySchoolId: SCHOOL,
  firstName: 'Test', lastName: studentId, status: 'active', guardians: [{ guardianId: `g-${studentId}`, userId: guardianUserId }],
});
const students = [student('class-kid', 'someone'), student('own-child', 'parent-1'), student('other-kid', 'someone-else')];

function fakeDynamo() {
  const rowFor = (studentId: string) => ({ tenantId: 't', studentId, schoolId: SCHOOL, academicYearId: YEAR, date: '2026-12-01', status: 'present', sectionId: 'sec-1', courseId: 'c-1', termId: 'term-1', numericGrade: 80, letterGrade: 'A', isFinal: true, assignments: [] });
  const named = (key: string) => students.find((s) => key.includes(s.studentId));
  return {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'academics',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => students.find((s) => key.endsWith(s.studentId)) ?? null),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) =>
      prefix === 'GUARDIAN_LINK#parent-1#' ? { items: [{ studentId: 'own-child', userId: 'parent-1' }], hasMore: false } : { items: [], hasMore: false }),
    queryGSI: jest.fn(async (...args: any[]) => {
      const [, index, pk, sk] = args as [unknown, string, string, string];
      if (index === 'GSI2') {
        const s = named(pk);
        return { items: s ? [rowFor(s.studentId)] : [], hasMore: false };
      }
      if (sk === 'SECTION#') return { items: [{ sectionId: 'sec-1', primaryTeacherId: 'staff-1' }], hasMore: false };
      if (sk === 'SEC_ENROLL#sec-1#') return { items: [{ studentId: 'class-kid' }], hasMore: false };
      if (sk === 'STUDENT#') return { items: students, hasMore: false };
      return { items: [], hasMore: false };
    }),
    queryGSI2: jest.fn(async (_c: unknown, pk: string) => {
      const s = named(pk);
      return { items: s ? [rowFor(s.studentId)] : [], hasMore: false };
    }),
    queryGSI2Range: jest.fn(async (_c: unknown, pk: string) => {
      const s = named(pk);
      return s ? [rowFor(s.studentId)] : [];
    }),
  };
}

function build(userId: string, role: 'Teacher' | 'Parent') {
  const dynamo = fakeDynamo();
  const identity: any = {
    getUserRole: jest.fn().mockResolvedValue(role === 'Teacher' ? { role, staffId: 'staff-1' } : { role }),
    getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
    getAcademicYears: jest.fn().mockResolvedValue([]),
  };
  const scope = new DataScopeService(identity, dynamo as never);
  const context = { tenantId: 't', userId, email: `${userId}@example.com`, role: 'TenantUser', jwtToken: 'jwt' } as RequestContext;
  return {
    context,
    students: new (StudentsService as any)(dynamo, {}, {}, {}, scope, {}, {}, {}, {}) as StudentsService,
    grades: new (GradesService as any)(dynamo, {}, {}, scope, {}) as GradesService,
    attendance: new (AttendanceService as any)(dynamo, {}, {}, scope) as AttendanceService,
    sectionAttendance: new (SectionAttendanceService as any)(dynamo, {}, {}, scope, {}, {}) as SectionAttendanceService,
  };
}

describe.each([
  ['a Teacher', 'teacher-1', 'Teacher' as const, 'class-kid', ['own-child', 'other-kid']],
  ['a Parent', 'parent-1', 'Parent' as const, 'own-child', ['class-kid', 'other-kid']],
])('%s reads only their own students', (_who, userId, role, mine, others) => {
  it('reads their own student', async () => {
    const s = build(userId, role);
    await expect(s.students.getStudent(mine, s.context, SCHOOL)).resolves.toMatchObject({ studentId: mine });
    await expect(s.grades.getStudentGrades(mine, YEAR, s.context, undefined, SCHOOL)).resolves.toHaveLength(1);
    await expect(s.attendance.getStudentAttendance(mine, '2026-12-01', '2026-12-31', s.context, SCHOOL)).resolves.toHaveLength(1);
    await expect(s.sectionAttendance.getStudentSectionAttendance(mine, s.context, undefined, '2026-12-01', '2026-12-31', SCHOOL)).resolves.toHaveLength(1);
  });

  it.each(others)('is refused every read of %s, with and without a school named', async (other) => {
    const s = build(userId, role);
    for (const school of [SCHOOL, undefined]) {
      await expect(s.students.getStudent(other, s.context, school)).rejects.toMatchObject({ status: 404 });
      await expect(s.students.getStudentProfile(other, s.context, school)).rejects.toMatchObject({ status: 404 });
      await expect(s.grades.getStudentGrades(other, YEAR, s.context, undefined, school)).resolves.toEqual([]);
      await expect(s.attendance.getStudentAttendance(other, '2026-12-01', '2026-12-31', s.context, school)).resolves.toEqual([]);
      await expect(s.sectionAttendance.getStudentSectionAttendance(other, s.context, undefined, '2026-12-01', '2026-12-31', school)).resolves.toEqual([]);
    }
  });

  it('lists only their own students', async () => {
    const s = build(userId, role);
    const page: any = await s.students.listStudents(SCHOOL, s.context);
    expect((page.items ?? page.data).map((i: any) => i.studentId)).toEqual([mine]);
  });
});
