import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { GradingPolicyController } from './grading-policy.controller';

describe('grading policy write permissions', () => {
  it.each([
    [GradingPolicyController.prototype.createGradingPolicy, 'allow'],
    [GradingPolicyController.prototype.updateGradingPolicy, 'allow'],
  ] as const)('preserves the existing school permission for the policy handler', async (handler, teacherOrVicePrincipal) => {
    const route = { controller: GradingPolicyController, handler, query: { schoolId: SCHOOL } };
    const result = await roleTable(createAccessHarness({ service: 'academics' }), route, async () => undefined);
    expect(result).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: teacherOrVicePrincipal, Teacher: teacherOrVicePrincipal,
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });
});
