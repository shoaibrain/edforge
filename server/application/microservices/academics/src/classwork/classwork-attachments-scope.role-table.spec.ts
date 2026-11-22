/**
 * ACAD-8.B08 (ACAD-REVIEW-65): the attachment list signs downloads only for a
 * classroom in the caller's scope, and students and parents see published
 * items only. Real PermissionGuard, controller, service and DataScopeService
 * over identity's real role rows (access harness) and an in-memory academics
 * table.
 */
import { createAccessHarness, roleTable, SCHOOL, TENANT, type Persona } from '../../../../test/access-harness';
import { DataScopeService } from '../common/services/data-scope.service';
import { GSIKeyBuilder } from '../common/entities/base.entity';
import { sectionEnrollmentKey } from '../common/entities/section-enrollment.entity';
import { ClassworkAttachmentsController } from './classwork-attachments.controller';
import { ClassworkAttachmentsService } from './classwork-attachments.service';

const OWN = '22222222-0000-4000-8000-000000000001';
const OTHER = '22222222-0000-4000-8000-000000000002';
const CHILD = 'student-child';
const pk = GSIKeyBuilder.schoolScope(TENANT, SCHOOL);

type Row = Record<string, unknown>;
const item = (sectionId: string, itemId: string, status: string): Row => ({
  tenantId: TENANT, entityKey: `CLASSWORK#${SCHOOL}#${sectionId}#${itemId}`, entityType: 'CLASSWORK', itemId, sectionId, schoolId: SCHOOL, status, version: 1,
  attachments: [{ attachmentId: 'a1', kind: 'file', fileName: 'Plants.pdf', fileType: 'application/pdf', fileSize: 10, status: 'ready', storageKey: `tenants/${TENANT}/academics/x` }],
});

class AcademicsTable {
  rows: Row[] = [
    ...[[OWN, 'staff-teacher'], [OTHER, 'staff-other']].map(([sectionId, teacher]) => ({
      tenantId: TENANT, entityKey: `SECTION#${SCHOOL}#${sectionId}`, entityType: 'SECTION', sectionId, schoolId: SCHOOL, isActive: true,
      primaryTeacherId: teacher, coTeacherIds: [], gsi1pk: pk, gsi1sk: `SECTION#course#${sectionId}`,
    })),
    { tenantId: TENANT, entityKey: sectionEnrollmentKey(SCHOOL, OWN, CHILD), entityType: 'SEC_ENROLL', sectionId: OWN, studentId: CHILD, isActive: true,
      gsi1pk: pk, gsi1sk: `SEC_ENROLL#${OWN}#${CHILD}` },
    { tenantId: TENANT, entityKey: `STUDENT#${CHILD}`, entityType: 'STUDENT', studentId: CHILD, primarySchoolId: SCHOOL, portalUserId: 'persona-student',
      guardians: [{ userId: 'persona-parent' }], gsi1pk: pk, gsi1sk: `STUDENT#${CHILD}` },
    { tenantId: TENANT, entityKey: `GUARDIAN_LINK#persona-parent#${CHILD}`, studentId: CHILD },
    item(OWN, 'published', 'published'),
    item(OWN, 'draft', 'draft'),
    item(OWN, 'scheduled', 'scheduled'),
    item(OTHER, 'other', 'published'),
  ];
  async getClient() { return {}; }
  getTableName() { return 'academics'; }
  async getItem(_c: unknown, tenantId: string, entityKey: string) {
    return this.rows.find((r) => r.tenantId === tenantId && r.entityKey === entityKey) ?? null;
  }
  async query(_c: unknown, tenantId: string, prefix: string) {
    return { items: this.rows.filter((r) => r.tenantId === tenantId && String(r.entityKey).startsWith(prefix)), hasMore: false };
  }
  async queryGSI(_c: unknown, _i: string, key: string, sk: string, _op: string, _f: string, values: Row = {}) {
    const items = this.rows.filter((r) => r.gsi1pk === key && String(r.gsi1sk).startsWith(sk)
      && (values[':teacherId'] === undefined || r.primaryTeacherId === values[':teacherId'])
      && (values[':entityType'] === undefined || r.entityType === values[':entityType']));
    return { items, hasMore: false };
  }
}

const STAFF_ID: Partial<Record<string, string>> = { 'persona-teacher': 'staff-teacher' };

async function listTable(sectionId: string, itemId: string): Promise<Record<Persona, string | number>> {
  const table = new AcademicsTable();
  const h = createAccessHarness({ service: 'academics' });
  jest.spyOn(h.identityClient, 'getOwnStaffId').mockImplementation(async (userId: unknown) => ({ staffId: STAFF_ID[userId as string], failed: false }));
  const storage = { downloadUrl: jest.fn().mockResolvedValue('signed') };
  const controller = new ClassworkAttachmentsController(new ClassworkAttachmentsService(table as never, new DataScopeService(h.identityClient, table as never), storage as never));
  const query = { schoolId: SCHOOL, sectionId };
  const outcome = await roleTable(h, { controller: ClassworkAttachmentsController, handler: ClassworkAttachmentsController.prototype.list, params: { itemId }, query },
    async (tenant, req) => {
      const list = await controller.list(itemId, query as never, tenant as never, req);
      if (list.items[0]?.downloadUrl !== 'signed') throw new Error('no signed download');
    });
  expect(storage.downloadUrl.mock.calls.length).toBe(Object.values(outcome).filter((o) => o === 'allow').length);
  return outcome as Record<Persona, string | number>;
}

afterEach(() => jest.restoreAllMocks());

describe('classwork attachment list scope (ACAD-8.B08, ACAD-REVIEW-65)', () => {
  const refusedOutside = { Accountant: 403, Nurse: 403, NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403 };

  it('a published item of the student\'s own classroom: staff in scope, the student and the parent', async () => {
    expect(await listTable(OWN, 'published')).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow', Staff: 'allow', Counselor: 'allow',
      Parent: 'allow', Student: 'allow', ...refusedOutside,
    });
  });

  it('another classroom: the teacher, the student and the parent are refused before any URL is signed', async () => {
    expect(await listTable(OTHER, 'other')).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 403, Staff: 'allow', Counselor: 'allow',
      Parent: 403, Student: 403, ...refusedOutside,
    });
  });

  it.each(['draft', 'scheduled'])('a %s item: staff in scope only; the student and the parent see no such item', async (itemId) => {
    expect(await listTable(OWN, itemId)).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow', Staff: 'allow', Counselor: 'allow',
      Parent: 404, Student: 404, ...refusedOutside,
    });
  });
});
