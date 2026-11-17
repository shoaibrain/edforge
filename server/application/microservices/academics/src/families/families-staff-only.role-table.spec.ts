/**
 * CORE-1.B03 (SEC-05): family routes under flag `familiesStaffOnly`.
 * Real guard chain (PermissionGuard → FamiliesStaffOnlyGuard) over identity's
 * real role logic, for every rule-6 persona, in off / warn / enforce.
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

function withFlag(mode: string | undefined) {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { familiesStaffOnly: mode } });
}

const listRoute = { controller: FamiliesController, handler: FamiliesController.prototype.listFamilies, params: { schoolId: SCHOOL } };
const membersRoute = { controller: FamiliesController, handler: FamiliesController.prototype.listMembers, params: { schoolId: SCHOOL, familyId: 'f' } };
const getRoute = { controller: FamiliesController, handler: FamiliesController.prototype.getFamily, params: { schoolId: SCHOOL, familyId: 'f' } };
const studentFamilyRoute = {
  controller: StudentFamilyController,
  handler: StudentFamilyController.prototype.getStudentFamily,
  params: { studentId: STUDENT },
  query: { schoolId: SCHOOL },
};

/** Today: every persona holding students:view at the school (SEC-05 baseline). */
const BASELINE: Record<Persona, 'allow' | number> = {
  TenantAdmin: 'allow',
  Principal: 'allow',
  VicePrincipal: 'allow',
  Teacher: 'allow',
  Accountant: 'allow',
  Staff: 'allow',
  Counselor: 'allow',
  Nurse: 'allow',
  Parent: 'allow',
  Student: 'allow',
  NoRole: 403,
  InactiveRole: 403,
  ExpiredRole: 403,
  OtherSchoolRole: 403,
};
const STAFF_LEADERS = new Set<Persona>(['TenantAdmin', 'Principal', 'VicePrincipal', 'Accountant', 'Staff']);
const ENFORCED_SCHOOL_ROUTES = Object.fromEntries(
  PERSONAS.map((p) => [p, STAFF_LEADERS.has(p) ? 'allow' : 403]),
) as Record<Persona, 'allow' | number>;

afterEach(() => withFlag(undefined));

describe('families role table (CORE-1.B03)', () => {
  it.each([
    ['list', listRoute],
    ['get', getRoute],
    ['members', membersRoute],
    ['student family', studentFamilyRoute],
  ])('%s: flag unset and off keep today\'s behaviour', async (_n, route) => {
    for (const mode of [undefined, 'off']) {
      withFlag(mode);
      expect(await roleTable(harness(), route, noop)).toEqual(BASELINE);
    }
  });

  it.each([
    ['list', listRoute],
    ['get', getRoute],
    ['members', membersRoute],
  ])('%s: warn lets everyone through that passes today', async (_n, route) => {
    withFlag('warn');
    expect(await roleTable(harness(), route, noop)).toEqual(BASELINE);
  });

  it.each([
    ['list', listRoute],
    ['get', getRoute],
    ['members', membersRoute],
  ])('%s: enforce limits school family routes to staff leaders', async (_n, route) => {
    withFlag('enforce');
    expect(await roleTable(harness(), route, noop)).toEqual(ENFORCED_SCHOOL_ROUTES);
  });

  it('student family, enforce: staff leaders, plus Counselor and Nurse (school scope); a Teacher with no sections is refused', async () => {
    withFlag('enforce');
    expect(await roleTable(harness(), studentFamilyRoute, noop)).toEqual({
      ...ENFORCED_SCHOOL_ROUTES,
      Counselor: 'allow',
      Nurse: 'allow',
    });
  });

  it('student family, enforce: a Teacher whose sections include the student is allowed; one whose do not is refused', async () => {
    withFlag('enforce');
    const inScope = harness(() => ({ type: 'section', schoolId: SCHOOL, sectionIds: ['s'], studentIds: [STUDENT], role: 'Teacher' }));
    const outOfScope = harness(() => ({ type: 'section', schoolId: SCHOOL, sectionIds: ['s'], studentIds: ['other'], role: 'Teacher' }));
    expect((await roleTable(inScope, studentFamilyRoute, noop, ['Teacher'])).Teacher).toBe('allow');
    expect((await roleTable(outOfScope, studentFamilyRoute, noop, ['Teacher'])).Teacher).toBe(403);
  });

  it('enforce refuses with the FAMILIES_STAFF_ONLY code; warn records the metric without refusing', async () => {
    const lines: string[] = [];
    const write = jest.spyOn(process.stdout, 'write').mockImplementation(((l: string) => {
      lines.push(String(l));
      return true;
    }) as never);
    try {
      withFlag('warn');
      const h = harness();
      expect(await h.call(await h.persona('Parent'), listRoute, noop)).toEqual({ allowed: true });
      expect(lines.some((l) => l.includes('"FamiliesStaffOnlyRefusal":1') && l.includes('"Mode":"warn"') && l.includes('"Role":"Parent"'))).toBe(true);

      withFlag('enforce');
      const h2 = harness();
      expect(await h2.call(await h2.persona('Parent'), listRoute, noop)).toEqual({ allowed: false, status: 403, code: 'FAMILIES_STAFF_ONLY' });
    } finally {
      write.mockRestore();
    }
  });
});
