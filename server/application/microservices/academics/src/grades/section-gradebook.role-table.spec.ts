import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { GradesController } from './grades.controller';

const gradeViewRoles = {
  TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow',
  Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 'allow', Student: 'allow',
  NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
};

describe('grade route permissions', () => {
  it('requires the same school grade-view permission for full and paged reads', async () => {
    const route = { controller: GradesController, handler: GradesController.prototype.getSectionGrades };
    for (const limit of [undefined, '25']) {
      const query: Record<string, string> = { schoolId: SCHOOL };
      if (limit) query.limit = limit;
      const result = await roleTable(createAccessHarness({ service: 'academics' }), { ...route, query }, async () => undefined);
      expect(result).toEqual(gradeViewRoles);
    }
  });

  it('requires the same school grade-view permission for term and year overviews', async () => {
    const route = { controller: GradesController, handler: GradesController.prototype.getGradeOverview };
    for (const termId of [undefined, 'term-1']) {
      const query = { schoolId: SCHOOL, academicYearId: 'year-1', ...(termId && { termId }) };
      const result = await roleTable(createAccessHarness({ service: 'academics' }), { ...route, query }, async () => undefined);
      expect(result).toEqual(gradeViewRoles);
    }
  });
});
