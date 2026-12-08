/**
 * `resolveLinkedScope` and `GET /academics/students?linked=true` (#715).
 *
 * Runs the real DataScopeService (and the real StudentsService list path)
 * over a small in-memory school, so a multi-role caller is resolved exactly
 * as production resolves it: the role scope from identity, the class from
 * the section enrolments, the children from the guardian records.
 *
 *   school-1: child-of-user (guardian user-1), class-kid-a and class-kid-b
 *   (in the teacher's section), other-kid, self-kid (portal user user-2).
 */
import { DataScopeService } from './data-scope.service';
import { StudentsService } from '../../students/students.service';
import type { RequestContext } from '../entities';

const SCHOOL = 'school-1';
const cursor = (n: number) => Buffer.from(JSON.stringify({ page: n })).toString('base64');

const students = [
  { studentId: 'child-of-user', entityType: 'STUDENT', primarySchoolId: SCHOOL, guardians: [{ guardianId: 'g1', userId: 'user-1' }], email: 'user@school.org' },
  { studentId: 'class-kid-a', entityType: 'STUDENT', guardians: [{ guardianId: 'g2', userId: 'someone-else' }] },
  { studentId: 'class-kid-b', entityType: 'STUDENT' },
  { studentId: 'other-kid', entityType: 'STUDENT', email: 'user@school.org' },
  { studentId: 'self-kid', entityType: 'STUDENT', portalUserId: 'user-2', email: 'self@school.org' },
];

function fakeDynamo(onePage = false) {
  // The first page carries class-kid-a only; child-of-user arrives on the
  // second, so a resolver that reads one page misses it.
  const pageTwo = [students[0], ...students.slice(2)];
  const queryGSI = jest.fn(async (...args: any[]) => {
    const sk: string = args[3];
    const startKey = args[10];
    if (sk === 'SECTION#') return { items: [{ sectionId: 'sec-1', primaryTeacherId: 'staff-1' }], hasMore: false };
    if (sk === 'SEC_ENROLL#sec-1#') {
      return { items: [{ studentId: 'class-kid-a' }, { studentId: 'class-kid-b' }], hasMore: false };
    }
    if (sk === 'STUDENT#') {
      if (onePage) return { items: students, hasMore: false };
      return startKey
        ? { items: pageTwo, hasMore: false }
        : { items: [students[1]], hasMore: true, lastEvaluatedKey: cursor(1) };
    }
    return { items: [], hasMore: false };
  });
  // The parent's guardian link rows (CORE-5.B05).
  const query = jest.fn(async (_c: unknown, _t: string, prefix: string) =>
    prefix === 'GUARDIAN_LINK#user-1#' ? { items: [{ studentId: 'child-of-user', userId: 'user-1' }], hasMore: false } : { items: [], hasMore: false });
  return {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI,
    query,
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) =>
      students.find(s => key.endsWith(s.studentId)) ?? null,
    ),
  };
}

function ctx(userId: string, role: string, email = 'user@school.org'): RequestContext {
  return { tenantId: 'tenant-1', userId, email, role, jwtToken: 'jwt', username: userId } as RequestContext;
}

function build(roleAtSchool: { role: string; staffId?: string } | null, onePage = false) {
  const dynamo = fakeDynamo(onePage);
  const identity: any = { getUserRole: jest.fn().mockResolvedValue(roleAtSchool), getStaffByEmail: jest.fn() };
  const scope = new DataScopeService(identity, dynamo as any);
  const studentsService = new (StudentsService as any)(dynamo, {}, {}, {}, scope, {}, {}, {}, {}) as StudentsService;
  return { scope, studentsService, identity, dynamo };
}

const ids = (items: Array<{ studentId?: string; id?: string }>) =>
  items.map(i => i.studentId ?? i.id).sort();

