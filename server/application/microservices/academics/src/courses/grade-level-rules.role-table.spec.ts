import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { GradeLevelRulesController } from './grade-level-rules.controller';

describe('grade-level rules permissions (ACAD-2.B08)', () => {
  const route = (handler: (...args: never[]) => unknown) => ({ controller: GradeLevelRulesController, handler, query: { schoolId: SCHOOL } });

  it('GET /academics/grade-level-rules needs courses:view', async () => {
    expect(await roleTable(createAccessHarness({ service: 'academics' }), route(GradeLevelRulesController.prototype.getRules), async () => undefined)).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow',
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 'allow', Student: 'allow',
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });

  it('PUT /academics/grade-level-rules/local-subject needs courses:edit', async () => {
    expect(await roleTable(createAccessHarness({ service: 'academics' }), route(GradeLevelRulesController.prototype.setLocalSubject), async () => undefined)).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 403, Teacher: 403,
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });

  it('GET /academics/grade-level-rules/unplaced-students needs students:view and a staff role', async () => {
    const h = createAccessHarness({
      service: 'academics',
      guards: new Map([[AcademicAggregatesStaffOnlyGuard, (_r, identity) => new AcademicAggregatesStaffOnlyGuard(identity)]]),
    });
    const route = {
      controller: GradeLevelRulesController,
      handler: GradeLevelRulesController.prototype.getUnplacedStudents,
      query: { schoolId: SCHOOL, academicYearId: 'dddddddd-0000-4000-8000-000000000001' },
    };
    expect(await roleTable(h, route, async () => undefined)).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow',
      Accountant: 'allow', Staff: 'allow', Counselor: 'allow', Nurse: 'allow', Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });
});
