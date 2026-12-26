import { Reflector } from '@nestjs/core';
import { PermissionGuard } from './guards/permission.guard';
import { DataScopeService } from './services/data-scope.service';
import { EntityKeyBuilder } from './entities/base.entity';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { GradesService } from '../grades/grades.service';
import { ExamCoursesService } from '../exams/exam-courses.service';
import { ExamCoursesController } from '../exams/exam-courses.controller';
import { SectionAttendanceService } from '../section-attendance/section-attendance.service';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { isAtCheckedSchool } from './school-boundary';

jest.mock('@app/logger', () => ({ AuditLoggerService: jest.fn().mockImplementation(() => ({ logPermissionDenied: jest.fn() })) }));

// Made-up data. School A is the caller's school; school B is another school in the same tenant.
const A = 'school-a', B = 'school-b', T = 'tenant-1';
const ctx: any = { userId: 'user-a', tenantId: T, role: 'StandardUser', jwtToken: 't' };

function db(seed: any[]) {
  const items = new Map<string, any>(seed.map((i) => [i.entityKey, i]));
  const writes: any[] = [];
  return {
    items, writes,
    getClient: async () => ({}),
    getTableName: () => 'table',
    getItem: async (_c: any, _t: string, k: string) => items.get(k),
    deleteItem: async (...a: any[]) => { writes.push({ deleted: a[2] }); },
    updateItemWithCondition: async (...a: any[]) => { writes.push({ updated: a.slice(2) }); },
    updateItem: async (_c: any, _t: string, k: string, expr: string, values: any) => { writes.push({ k, expr, values }); return items.get(k); },
    putItem: async (_c: any, item: any) => { writes.push({ put: item }); },
    queryGSI: async (_c: any, index: string, pk: string, sk: string) => ({
      items: [...items.values()].filter((i) => index === 'GSI2' && i.gsi2pk === pk && String(i.gsi2sk).startsWith(sk)),
    }),
  } as any;
}
/** The caller has a school-wide role at A and no role anywhere else. */
const scopeAtA = (store?: any) => Object.assign(Object.create(DataScopeService.prototype), {
  dynamoDBClient: store,
  logger: { debug() {}, warn() {}, log() {} },
  resolveScope: async (_u: string, schoolId: string) => {
    if (schoolId !== A) throw new Error('no role at that school');
    return { type: 'school', schoolId: A, role: 'Principal' };
  },
});
async function guardAllows(handler: any, request: any) {
  const identity: any = { checkPermission: jest.fn(async (_u: string, _r: string, _a: string, schoolId: string) => ({ allowed: schoolId === A })) };
  const guard = new PermissionGuard(new Reflector(), identity);
  const context: any = {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => handler, getClass: () => ExamCoursesController,
  };
  return guard.canActivate(context);
}
const user = { userId: 'user-a', tenantId: T, globalRole: 'StandardUser', email: 'a@example.test' };


/** The school the handler is given: the guard runs, then every custom parameter decorator. */
async function checkedSchoolFor(handler: 'updateExamCourse' | 'removeExamCourse', request: any): Promise<string | undefined> {
  await guardAllows(ExamCoursesController.prototype[handler], request);
  const args: Record<string, any> = Reflect.getMetadata(ROUTE_ARGS_METADATA, ExamCoursesController, handler);
  const http: any = { switchToHttp: () => ({ getRequest: () => request }) };
  const values = Object.entries(args)
    .filter(([key, arg]) => key.includes('__customRouteArgs__') && arg.index === (handler === 'updateExamCourse' ? 5 : 4))
    .map(([, arg]) => arg.factory(arg.data, http));
  expect(values).toHaveLength(1);
  return values[0];
}

