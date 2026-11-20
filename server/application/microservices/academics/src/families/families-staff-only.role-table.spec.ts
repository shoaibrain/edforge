/**
 * CORE-1.B03 (SEC-05): family routes are staff-leader only (the
 * familiesStaffOnly flag was removed in CORE-2.B99). Real guard chain
 * (PermissionGuard → FamiliesStaffOnlyGuard) over identity's real role logic.
 */
import { createAccessHarness, PERSONAS, roleTable, SCHOOL, type Persona } from '../../../../test/access-harness';
import { FamiliesController, StudentFamilyController } from './families.controller';
import { FamiliesStaffOnlyGuard } from './families-staff-only.guard';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';

const noop = async () => undefined;
const STUDENT = 'cccccccc-0000-4000-8000-000000000001';

function harness(scopeFor?: (role: string) => DataScope) {
  return createAccessHarness({
    service: 'academics',
    guards: new Map([
      [
        FamiliesStaffOnlyGuard,
        (_r, identity) => {
          const dataScope = new DataScopeService(identity, {} as never);
          if (scopeFor) {
            jest.spyOn(dataScope, 'resolveScope').mockImplementation(async (_u, schoolId) => {
              const role = (await identity.getUserRole(_u, schoolId, {} as never))?.role;
              return scopeFor(role);
            });
          }
          return new FamiliesStaffOnlyGuard(identity, dataScope);
        },
      ],
    ]),
  });
}

const listRoute = { controller: FamiliesController, handler: FamiliesController.prototype.listFamilies, params: { schoolId: SCHOOL } };
const membersRoute = { controller: FamiliesController, handler: FamiliesController.prototype.listMembers, params: { schoolId: SCHOOL, familyId: 'f' } };
const searchRoute = { controller: FamiliesController, handler: FamiliesController.prototype.searchFamilies, params: { schoolId: SCHOOL }, query: { q: 'Rai' } };
const getRoute = { controller: FamiliesController, handler: FamiliesController.prototype.getFamily, params: { schoolId: SCHOOL, familyId: 'f' } };
const studentFamilyRoute = {
  controller: StudentFamilyController,
  handler: StudentFamilyController.prototype.getStudentFamily,
  params: { studentId: STUDENT },
  query: { schoolId: SCHOOL },
};

const STAFF_LEADERS = new Set<Persona>(['TenantAdmin', 'Principal', 'VicePrincipal', 'Accountant', 'Staff']);
const ENFORCED_SCHOOL_ROUTES = Object.fromEntries(
  PERSONAS.map((p) => [p, STAFF_LEADERS.has(p) ? 'allow' : 403]),
) as Record<Persona, 'allow' | number>;

describe('families role table (CORE-1.B03)', () => {
  it.each([
    ['list', listRoute],
    ['get', getRoute],
    ['members', membersRoute],
    ['search (ACAD-6.B03)', searchRoute],
  ])('%s: school family routes are staff leaders only', async (_n, route) => {
    expect(await roleTable(harness(), route, noop)).toEqual(ENFORCED_SCHOOL_ROUTES);
  });

  it('student family: staff leaders, plus Counselor and Nurse (school scope); a Teacher with no sections is refused', async () => {
    expect(await roleTable(harness(), studentFamilyRoute, noop)).toEqual({
      ...ENFORCED_SCHOOL_ROUTES,
      Counselor: 'allow',
      Nurse: 'allow',
    });
  });

  it('student family: a Teacher whose sections include the student is allowed; one whose do not is refused', async () => {
    const inScope = harness(() => ({ type: 'section', schoolId: SCHOOL, sectionIds: ['s'], studentIds: [STUDENT], role: 'Teacher' }));
    const outOfScope = harness(() => ({ type: 'section', schoolId: SCHOOL, sectionIds: ['s'], studentIds: ['other'], role: 'Teacher' }));
    expect((await roleTable(inScope, studentFamilyRoute, noop, ['Teacher'])).Teacher).toBe('allow');
    expect((await roleTable(outOfScope, studentFamilyRoute, noop, ['Teacher'])).Teacher).toBe(403);
  });

  it('a refusal carries the FAMILIES_STAFF_ONLY code', async () => {
    const h = harness();
    expect(await h.call(await h.persona('Parent'), listRoute, noop)).toEqual({ allowed: false, status: 403, code: 'FAMILIES_STAFF_ONLY' });
  });

  describe('own-family view (CORE-11.B04, POL-04)', () => {
    afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
    const flagOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { ownFamilyView: 'on' } }); };
    const linked = () => harness((role) => (role === 'Parent'
      ? { type: 'student', schoolId: SCHOOL, studentIds: [STUDENT], role: 'Parent' }
      : { type: 'school', schoolId: SCHOOL, role }));
    const notLinked = () => harness((role) => ({ type: 'student', schoolId: SCHOOL, studentIds: ['someone-else'], role }));

    it('flag on: a Parent linked to the child reads the child\'s family; school family routes stay staff-only', async () => {
      flagOn();
      expect((await roleTable(linked(), studentFamilyRoute, noop, ['Parent'])).Parent).toBe('allow');
      expect((await roleTable(linked(), listRoute, noop, ['Parent'])).Parent).toBe(403);
    });

    it('flag on: a Parent not linked to the child, and every Student, are refused', async () => {
      flagOn();
      expect((await roleTable(notLinked(), studentFamilyRoute, noop, ['Parent'])).Parent).toBe(403);
      expect((await roleTable(linked(), studentFamilyRoute, noop, ['Student'])).Student).toBe(403);
    });

    it('flag off: a linked Parent is refused as before', async () => {
      expect((await roleTable(linked(), studentFamilyRoute, noop, ['Parent'])).Parent).toBe(403);
    });
  });
});
