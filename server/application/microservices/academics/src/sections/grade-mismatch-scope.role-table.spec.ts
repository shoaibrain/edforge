/**
 * ACAD-3.B08 (ACAD-REVIEW-21): the grade-mismatch report reads only the
 * classrooms and students in the caller's data scope. Real PermissionGuard,
 * staff-only guard, controller, service and DataScopeService over identity's
 * real role rows (access harness) and an in-memory academics table.
 */
import { createAccessHarness, roleTable, SCHOOL, TENANT, type Persona } from '../../../../test/access-harness';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { DataScopeService } from '../common/services/data-scope.service';
import { GSIKeyBuilder } from '../common/entities/base.entity';
import { SectionsController } from './sections.controller';
import { SectionEnrollmentService } from './section-enrollment.service';

const OWN = '22222222-0000-4000-8000-000000000001';
const OTHER = '22222222-0000-4000-8000-000000000002';
const COURSE = '33333333-0000-4000-8000-000000000001';
const IN_OWN = 'student-own';
const IN_OTHER = 'student-other';

type Row = Record<string, any>;
const pk = GSIKeyBuilder.schoolScope(TENANT, SCHOOL);

class AcademicsTable {
  rows: Row[] = [
    ...[[OWN, 'staff-teacher'], [OTHER, 'staff-other']].map(([sectionId, teacher]) => ({
      tenantId: TENANT, entityKey: `SECTION#${SCHOOL}#${sectionId}`, sectionId, schoolId: SCHOOL, courseId: COURSE,
      courseName: 'Maths', sectionNumber: sectionId === OWN ? 'A' : 'B', academicYearId: 'year-1', isActive: true,
      primaryTeacherId: teacher, coTeacherIds: [], gsi1pk: pk, gsi1sk: `SECTION#${COURSE}#${sectionId}`,
    })),
    { tenantId: TENANT, entityKey: `COURSE#${SCHOOL}#${COURSE}`, courseId: COURSE, gradeLevels: ['5'] },
    ...[[OWN, IN_OWN], [OTHER, IN_OTHER]].flatMap(([sectionId, studentId]) => [
      { tenantId: TENANT, entityKey: `SEC_ENROLL#${sectionId}#${studentId}`, sectionId, studentId, isActive: true, gsi1pk: pk, gsi1sk: `SEC_ENROLL#${sectionId}#${studentId}` },
      { tenantId: TENANT, entityKey: `STUDENT#${studentId}`, studentId, currentGradeLevel: '7' },
    ]),
  ];
  async getClient() { return {}; }
  getTableName() { return 'academics'; }
  async getItem(_c: unknown, tenantId: string, entityKey: string) {
    return this.rows.find((r) => r.tenantId === tenantId && r.entityKey === entityKey) ?? null;
  }
  async queryGSI(_c: unknown, _i: string, key: string, sk: string, _op: string, _f: string, values: Row = {}) {
    const items = this.rows.filter((r) => r.gsi1pk === key && String(r.gsi1sk).startsWith(sk)
      && (values[':teacherId'] === undefined || r.primaryTeacherId === values[':teacherId'] || r.coTeacherIds?.includes(values[':teacherId'])));
    return { items, hasMore: false };
  }
  async batchGetItems(_c: unknown, keys: Array<{ tenantId: string; entityKey: string }>) {
    return keys.map((k) => this.rows.find((r) => r.tenantId === k.tenantId && r.entityKey === k.entityKey)).filter(Boolean);
  }
}

const STAFF_ID: Partial<Record<string, string>> = { 'persona-teacher': 'staff-teacher' };

async function reportTable(): Promise<Record<Persona, string[] | number>> {
  const table = new AcademicsTable();
  const h = createAccessHarness({
    service: 'academics',
    guards: new Map([[AcademicAggregatesStaffOnlyGuard, (_r, identity) => new AcademicAggregatesStaffOnlyGuard(identity)]]),
  });
  jest.spyOn(h.identityClient, 'getOwnStaffId').mockImplementation(async (userId: unknown) => ({ staffId: STAFF_ID[userId as string], failed: false }));
  jest.spyOn(h.identityClient, 'getCurrentAcademicYear').mockResolvedValue({ yearId: 'year-1' } as never);
  const service = new SectionEnrollmentService(table as never, {} as never, new DataScopeService(h.identityClient, table as never), {} as never, {} as never);
  const controller = new SectionsController({} as never, service, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  const seen = new Map<string, string[]>();
  const outcome = await roleTable(h, { controller: SectionsController, handler: SectionsController.prototype.getGradeMismatches, query: { schoolId: SCHOOL } },
    async (tenant, req) => {
      const report = await controller.getGradeMismatches({ schoolId: SCHOOL } as never, tenant as never, req);
      seen.set(tenant.userId, report.sections.flatMap((s) => s.students.map((st) => st.studentId)).sort());
    });
  return Object.fromEntries(Object.entries(outcome).map(([p, o]) => [p, o === 'allow' ? seen.get(`persona-${p.toLowerCase()}`) ?? [] : o])) as Record<Persona, string[] | number>;
}

afterEach(() => jest.restoreAllMocks());

describe('grade-mismatch report scope (ACAD-3.B08, ACAD-REVIEW-21)', () => {
  it('school-scope callers see every classroom; a teacher sees only their own', async () => {
    const both = [IN_OTHER, IN_OWN].sort();
    expect(await reportTable()).toEqual({
      TenantAdmin: both, Principal: both, VicePrincipal: both, Teacher: [IN_OWN],
      Accountant: 403, Staff: both, Counselor: both, Nurse: 403, Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });
});
