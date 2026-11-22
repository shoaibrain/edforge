/**
 * ACAD-4.B05 (#1252.6): `DELETE /academics/section-attendance/:date/:sectionId/:studentId`
 * over the 14 personas: `attendance:edit`, the student in scope, the S1.B14
 * classroom scope and the 4.B01 section-staff grant. Real guard, controller,
 * service, DataScopeService and audit writer over an in-memory table.
 */
import { createAccessHarness, roleTable, SCHOOL, TENANT, type Persona } from '../../../../test/access-harness';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SectionStaffAuthorityService } from '../common/services/section-staff-authority.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { SectionAttendanceController } from './section-attendance.controller';
import { SectionAttendanceService } from './section-attendance.service';
import { EntityKeyBuilder, GSIKeyBuilder } from '../common/entities/base.entity';

const OWN = '66666666-0000-4000-8000-000000000001';
const OTHER = '66666666-0000-4000-8000-000000000002';
const STUDENT = '77777777-0000-4000-8000-000000000001';
const DATE = '2026-11-18';
const STAFF_ID: Record<string, string> = { 'persona-teacher': 'staff-teacher', 'persona-staff': 'staff-support' };

type Row = Record<string, any>;

class AcademicsTable {
  rows: Row[] = [
    ...[[OWN, 'staff-teacher'], [OTHER, 'staff-other']].map(([sectionId, teacher]) => ({
      tenantId: TENANT, entityKey: EntityKeyBuilder.section(SCHOOL, sectionId), entityType: 'SECTION', sectionId, schoolId: SCHOOL,
      courseId: 'course', isActive: true, primaryTeacherId: teacher, coTeacherIds: sectionId === OWN ? ['staff-support'] : [],
      staff: [
        { staffId: teacher, classroomPosition: 'TeacherOfRecord' },
        ...(sectionId === OWN ? [{ staffId: 'staff-support', classroomPosition: 'SupportTeacher' }] : []),
      ],
      gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL), gsi1sk: `SECTION#course#${sectionId}`,
    })),
    ...[OWN, OTHER].flatMap((sectionId) => [
      { tenantId: TENANT, entityKey: `SEC_ENROLL#${sectionId}#${STUDENT}`, studentId: STUDENT, sectionId, isActive: true,
        gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL), gsi1sk: `SEC_ENROLL#${sectionId}#${STUDENT}` },
      { tenantId: TENANT, entityKey: EntityKeyBuilder.sectionAttendance(DATE, sectionId, STUDENT), schoolId: SCHOOL, sectionId,
        studentId: STUDENT, date: DATE, status: 'absent', version: 1 },
    ]),
  ];
  transactions: unknown[][] = [];
  async getClient() { return {}; }
  getTableName() { return 'academics'; }
  async getItem(_c: unknown, tenantId: string, entityKey: string) {
    return this.rows.find((r) => r.tenantId === tenantId && r.entityKey === entityKey) ?? null;
  }
  async query() { return { items: [], hasMore: false }; }
  async queryGSI(_c: unknown, _i: string, pk: string, sk: string, _op: string, _f: string, values: Row = {}) {
    const items = this.rows.filter((r) => r.gsi1pk === pk && String(r.gsi1sk).startsWith(sk)
      && (values[':teacherId'] === undefined || r.primaryTeacherId === values[':teacherId'] || r.coTeacherIds?.includes(values[':teacherId']))
      && (values[':isActive'] === undefined || r.isActive === values[':isActive']));
    return { items, hasMore: false };
  }
  async transactWrite(_c: unknown, items: unknown[]) { this.transactions.push(items); }
}

function build(flags: Record<string, string>) {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: flags });
  const table = new AcademicsTable();
  const h = createAccessHarness({
    service: 'academics',
    guards: new Map([[PermissionGuard, (reflector, identity) => new PermissionGuard(reflector, identity, new SectionStaffAuthorityService(identity, table as never))]]),
  });
  jest.spyOn(h.identityClient, 'getOwnStaffId').mockImplementation(async (userId: unknown) => ({ staffId: STAFF_ID[userId as string], failed: false }));
  const noop = new Proxy({}, { get: () => async () => undefined });
  const service = new SectionAttendanceService(
    table as never, noop as never, h.identityClient, new DataScopeService(h.identityClient, table as never), noop as never, new AcademicAuditService(table as never),
  );
  return { h, table, controller: new SectionAttendanceController(service) };
}

async function clear(flags: Record<string, string>, sectionId: string) {
  const { h, controller } = build(flags);
  return roleTable(
    h,
    {
      controller: SectionAttendanceController, handler: SectionAttendanceController.prototype.clearSectionAttendance,
      params: { date: DATE, sectionId, studentId: STUDENT }, query: { schoolId: SCHOOL },
    },
    (tenant, req) => controller.clearSectionAttendance(DATE, sectionId, STUDENT, SCHOOL, tenant as never, req),
  );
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

describe('clear a saved section-attendance mark (ACAD-4.B05)', () => {
  it('flags off: attendance:edit holders, with the teacher limited to their students', async () => {
    expect(await clear({}, OWN)).toEqual(allowed(['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher']));
  });

  it('S1.B14 section scope enforced: the teacher cannot clear another classroom\'s mark for a shared student', async () => {
    expect(await clear({}, OTHER)).toEqual(allowed(['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher']));
    expect(await clear({ acadSectionWriteScope: 'enforce' }, OTHER)).toEqual(allowed(['TenantAdmin', 'Principal', 'VicePrincipal']));
  });

  it('4.B01 section-staff grant enforced: a support teacher on the classroom (Staff role) may clear its marks', async () => {
    expect(await clear({ acadSectionStaffWrite: 'enforce' }, OWN)).toEqual(allowed(['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher', 'Staff']));
    expect(await clear({ acadSectionStaffWrite: 'enforce' }, OTHER)).toEqual(allowed(['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher']));
  });

  it('writes the delete and its audit row in one transaction', async () => {
    const { h, table, controller } = build({});
    const outcome = await h.call(
      h.tenantAdmin(),
      { controller: SectionAttendanceController, handler: SectionAttendanceController.prototype.clearSectionAttendance, query: { schoolId: SCHOOL } },
      (tenant, req) => controller.clearSectionAttendance(DATE, OWN, STUDENT, SCHOOL, tenant as never, req),
    );
    expect(outcome).toEqual({ allowed: true });
    expect(table.transactions).toHaveLength(1);
    expect(table.transactions[0]).toEqual([
      expect.objectContaining({ Delete: expect.objectContaining({ Key: { tenantId: TENANT, entityKey: EntityKeyBuilder.sectionAttendance(DATE, OWN, STUDENT) } }) }),
      expect.objectContaining({ Put: expect.objectContaining({ Item: expect.objectContaining({ action: 'SECTION_ATTENDANCE_CLEARED' }) }) }),
    ]);
  });
});