describe('a write stays at the school the caller was checked at', () => {
  it('matches the record to the school; only a tenant admin may name none', () => {
    expect(isAtCheckedSchool({ schoolId: A }, A, ctx)).toBe(true);
    expect(isAtCheckedSchool({ schoolId: B }, A, ctx)).toBe(false);
    expect(isAtCheckedSchool({ schoolId: B }, A, { role: 'TenantAdmin' })).toBe(false);
    expect(isAtCheckedSchool({ schoolId: B }, undefined, ctx)).toBe(false);
    expect(isAtCheckedSchool({ schoolId: B }, undefined, { role: 'TenantAdmin' })).toBe(true);
    expect(isAtCheckedSchool(undefined, undefined, { role: 'TenantAdmin' })).toBe(false);
  });

  describe('enrolment', () => {
    const run = async (student: any, opts: { rightAtB?: boolean; role?: string; pastAtA?: boolean } = {}) => {
      const studentKey = EntityKeyBuilder.student('student-1');
      const store = db([
        { entityKey: studentKey, studentId: 'student-1', firstName: 'Made', lastName: 'Up', status: 'active', ...student },
        ...(opts.pastAtA ? [{ entityKey: 'enr-a', gsi2pk: 'student-1', gsi2sk: 'ENROLLMENT#year-0#x', schoolId: A, status: 'withdrawn' }] : []),
      ]);
      const scope: any = scopeAtA();
      scope.dynamoDBClient = store;
      const identity: any = {
        getAcademicYears: async () => [{ yearId: 'year-a', status: 'active', startDate: '2026-01-01', endDate: '2027-12-31' }],
        checkPermission: jest.fn(async () => ({ allowed: !!opts.rightAtB })),
      };
      const audit: any = { put: jest.fn(async () => {}) };
      const svc: any = new EnrollmentService(store, identity, scope, { publishEnrollmentCompleted: async () => {} } as any, {} as any, audit);
      svc.financeWebhooks = { send: jest.fn(async () => {}) };
      const dto: any = { studentId: 'student-1', schoolId: A, academicYearId: 'year-a', gradeLevel: '5', enrollmentDate: '2026-12-25' };
      const result = svc.createEnrollment(dto, { ...ctx, role: opts.role ?? ctx.role });
      return { result, store, audit, identity, svc };
    };

    it('refuses another school\'s student and writes nothing', async () => {
      const { result, store, audit, svc } = await run({ primarySchoolId: B });
      await expect(result).rejects.toMatchObject({ status: 404 });
      expect(store.writes).toHaveLength(0);
      expect(audit.put).not.toHaveBeenCalled();
      expect(svc.financeWebhooks.send).not.toHaveBeenCalled();
    });

    it('refuses a student who left the other school and was never here', async () => {
      const { result } = await run({ primarySchoolId: B, status: 'withdrawn' });
      await expect(result).rejects.toMatchObject({ status: 404 });
    });

    it.each(['active', 'pending', 'suspended'])('refuses to pull back a %s student who was once here', async (status) => {
      const { result, store } = await run({ primarySchoolId: B, status }, { pastAtA: true });
      await expect(result).rejects.toMatchObject({ status: 404 });
      expect(store.writes).toHaveLength(0);
    });

    it.each(['withdrawn', 'transferred', 'graduated', 'inactive'])('enrols a %s student who was here before', async (status) => {
      const { result, audit } = await run({ primarySchoolId: B, status }, { pastAtA: true });
      await result;
      expect(audit.put).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a student of this school, or one transferred here', { primarySchoolId: A }, {}],
      ['a student with no school yet', {}, {}],
      ['staff with the same right at the other school', { primarySchoolId: B }, { rightAtB: true }],
      ['a tenant admin', { primarySchoolId: B }, { role: 'TenantAdmin' }],
    ])('enrols %s', async (_name, student, opts) => {
      const { result, audit } = await run(student, opts);
      await result;
      expect(audit.put).toHaveBeenCalledTimes(1);
    });

    it('asks about the right at the student\'s own school', async () => {
      const { result, identity } = await run({ primarySchoolId: B }, { rightAtB: true });
      await result;
      expect(identity.checkPermission).toHaveBeenCalledWith('user-a', 'enrollment', 'create', B, expect.anything());
    });
  });

  describe('gradebook', () => {
    const setup = (gradeSchool: string | null, studentSchool = A) => {
      const key = EntityKeyBuilder.grade('student-1', 'course-1', 'term-1');
      const store = db([
        { entityKey: EntityKeyBuilder.student('student-1'), studentId: 'student-1', primarySchoolId: studentSchool },
        ...(gradeSchool === null ? [] : [{ entityKey: key, schoolId: gradeSchool, studentId: 'student-1', courseId: 'course-1', termId: 'term-1', isFinal: false, version: 1,
          gsi2sk: 'GRADE#year-1#term-1#course-1',
          assignments: [{ assignmentId: 'as-1', assignmentName: 'Test 1', earnedPoints: 90, possiblePoints: 100 }] }]),
      ]);
      const audit: any = { put: jest.fn(async (...a: any[]) => { store.writes.push(a.slice(2)); }), update: jest.fn(async (...a: any[]) => { store.writes.push(a.slice(2)); }), commit: jest.fn(async (_c: any, _x: any, w: any[]) => { store.writes.push(...w); }) };
      const svc: any = new GradesService(store, { publishGradeRecorded: async () => {}, publishGradeBulkRecorded: async () => {} } as any,
        { getDefaultPolicyEntity: async () => null } as any, scopeAtA(store), audit);
      return { store, svc };
    };
    const single = { studentId: 'student-1', schoolId: A, courseId: 'course-1', termId: 'term-1', academicYearId: 'year-1', teacherId: 'x',
      assignment: { assignmentId: 'as-1', assignmentName: 'Test 1', assignmentType: 'test', earnedPoints: 5, possiblePoints: 100 } };

    it('refuses another school\'s mark and writes nothing', async () => {
      const { store, svc } = setup(B);
      await expect(svc.recordAssignmentGrade(single, ctx)).rejects.toMatchObject({ status: 404 });
      expect(store.writes).toHaveLength(0);
    });

    it('reports it per student on a bulk record and writes nothing', async () => {
      const { store, svc } = setup(B);
      const out = await svc.recordBulkGrades({ ...single, grades: [{ studentId: 'student-1', earnedPoints: 5 }] }, ctx);
      expect(out.recorded).toBe(0);
      expect(out.errors).toHaveLength(1);
      expect(store.writes).toHaveLength(0);
    });

    it('starts no new row for another school\'s student', async () => {
      const { store, svc } = setup(null, B);
      await expect(svc.recordAssignmentGrade(single, ctx)).rejects.toMatchObject({ status: 404 });
      expect(store.writes).toHaveLength(0);
    });

    it('starts a new row for this school\'s own student', async () => {
      const { store, svc } = setup(null);
      await svc.recordAssignmentGrade(single, ctx).catch(() => {});
      expect(JSON.stringify(store.writes)).toContain('"earnedPoints":5');
    });

    it('records a mark at the grade\'s own school', async () => {
      const { store, svc } = setup(A);
      await svc.recordAssignmentGrade(single, ctx).catch(() => {});
      expect(JSON.stringify(store.writes)).toContain('"earnedPoints":5');
    });
  });

  describe('section attendance', () => {
    const setup = () => {
      const key = EntityKeyBuilder.sectionAttendance('2026-12-25', 'section-b', 'student-1');
      const store = db([{ entityKey: key, schoolId: B, sectionId: 'section-b', studentId: 'student-1', date: '2026-12-25', status: 'present', version: 1 }]);
      const scope: any = { resolveScope: jest.fn(async () => { throw new Error('past the school check'); }) };
      const svc = new SectionAttendanceService(store, {} as any, {} as any, scope, {} as any, {} as any);
      return { store, scope, svc };
    };

    it('refuses a mark of another school than the one the caller was checked at', async () => {
      const { store, scope, svc } = setup();
      await expect(svc.updateSectionAttendance('2026-12-25', 'section-b', 'student-1', { status: 'absent' } as any, ctx, A))
        .rejects.toMatchObject({ status: 404 });
      expect(scope.resolveScope).not.toHaveBeenCalled();
      expect(store.writes).toHaveLength(0);
    });

    it('goes on for staff of two schools checked at the mark\'s own school', async () => {
      const { scope, svc } = setup();
      await expect(svc.updateSectionAttendance('2026-12-25', 'section-b', 'student-1', { status: 'absent' } as any, ctx, B))
        .rejects.toThrow('past the school check');
      expect(scope.resolveScope).toHaveBeenCalledWith('user-a', B, ctx);
    });
  });

  describe('exam subjects', () => {
    const setup = (examSchool: string) => {
      const ecKey = EntityKeyBuilder.examCourse('exam-1', 'ec-1');
      const store = db([
        { entityKey: ecKey, examId: 'exam-1', examCourseId: 'ec-1', schoolId: examSchool, courseId: 'c', maxMarks: 100, passingMarks: 40, version: 1 },
        { entityKey: EntityKeyBuilder.exam(examSchool, 'exam-1'), examId: 'exam-1', schoolId: examSchool, status: 'draft', isActive: true },
      ]);
      const svc = new ExamCoursesService(store, { publishExamCourseRemoved: async () => {}, publishExamCourseUpdated: async () => {} } as any, { check: async () => {}, assertAligned: async () => {} } as any);
      return { store, svc };
    };
    const request = (method: string, body: any, query: any = {}) =>
      ({ user, method, params: { examId: 'exam-1', examCourseId: 'ec-1' }, query, body, headers: {}, path: '/x' });

    it.each(['updateExamCourse', 'removeExamCourse'] as const)('%s is given the school the guard approved, from the body or the query', async (handler) => {
      await expect(checkedSchoolFor(handler, request('PATCH', { schoolId: A }))).resolves.toBe(A);
      await expect(checkedSchoolFor(handler, request('PATCH', {}, { schoolId: A }))).resolves.toBe(A);
    });

    it('refuses another school\'s subject and writes nothing', async () => {
      const { store, svc } = setup(B);
      await expect(svc.removeExamCourse('exam-1', 'ec-1', ctx, A)).rejects.toMatchObject({ status: 404 });
      await expect(svc.updateExamCourse('exam-1', 'ec-1', { maxMarks: 50 } as any, ctx, A)).rejects.toMatchObject({ status: 404 });
      await expect(svc.removeExamCourse('exam-1', 'ec-1', ctx, undefined)).rejects.toMatchObject({ status: 404 });
      expect(store.writes).toHaveLength(0);
    });

    it.each([
      ['staff checked at its school', A, A, ctx],
      ['staff of two schools, checked at the other one', B, B, ctx],
      ['a tenant admin naming none', B, undefined, { ...ctx, role: 'TenantAdmin' }],
    ])('removes a subject for %s', async (_name, examSchool, checked, context) => {
      const { store, svc } = setup(examSchool as string);
      await svc.removeExamCourse('exam-1', 'ec-1', context as any, checked as string | undefined);
      expect(store.writes.length).toBeGreaterThan(0);
    });
  });
});
