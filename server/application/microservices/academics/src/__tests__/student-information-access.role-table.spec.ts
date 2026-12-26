/**
 * Who may read which student paper, and whose student. Each row states the
 * access policy for one kind of information; change a row only when the policy
 * changes.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { canReadDocument, documentTypesFor, type DocumentActorRole, type DocumentRelation, type DocumentTypeId } from '@aibrains/shared-types';
import { DataScopeService } from '../common/services/data-scope.service';
import { StudentsService } from '../students/students.service';

const STAFF: DocumentActorRole[] = ['Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Counselor', 'Nurse', 'Staff'];

const PAPERS: [DocumentTypeId, DocumentActorRole[], DocumentRelation[]][] = [
  ['photo', ['Principal', 'VicePrincipal'], ['class_teacher', 'own_child', 'self']],
  ['birth_certificate', ['Principal', 'VicePrincipal'], ['own_child']],
  ['transfer_certificate', ['Principal', 'VicePrincipal'], ['own_child']],
  ['admission_form', ['Principal', 'VicePrincipal'], ['own_child']],
  ['guardian_id', ['Principal', 'VicePrincipal'], []],
  ['medical', ['Nurse', 'Principal'], ['own_child']],
  ['counselor_note', ['Counselor', 'Principal'], []],
  ['issued_document', ['Principal', 'VicePrincipal'], ['own_child', 'self']],
  ['student_other', ['Principal', 'VicePrincipal'], []],
];

it('has a row for every student paper type', () => {
  expect(PAPERS.map(([type]) => type).sort()).toEqual([...documentTypesFor('student')].sort());
});

describe.each(PAPERS)('student paper: %s', (type, roles, relations) => {
  it('opens for these staff roles only', () => {
    expect(STAFF.filter((role) => canReadDocument(type, [role])).sort()).toEqual([...roles].sort());
  });

  it('opens by relation to the student for these only', () => {
    const open = (['class_teacher', 'own_child', 'self'] as const).filter((r) => canReadDocument(type, [], r));
    expect(open).toEqual(relations);
  });
});

const SCHOOL = 'school-1';
const record = (studentId: string, guardianUserId: string, portalUserId?: string) => ({
  studentId, entityType: 'STUDENT', tenantId: 't', entityKey: `STUDENT#${studentId}`, primarySchoolId: SCHOOL, portalUserId,
  firstName: 'Made', lastName: 'Up', status: 'active', guardians: [{ guardianId: `g-${studentId}`, userId: guardianUserId }],
});
const STUDENTS = [record('class-kid', 'someone'), record('own-child', 'parent-1'), record('self-kid', 'someone', 'student-1'), record('other-kid', 'someone')];

function students(userId: string, role: string) {
  const ddb = {
    getClient: jest.fn(async () => ({})),
    getTableName: () => 'academics',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => STUDENTS.find((s) => key.endsWith(s.studentId)) ?? null),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) =>
      ({ items: prefix === 'GUARDIAN_LINK#parent-1#' ? [{ studentId: 'own-child', userId: 'parent-1' }] : [], hasMore: false })),
    queryGSI: jest.fn(async (...args: unknown[]) => {
      const sk = args[3] as string;
      if (sk === 'SECTION#') return { items: [{ sectionId: 'sec-1', primaryTeacherId: 'staff-1', isActive: true }], hasMore: false };
      if (sk === 'SEC_ENROLL#sec-1#') return { items: [{ studentId: 'class-kid' }], hasMore: false };
      if (sk === 'STUDENT#') return { items: STUDENTS, hasMore: false };
      return { items: [], hasMore: false };
    }),
    batchGetItems: jest.fn(async () => []),
  };
  const identity = {
    getUserRole: jest.fn(async () => ({ role, staffId: 'staff-1' })),
    getTenantTimezone: jest.fn(async () => 'UTC'),
    getAcademicYears: jest.fn(async () => []),
  };
  const service = new (StudentsService as unknown as new (...a: unknown[]) => StudentsService)(
    ddb, {}, identity, {}, new DataScopeService(identity as never, ddb as never), { getStudentEnrollmentHistory: async () => [] }, {}, {}, {});
  const context = { tenantId: 't', userId, email: `${userId}@example.test`, role: 'TenantUser', jwtToken: 'jwt', username: userId } as never;
  return { service, context };
}

describe.each([
  ['Teacher', 'teacher-1', 'class-kid'],
  ['Parent', 'parent-1', 'own-child'],
  ['Student', 'student-1', 'self-kid'],
])('whose student: %s', (role, userId, mine) => {
  it.each(['getStudent', 'getStudentProfile'] as const)('%s opens their own student and no other', async (method) => {
    const { service, context } = students(userId, role);
    const opened: string[] = [];
    for (const { studentId } of STUDENTS) {
      await service[method](studentId, context, SCHOOL).then(() => opened.push(studentId), (e: { status?: number }) => expect(e.status).toBe(404));
    }
    expect(opened).toEqual([mine]);
  });
});
