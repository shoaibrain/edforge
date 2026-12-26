/**
 * CORE-1.B07 (XM-03): GSI2 keys enrollments and section enrollments by the
 * bare student id, which two tenants can share. The timeline and student
 * sections reads must return only the caller's tenant's rows.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/academics/src/common/services/dynamodb-client.service';
import { StudentTimelineService } from '../../../microservices/academics/src/students/student-timeline.service';
import { SectionEnrollmentService } from '../../../microservices/academics/src/sections/section-enrollment.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000a1';
const T2 = 'c0de0000-0000-4000-8000-0000000000a2';
const SCHOOL = 'c0de0000-0000-4000-8000-0000000000b1';
const SHARED_STUDENT = 'c0de0000-0000-4000-8000-0000000000c9';

describe('GSI2 tenant filter (CORE-1.B07, DynamoDB Local)', () => {
  const table = uniqueTableName('academics');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc as never);
    for (const tenantId of [T1, T2]) {
      await doc.send(new PutCommand({
        TableName: table,
        Item: {
          tenantId, entityKey: `ENROLLMENT#${tenantId}`, entityType: 'ENROLLMENT', enrollmentId: `enr-${tenantId}`,
          studentId: SHARED_STUDENT, schoolId: SCHOOL, academicYearId: '2026', gradeLevel: '5', status: 'active',
          gsi2pk: SHARED_STUDENT, gsi2sk: 'ENROLLMENT#2026',
        },
      }));
      await doc.send(new PutCommand({
        TableName: table,
        Item: {
          tenantId, entityKey: `SEC_ENROLL#${tenantId}`, entityType: 'SECTION_ENROLLMENT', sectionId: `sec-${tenantId}`,
          studentId: SHARED_STUDENT, schoolId: SCHOOL, academicYearId: '2026', isActive: true,
          gsi2pk: SHARED_STUDENT, gsi2sk: `SEC_ENROLL#2026#sec-${tenantId}`,
        },
      }));
    }
  }, 60000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw?.destroy();
  });

  const ctx = (tenantId: string) => ({ tenantId, userId: 'u', email: '', role: 'TenantAdmin', jwtToken: 'j' });

  it('timeline returns only the caller tenant\'s enrollment', async () => {
    const svc = new StudentTimelineService(ddb, { getAcademicYears: async () => [] } as never, { resolveScope: async () => ({ type: 'school' }), isStudentInScope: () => true, checkStudentInScope: async () => true } as never);
    const got = await svc.getTimeline({ studentId: SHARED_STUDENT }, ctx(T1));
    expect(got.enrollments.map((r) => r.enrollment.enrollmentId)).toEqual([`enr-${T1}`]);
  });

  it('student sections return only the caller tenant\'s section enrollment', async () => {
    const svc = new SectionEnrollmentService(ddb, {} as never, {} as never, {} as never, {} as never);
    const got = await svc.getStudentSections(SHARED_STUDENT, '2026', ctx(T2));
    expect(got.map((s) => s.sectionId)).toEqual([`sec-${T2}`]);
  });
});
