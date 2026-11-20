import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { SectionsController } from './sections.controller';

const SECTION = 'eeeeeeee-0000-4000-8000-000000000001';
const staffOnly = () => createAccessHarness({
  service: 'academics',
  guards: new Map([[AcademicAggregatesStaffOnlyGuard, (_r, identity) => new AcademicAggregatesStaffOnlyGuard(identity)]]),
});

describe('classroom form endpoints (ACAD-3.B09)', () => {
  it('POST /academics/sections/check needs scheduling:edit, like the classroom PATCH', async () => {
    const h = createAccessHarness({ service: 'academics' });
    const check = await roleTable(h, { controller: SectionsController, handler: SectionsController.prototype.checkSection, query: { schoolId: SCHOOL } }, async () => undefined);
    const patch = await roleTable(createAccessHarness({ service: 'academics' }), {
      controller: SectionsController, handler: SectionsController.prototype.updateSection, params: { id: SECTION }, query: { schoolId: SCHOOL },
    }, async () => undefined);
    expect(check).toEqual(patch);
    expect(check).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 403,
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });

  it.each([
    ['GET /academics/sections/identifier-availability', SectionsController.prototype.getIdentifierAvailability],
    ['GET /academics/sections/availability', SectionsController.prototype.getAvailability],
    ['GET /academics/sections/:id/impact', SectionsController.prototype.getSectionImpact],
  ] as const)('%s needs scheduling:view and a staff role at the school', async (_route, handler) => {
    const route = { controller: SectionsController, handler, params: { id: SECTION }, query: { schoolId: SCHOOL } };
    expect(await roleTable(staffOnly(), route, async () => undefined)).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow',
      Accountant: 403, Staff: 'allow', Counselor: 'allow', Nurse: 403, Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });
});

describe('batch enroll needs scheduling:edit, like the single enroll (ACAD-3.B02)', () => {
  it('POST /academics/sections/:id/students/batch', async () => {
    const route = (handler: (...args: never[]) => unknown) => ({ controller: SectionsController, handler, params: { id: SECTION }, query: { schoolId: SCHOOL } });
    const batch = await roleTable(createAccessHarness({ service: 'academics' }), route(SectionsController.prototype.enrollStudents), async () => undefined);
    expect(batch).toEqual(await roleTable(createAccessHarness({ service: 'academics' }), route(SectionsController.prototype.enrollStudent), async () => undefined));
    expect(batch).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 403,
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });
});

describe('move needs scheduling:edit, like enroll (ACAD-3.B03)', () => {
  it('POST /academics/sections/:id/students/:studentId/move', async () => {
    const route = { controller: SectionsController, handler: SectionsController.prototype.moveStudent, params: { id: SECTION, studentId: SECTION }, query: { schoolId: SCHOOL } };
    expect(await roleTable(createAccessHarness({ service: 'academics' }), route, async () => undefined)).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 403,
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });
});

describe('close and reopen need scheduling:delete, like deactivating a classroom (ACAD-3.B06)', () => {
  it.each([
    ['POST /academics/sections/:id/close', SectionsController.prototype.closeSection],
    ['POST /academics/sections/:id/reopen', SectionsController.prototype.reopenSection],
  ] as const)('%s', async (_route, handler) => {
    const route = (h: (...args: never[]) => unknown) => ({ controller: SectionsController, handler: h, params: { id: SECTION }, query: { schoolId: SCHOOL } });
    const result = await roleTable(createAccessHarness({ service: 'academics' }), route(handler), async () => undefined);
    expect(result).toEqual(await roleTable(createAccessHarness({ service: 'academics' }), route(SectionsController.prototype.deleteSection), async () => undefined));
    expect(result).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 403, Teacher: 403,
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });
});

describe('eligible students needs scheduling:edit, like the enroll it prepares (ACAD-3.B07)', () => {
  it('GET /academics/sections/:id/eligible-students', async () => {
    const route = { controller: SectionsController, handler: SectionsController.prototype.getEligibleStudents, params: { id: SECTION }, query: { schoolId: SCHOOL } };
    expect(await roleTable(createAccessHarness({ service: 'academics' }), route, async () => undefined)).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 403,
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });
});

describe('the class list PDF needs scheduling:view, like the roster (ACAD-3.B05)', () => {
  it('GET /academics/sections/:id/roster.pdf', async () => {
    const route = (handler: (...args: never[]) => unknown) => ({ controller: SectionsController, handler, params: { id: SECTION }, query: { schoolId: SCHOOL } });
    const pdf = await roleTable(createAccessHarness({ service: 'academics' }), route(SectionsController.prototype.getRosterPdf), async () => undefined);
    expect(pdf).toEqual(await roleTable(createAccessHarness({ service: 'academics' }), route(SectionsController.prototype.getSectionRoster), async () => undefined));
  });
});

describe('the grade mismatch report needs scheduling:view and a staff role (ACAD-3.B08)', () => {
  it('GET /academics/sections/grade-mismatches', async () => {
    const route = { controller: SectionsController, handler: SectionsController.prototype.getGradeMismatches, query: { schoolId: SCHOOL } };
    expect(await roleTable(staffOnly(), route, async () => undefined)).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow',
      Accountant: 403, Staff: 'allow', Counselor: 'allow', Nurse: 403, Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });
});
