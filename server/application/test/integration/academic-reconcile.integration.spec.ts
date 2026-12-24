import { randomUUID } from 'crypto';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { loadTenantRows, reconcileTenant } from '../../microservices/academics/src/reconcile/academic-reconcile';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

/**
 * ACAD-10.B02 — the reconciliation reads a tenant's rows by key prefix and
 * entity type (and nothing of another tenant), over DynamoDB Local, and
 * counts each seeded drift once.
 */
describe('academic reconciliation over DynamoDB Local (ACAD-10.B02)', () => {
  const table = uniqueTableName('academic-reconcile');
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const tenantId = randomUUID();
  const otherTenant = randomUUID();
  const S = randomUUID();
  const pk = `TENANT#${tenantId}#SCHOOL#${S}`;

  const put = async (items: Array<Record<string, unknown>>) => {
    for (let i = 0; i < items.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) } }));
    }
  };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    const students = Array.from({ length: 120 }, (_, i) => ({
      tenantId, entityKey: `STUDENT#st-${i}`, entityType: 'STUDENT', studentId: `st-${i}`, firstName: `F${i}`, lastName: 'Rai',
      dateOfBirth: `2015-01-${String((i % 28) + 1).padStart(2, '0')}`, currentGradeLevel: i === 0 ? '9' : '5', gsi1pk: pk,
      ...(i === 1 && { isTestRecord: true }),
    }));
    await put([
      ...students,
      { tenantId, entityKey: `STUDENT#st-0#DOC#1`, entityType: 'STUDENT_DOCUMENT' },
      { tenantId, entityKey: `STUDENT#dup`, entityType: 'STUDENT', studentId: 'dup', firstName: 'F2', lastName: 'Rai', dateOfBirth: '2015-01-03', gsi1pk: pk },
      { tenantId, entityKey: `COURSE#${S}#c-1`, entityType: 'COURSE', courseId: 'c-1', schoolId: S, gradeLevels: ['5'] },
      { tenantId, entityKey: `SECTION#${S}#sec-a`, entityType: 'SECTION', schoolId: S, sectionId: 'sec-a', courseId: 'c-1', isActive: true, currentEnrollment: 3, primaryTeacherId: 't' },
      { tenantId, entityKey: `SECTION#${S}#sec-b`, entityType: 'SECTION', schoolId: S, sectionId: 'sec-b', courseId: 'c-1', isActive: true, currentEnrollment: 0 },
      { tenantId, entityKey: `SEC_ENROLL#${S}#sec-a#st-0`, entityType: 'SEC_ENROLL', schoolId: S, sectionId: 'sec-a', studentId: 'st-0', isActive: true },
      { tenantId, entityKey: `SEC_ENROLL#${S}#sec-a#st-2`, entityType: 'SEC_ENROLL', schoolId: S, sectionId: 'sec-a', studentId: 'st-2', isActive: true },
      { tenantId, entityKey: `ENROLLMENT#${S}#y1#st-1`, entityType: 'ENROLLMENT', schoolId: S, academicYearId: 'y1', studentId: 'st-1', status: 'enrolled' },
      { tenantId, entityKey: `ENROLLMENT#${S}#y1#st-2`, entityType: 'ENROLLMENT', schoolId: S, academicYearId: 'y1', studentId: 'st-2', status: 'enrolled' },
      { tenantId, entityKey: `GRADE#st-2#c-1#t1`, entityType: 'GRADE', schoolId: S, studentId: 'st-2', courseId: 'c-1', academicYearId: 'y1', sectionId: 'sec-gone' },
      { tenantId, entityKey: `GRADE#st-9#c-1#t1`, entityType: 'GRADE', schoolId: S, studentId: 'st-9', courseId: 'c-1', academicYearId: 'y1', sectionId: 'sec-a' },
      { tenantId: otherTenant, entityKey: `SECTION#${S}#sec-x`, entityType: 'SECTION', schoolId: S, sectionId: 'sec-x', isActive: true, currentEnrollment: 9 },
    ]);
  });

  afterAll(() => deleteCoreTable(raw, table));

  it('loads only this tenant, by type, and counts each seeded drift', async () => {
    const rows = await loadTenantRows(client, table, tenantId);
    expect(rows.students).toHaveLength(121);
    expect(rows.sections.map((s) => s.sectionId).sort()).toEqual(['sec-a', 'sec-b']);
    expect(reconcileTenant(rows, '2026-11-20')).toEqual({
      ATTENDANCE_MARKER_DRIFT: 0,
      GRADE_NOT_IN_COURSE: 1,
      GRADE_SECTION_MISSING: 1,
      GRADE_STUDENT_NOT_ENROLLED: 1,
      SECTION_NO_TEACHER_OF_RECORD: 1,
      DUPLICATE_CANDIDATE_GROUPS: 1,
      TEST_RECORD_IN_REPORTING: 1,
      SECTION_COUNTER_DRIFT: 1,
    });
  });
});
