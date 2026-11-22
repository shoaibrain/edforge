/**
 * ACAD-4.B03 (#1252.3): `PATCH` and `DELETE /academics/grades/assessments/:assignmentId`
 * take `grades:edit` and the classroom in scope, plus the 4.B01 section-staff
 * grant, over the 14 personas. The transactions are pinned in
 * test/integration/assessment-edit.integration.spec.ts.
 */
import { createAccessHarness, roleTable, SCHOOL, TENANT, type Persona } from '../../../../test/access-harness';
import { GradesController } from './grades.controller';
import { GradesService } from './grades.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SectionStaffAuthorityService } from '../common/services/section-staff-authority.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, GSIKeyBuilder } from '../common/entities/base.entity';

const OWN = '99999999-0000-4000-8000-000000000001';
const OTHER = '99999999-0000-4000-8000-000000000002';
const ITEM = '99999999-0000-4000-8000-0000000000aa';
const STAFF_ID: Record<string, string> = { 'persona-teacher': 'staff-teacher', 'persona-staff': 'staff-support' };

class GradesTable {
  rows = [OWN, OTHER].map((sectionId, i) => ({
    tenantId: TENANT, entityKey: EntityKeyBuilder.section(SCHOOL, sectionId), sectionId, schoolId: SCHOOL, courseId: 'course', isActive: true,
    primaryTeacherId: i === 0 ? 'staff-teacher' : 'staff-other', coTeacherIds: i === 0 ? ['staff-support'] : [],
    staff: i === 0
      ? [{ staffId: 'staff-teacher', classroomPosition: 'TeacherOfRecord' }, { staffId: 'staff-support', classroomPosition: 'SupportTeacher' }]
      : [{ staffId: 'staff-other', classroomPosition: 'TeacherOfRecord' }],
    gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL), gsi1sk: `SECTION#course#${sectionId}`,
  }));
  transactions = 0;
  async getClient() { return {}; }
  getTableName() { return 'academics'; }
  async getItem(_c: unknown, _t: string, key: string) { return this.rows.find((r) => r.entityKey === key) ?? null; }
  async query() { return { items: [], hasMore: false }; }
  async queryGSI(_c: unknown, _i: string, pk: string, sk: string, _o: string, _f: string, values: Record<string, unknown> = {}) {
    if (sk === 'GRADE#') {
      return { items: [{
        studentId: 's1', courseId: 'course', termId: values[':term'], sectionId: values[':section'], schoolId: SCHOOL, isFinal: false, version: 1,
        assignments: [{ assignmentId: ITEM, assignmentName: 'Quiz', assignmentType: 'quiz', possiblePoints: 10, earnedPoints: 5 }],
      }], hasMore: false };
    }
    return {
      items: this.rows.filter((r) => r.gsi1pk === pk && r.gsi1sk.startsWith(sk)
        && (values[':teacherId'] === undefined || r.primaryTeacherId === values[':teacherId'] || r.coTeacherIds.includes(values[':teacherId'] as string))),
      hasMore: false,
    };
  }
  async transactWrite() { this.transactions++; }
}

function build(flags: Record<string, string>) {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: flags });
  const table = new GradesTable();
  const h = createAccessHarness({
    service: 'academics',
    guards: new Map([[PermissionGuard, (reflector, identity) => new PermissionGuard(reflector, identity, new SectionStaffAuthorityService(identity, table as never))]]),
  });
  jest.spyOn(h.identityClient, 'getOwnStaffId').mockImplementation(async (userId: unknown) => ({ staffId: STAFF_ID[userId as string], failed: false }));
  const noop = new Proxy({}, { get: () => async () => undefined });
  const controller = new GradesController(new GradesService(
    table as never, noop as never, { getDefaultPolicyEntity: async () => null } as never,
    new DataScopeService(h.identityClient, table as never), new AcademicAuditService(table as never),
  ));
  return { h, controller };
}

const ref = (sectionId: string) => ({ schoolId: SCHOOL, sectionId, courseId: 'course', termId: 'term-1' });
const ROUTES = {
  patch: (c: GradesController, sectionId: string) => [
    { controller: GradesController, handler: GradesController.prototype.updateAssessment, params: { assignmentId: ITEM }, body: { ...ref(sectionId), assignmentName: 'Quiz 1' } },
    (t: any, req: any) => c.updateAssessment(ITEM, { ...ref(sectionId), assignmentName: 'Quiz 1' } as never, t, req),
  ] as const,
  delete: (c: GradesController, sectionId: string) => [
    { controller: GradesController, handler: GradesController.prototype.deleteAssessment, params: { assignmentId: ITEM }, query: ref(sectionId) },
    (t: any, req: any) => c.deleteAssessment(ITEM, ref(sectionId), t, req),
  ] as const,
};

async function table(route: keyof typeof ROUTES, sectionId: string, flags: Record<string, string> = {}) {
  const { h, controller } = build(flags);
  const [spec, invoke] = ROUTES[route](controller, sectionId);
  return roleTable(h, spec as never, invoke as never);
}

const allowed = (personas: Persona[]): Record<Persona, 'allow' | number> => Object.fromEntries(
  (['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Staff', 'Counselor', 'Nurse',
    'Parent', 'Student', 'NoRole', 'InactiveRole', 'ExpiredRole', 'OtherSchoolRole'] as Persona[])
    .map((p) => [p, personas.includes(p) ? 'allow' : 403]),
) as Record<Persona, 'allow' | number>;

afterEach(() => {
  delete process.env.CORE_FLAGS_JSON;
  jest.restoreAllMocks();
});

describe.each(['patch', 'delete'] as const)('assessment %s (ACAD-4.B03)', (route) => {
  it('grades:edit over the 14 personas; the teacher for their own classroom', async () => {
    expect(await table(route, OWN)).toEqual(allowed(['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher']));
  });

  it('another teacher\'s classroom is refused for the teacher', async () => {
    expect(await table(route, OTHER)).toEqual(allowed(['TenantAdmin', 'Principal', 'VicePrincipal']));
  });

  it('4.B01 enforced: a support teacher on the classroom (Staff role) may change it', async () => {
    expect(await table(route, OWN, { acadSectionStaffWrite: 'enforce' })).toEqual(allowed(['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher', 'Staff']));
  });
});

it('DELETE without the classroom term reference is 400 ASSESSMENT_REF_REQUIRED', async () => {
  const { controller } = build({});
  const tenant = { userId: 'tenant-admin', tenantId: TENANT, email: '', globalRole: 'TenantAdmin' };
  await expect(controller.deleteAssessment(ITEM, { schoolId: SCHOOL, sectionId: OWN } as never, tenant as never, { headers: {} } as never))
    .rejects.toMatchObject({ status: 400, response: { code: 'ASSESSMENT_REF_REQUIRED', meta: { fields: ['courseId', 'termId'] } } });
});
