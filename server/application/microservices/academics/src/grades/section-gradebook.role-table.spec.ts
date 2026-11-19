import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { GradesController } from './grades.controller';

describe('section gradebook route permissions', () => {
  it('requires the same school grade-view permission for full and paged reads', async () => {
    const route = { controller: GradesController, handler: GradesController.prototype.getSectionGrades };
    const expected = {
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow',
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 'allow', Student: 'allow',
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    };
    for (const limit of [undefined, '25']) {
      const query: Record<string, string> = { schoolId: SCHOOL };
      if (limit) query.limit = limit;
      const result = await roleTable(createAccessHarness({ service: 'academics' }), { ...route, query }, async () => undefined);
      expect(result).toEqual(expected);
    }
  });
});
