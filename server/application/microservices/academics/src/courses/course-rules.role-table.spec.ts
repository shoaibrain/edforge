import { createAccessHarness, roleTable, OTHER_SCHOOL, SCHOOL } from '../../../../test/access-harness';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { CoursesController } from './courses.controller';

const COURSE = 'cccccccc-0000-4000-8000-000000000001';

describe('course rule endpoints need courses:view, like the course list (ACAD-2.B02)', () => {
  const list = { controller: CoursesController, handler: CoursesController.prototype.listCourses, query: { schoolId: SCHOOL } };

  it.each([
    ['POST /academics/courses/validate', CoursesController.prototype.validateCourse],
    ['GET /academics/courses/code-availability', CoursesController.prototype.getCodeAvailability],
  ] as const)('%s', async (_route, handler) => {
    const route = { controller: CoursesController, handler, params: { id: COURSE }, query: { schoolId: SCHOOL } };
    const result = await roleTable(createAccessHarness({ service: 'academics' }), route, async () => undefined);
    expect(result).toEqual(await roleTable(createAccessHarness({ service: 'academics' }), list, async () => undefined));
    expect(result).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow',
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 'allow', Student: 'allow',
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });
});

describe('course impact needs courses:view and a staff role at the school', () => {
  it('GET /academics/courses/:id/impact', async () => {
    const h = createAccessHarness({
      service: 'academics',
      guards: new Map([[AcademicAggregatesStaffOnlyGuard, (_r, identity) => new AcademicAggregatesStaffOnlyGuard(identity)]]),
    });
    const route = { controller: CoursesController, handler: CoursesController.prototype.getCourseImpact, params: { id: COURSE }, query: { schoolId: SCHOOL } };
    expect(await roleTable(h, route, async () => undefined)).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow',
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });
});

describe('course usage needs courses:view and a staff role at the school (ACAD-2.B04)', () => {
  it('GET /academics/courses/usage', async () => {
    const h = createAccessHarness({
      service: 'academics',
      guards: new Map([[AcademicAggregatesStaffOnlyGuard, (_r, identity) => new AcademicAggregatesStaffOnlyGuard(identity)]]),
    });
    const route = {
      controller: CoursesController,
      handler: CoursesController.prototype.getCourseUsage,
      query: { schoolId: SCHOOL, academicYearId: 'dddddddd-0000-4000-8000-000000000001' },
    };
    expect(await roleTable(h, route, async () => undefined)).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow',
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });
});

describe('POST /academics/courses/validate evaluates the school it authorized', () => {
  function validateRoute(body: Record<string, unknown>, query?: Record<string, string>) {
    const evaluated: string[] = [];
    const courses = { getCourseEntity: async () => ({ courseId: COURSE }) };
    const rules = {
      evaluate: async (input: { schoolId: string }) => {
        evaluated.push(input.schoolId);
        return { errors: [], warnings: [] };
      },
    };
    const controller = new CoursesController(courses as any, rules as any);
    const route = { controller: CoursesController, handler: CoursesController.prototype.validateCourse, body, query };
    const invoke = (user: any, req: any) => controller.validateCourse(req.body, user, req);
    return { route, invoke, evaluated };
  }

  const createAt = (schoolId: string) => ({ mode: 'create', schoolId, course: { courseName: 'Algebra I' } });

  it('authorizes a create draft by the school in its body, so staff can dry-run without a query string', async () => {
    const v = validateRoute(createAt(SCHOOL));
    expect(await roleTable(createAccessHarness({ service: 'academics' }), v.route, v.invoke)).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow',
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 'allow', Student: 'allow',
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
    expect(new Set(v.evaluated)).toEqual(new Set([SCHOOL]));
  });

  it('a create draft for another school is judged by the caller’s role at that school', async () => {
    const v = validateRoute(createAt(OTHER_SCHOOL));
    expect(await roleTable(createAccessHarness({ service: 'academics' }), v.route, v.invoke)).toEqual({
      TenantAdmin: 'allow', Principal: 403, VicePrincipal: 403, Teacher: 403,
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 'allow',
    });
    expect(new Set(v.evaluated)).toEqual(new Set([OTHER_SCHOOL]));
  });

  it.each([
    ['create', createAt(OTHER_SCHOOL)],
    ['update', { mode: 'update', schoolId: OTHER_SCHOOL, courseId: COURSE, course: {} }],
  ])('a %s naming conflicting schoolId in query vs body is refused at PermissionGuard (400) for every role, and nothing is evaluated (B1)', async (_mode, body) => {
    const v = validateRoute(body, { schoolId: SCHOOL });
    expect(await roleTable(createAccessHarness({ service: 'academics' }), v.route, v.invoke)).toEqual({
      TenantAdmin: 400, Principal: 400, VicePrincipal: 400, Teacher: 400,
      Accountant: 400, Staff: 400, Counselor: 400, Nurse: 400, Parent: 400, Student: 400,
      NoRole: 400, InactiveRole: 400, ExpiredRole: 400, OtherSchoolRole: 400,
    });
    expect(v.evaluated).toEqual([]);
  });
});
