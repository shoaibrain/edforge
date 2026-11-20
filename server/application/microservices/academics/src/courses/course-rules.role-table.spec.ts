import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { CoursesController } from './courses.controller';

const COURSE = 'cccccccc-0000-4000-8000-000000000001';

describe('course rule endpoints need courses:view, like the course list (ACAD-2.B02)', () => {
  const list = { controller: CoursesController, handler: CoursesController.prototype.listCourses, query: { schoolId: SCHOOL } };

  it.each([
    ['POST /academics/courses/validate', CoursesController.prototype.validateCourse],
    ['GET /academics/courses/code-availability', CoursesController.prototype.getCodeAvailability],
    ['GET /academics/courses/:id/impact', CoursesController.prototype.getCourseImpact],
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