describe('DataScopeService.resolveLinkedScope (#715)', () => {
  it('Teacher+Parent: the role scope is the class; the linked scope is their own child, not the class', async () => {
    const { scope } = build({ role: 'Teacher', staffId: 'staff-1' });

    const roleScope = await scope.resolveScope('user-1', SCHOOL, ctx('user-1', 'StandardUser'));
    expect(roleScope.type).toBe('section');
    expect([...(roleScope.studentIds ?? [])].sort()).toEqual(['class-kid-a', 'class-kid-b']);

    const linked = await scope.resolveLinkedScope('user-1', SCHOOL, ctx('user-1', 'StandardUser'));
    expect(linked).toMatchObject({ type: 'student', schoolId: SCHOOL });
    expect(linked.studentIds).toEqual(['child-of-user']);
  });

  it('Staff+Parent: the role scope is the whole school; the linked scope is only their children', async () => {
    const { scope } = build({ role: 'Staff' });

    expect((await scope.resolveScope('user-1', SCHOOL, ctx('user-1', 'StandardUser'))).type).toBe('school');
    const linked = await scope.resolveLinkedScope('user-1', SCHOOL, ctx('user-1', 'StandardUser'));
    expect(linked.studentIds).toEqual(['child-of-user']);
  });

  it('Parent only: the linked scope equals the parent scope', async () => {
    const { scope } = build({ role: 'Parent' });

    const parentScope = await scope.resolveScope('user-1', SCHOOL, ctx('user-1', 'StandardUser'));
    const linked = await scope.resolveLinkedScope('user-1', SCHOOL, ctx('user-1', 'StandardUser'));
    expect(parentScope.studentIds).toEqual(['child-of-user']);
    expect(linked.studentIds).toEqual(parentScope.studentIds);
  });

  it('needs no role lookup at all', async () => {
    const { scope, identity } = build({ role: 'Teacher', staffId: 'staff-1' });
    await scope.resolveLinkedScope('user-1', SCHOOL, ctx('user-1', 'StandardUser'));
    expect(identity.getUserRole).not.toHaveBeenCalled();
  });

  it('a Student is linked to their own record by portal user only; an email never links a record', async () => {
    const { scope } = build({ role: 'Student' });

    expect((await scope.resolveLinkedScope('user-2', SCHOOL, ctx('user-2', 'Student', 'self@school.org'))).studentIds)
      .toEqual(['self-kid']);
    // Matching email, no portal user or guardian link: nothing.
    expect((await scope.resolveLinkedScope('user-9', SCHOOL, ctx('user-9', 'Student', 'USER@school.org'))).studentIds)
      .toEqual([]);
    // A parent who shares an email with a child's record gets only their guardian links.
    expect((await scope.resolveLinkedScope('user-1', SCHOOL, ctx('user-1', 'StandardUser'))).studentIds)
      .toEqual(['child-of-user']);
  });

  it('reads every page of the school', async () => {
    const { scope, dynamo } = build(null);
    const linked = await scope.resolveLinkedScope('user-1', SCHOOL, ctx('user-1', 'StandardUser'));
    expect(linked.studentIds).toEqual(['child-of-user']);
    const studentCalls = dynamo.queryGSI.mock.calls.filter(c => c[3] === 'STUDENT#');
    expect(studentCalls).toHaveLength(2);
    expect(studentCalls[1][10]).toEqual({ page: 1 });
  });

  it('a failed read is 503 SCOPE_UNAVAILABLE, never an empty scope (CORE-5.B06)', async () => {
    const { scope, dynamo } = build(null);
    dynamo.queryGSI.mockRejectedValue(new Error('throttled'));
    await expect(scope.resolveLinkedScope('user-1', SCHOOL, ctx('user-1', 'StandardUser'))).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({ code: 'SCOPE_UNAVAILABLE' }),
    });
  });
});

describe('StudentsService.listStudents with linkedOnly (#715)', () => {
  it('Teacher+Parent: the list holds their own child only', async () => {
    const { studentsService } = build({ role: 'Teacher', staffId: 'staff-1' });
    const result = await studentsService.listStudents(SCHOOL, ctx('user-1', 'StandardUser'), 500, undefined, {}, { linkedOnly: true });
    expect(ids(result.items as any)).toEqual(['child-of-user']);
  });

  it('Staff+Parent: the list holds their children, not the school', async () => {
    const { studentsService } = build({ role: 'Staff' });
    const result = await studentsService.listStudents(SCHOOL, ctx('user-1', 'StandardUser'), 500, undefined, {}, { linkedOnly: true });
    expect(ids(result.items as any)).toEqual(['child-of-user']);
  });

  it('no linked student: an empty list, without listing the school', async () => {
    const { studentsService, dynamo } = build({ role: 'Staff' });
    const result = await studentsService.listStudents(SCHOOL, ctx('user-7', 'StandardUser'), 500, undefined, {}, { linkedOnly: true });
    expect(result).toEqual({ items: [], lastEvaluatedKey: undefined, hasMore: false });
    expect(dynamo.getItem).not.toHaveBeenCalled();
  });

  it('without linkedOnly the list keeps the role scope (Teacher → the class)', async () => {
    const { studentsService } = build({ role: 'Teacher', staffId: 'staff-1' }, true);
    const result = await studentsService.listStudents(SCHOOL, ctx('user-1', 'StandardUser'), 500);
    expect(ids(result.items as any)).toEqual(['class-kid-a', 'class-kid-b']);
  });
});
