import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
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
});
