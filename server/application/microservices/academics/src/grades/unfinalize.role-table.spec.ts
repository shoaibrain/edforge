/**
 * ACAD-4.B04 (#1252.4): `POST /academics/grades/unfinalize/bulk` takes
 * `grades:edit` and the classroom in scope, over the 14 personas, as bulk
 * finalize does. Real guard, controller, service and DataScopeService. The
 * transaction and paging are pinned in
 * test/integration/grades-unfinalize.integration.spec.ts.
 */
import { createAccessHarness, roleTable, SCHOOL, TENANT } from '../../../../test/access-harness';
import { GradesController } from './grades.controller';
import { GradesService } from './grades.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, GSIKeyBuilder } from '../common/entities/base.entity';

const OWN = '88888888-0000-4000-8000-000000000001';
const OTHER = '88888888-0000-4000-8000-000000000002';

class GradesTable {
  rows = [OWN, OTHER].map((sectionId, i) => ({
    tenantId: TENANT, entityKey: EntityKeyBuilder.section(SCHOOL, sectionId), sectionId, schoolId: SCHOOL, isActive: true,
    primaryTeacherId: i === 0 ? 'staff-teacher' : 'staff-other', coTeacherIds: [],
    gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL), gsi1sk: `SECTION#course#${sectionId}`,
  }));
  transactions = 0;
  async getClient() { return {}; }
  getTableName() { return 'academics'; }
  async getItem(_c: unknown, _t: string, key: string) { return this.rows.find((r) => r.entityKey === key) ?? null; }
  async query() { return { items: [], hasMore: false }; }
  async queryGSI(_c: unknown, _i: string, pk: string, sk: string, _o: string, _f: string, values: Record<string, unknown> = {}) {
    if (sk === 'GRADE#') {
      return { items: [{ studentId: 's1', courseId: 'course', termId: values[':term'], sectionId: values[':section'], schoolId: SCHOOL, isFinal: true, version: 1 }], hasMore: false };
    }
    return {
      items: this.rows.filter((r) => r.gsi1pk === pk && r.gsi1sk.startsWith(sk) && (values[':teacherId'] === undefined || r.primaryTeacherId === values[':teacherId'])),
      hasMore: false,
    };
  }
  async transactWrite() { this.transactions++; }
}

async function unfinalize(sectionId: string) {
  const h = createAccessHarness({ service: 'academics' });
  jest.spyOn(h.identityClient, 'getOwnStaffId').mockResolvedValue({ staffId: 'staff-teacher', failed: false });
  const table = new GradesTable();
  const noop = new Proxy({}, { get: () => async () => undefined });
  const controller = new GradesController(new GradesService(
    table as never, noop as never, noop as never, new DataScopeService(h.identityClient, table as never), new AcademicAuditService(table as never),
  ));
  const body = { sectionId, termId: 'term-1', schoolId: SCHOOL };
  return roleTable(
    h,
    { controller: GradesController, handler: GradesController.prototype.bulkUnfinalizeGrades, body },
    (tenant, req) => controller.bulkUnfinalizeGrades(body as never, tenant as never, req),
  );
}

afterEach(() => jest.restoreAllMocks());

describe('bulk unfinalize (ACAD-4.B04)', () => {
  it('grades:edit over the 14 personas; the teacher for their own classroom', async () => {
    expect(await unfinalize(OWN)).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow', Accountant: 403, Staff: 403,
      Counselor: 403, Nurse: 403, Parent: 403, Student: 403, NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });

  it('another teacher\'s classroom is refused for the teacher', async () => {
    expect((await unfinalize(OTHER)).Teacher).toBe(403);
  });
});
