/**
 * CORE-3.B07/3.B08: finance's direct reads return what identity's and
 * academics' own routes return for the same tables, and only the caller
 * tenant's rows. (The tenant boundary in production is the ABAC LeadingKeys
 * condition, which DynamoDB Local does not evaluate; this pins the key shape
 * it relies on.)
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService as IdentityDynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { AcademicYearsService } from '../../../microservices/identity/src/academic-years/academic-years.service';
import { DynamoDBClientService as AcademicsDynamoDBClientService } from '../../../microservices/academics/src/common/services/dynamodb-client.service';
import { EnrollmentService } from '../../../microservices/academics/src/enrollment/enrollment.service';
import { DirectReads, type StudentEnrollmentRecord } from '../../../microservices/finance/src/common/services/direct-reads';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

type Year = { yearId: string; name: string; startDate?: string; endDate?: string };
const sameAcademicYears = (a: Year[], b: Year[]) => {
  const key = (rows: Year[]) => rows.map((y) => `${y.yearId}|${y.name}|${y.startDate ?? ''}|${y.endDate ?? ''}`).sort().join('\n');
  return key(a) === key(b);
};
const sameEnrollmentTypes = (a: Map<string, string>, b: Map<string, string>) =>
  a.size === b.size && [...a].every(([studentId, type]) => b.get(studentId) === type);
const sameStudentEnrollment = (a: StudentEnrollmentRecord, b: StudentEnrollmentRecord) => {
  const key = (r: StudentEnrollmentRecord) => `${r.enrollmentType ?? ''}|${r.entryDate ?? ''}|${r.entrySource ?? ''}`;
  return key(a) === key(b);
};

const T1 = 'c0de0000-0000-4000-8000-0000000000a1';
const T2 = 'c0de0000-0000-4000-8000-0000000000a2';
const SCHOOL = 'c0de0000-0000-4000-8000-0000000000b1';

describe('finance direct reads (CORE-3.B07/3.B08, DynamoDB Local)', () => {
  const table = uniqueTableName('identity');
  const academicsTable = uniqueTableName('academics');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;

  const put = (Item: Record<string, unknown>) => doc.send(new PutCommand({ TableName: table, Item }));
  const ctx = (tenantId: string) => ({ tenantId, userId: 'u', email: '', role: 'Accountant', jwtToken: 'j' });

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    await createCoreTable(raw, academicsTable);
    doc = documentClient(raw);
    process.env.IDENTITY_TABLE_NAME = table;
    process.env.ACADEMICS_TABLE_NAME = academicsTable;
    for (const [yearId, name, startDate, endDate] of [['ay-1', '2082', '2025-04-14', '2026-04-13'], ['ay-2', '2083', '2026-04-14', '2027-04-13']]) {
      await put({
        tenantId: T1, entityKey: `SCHOOL#${SCHOOL}#YEAR#${yearId}`, entityType: 'ACADEMIC_YEAR',
        yearId, schoolId: SCHOOL, name, startDate, endDate, status: 'active', isCurrent: yearId === 'ay-1',
      });
    }
    // Terms share the year prefix and must not be read as years.
    await put({ tenantId: T1, entityKey: `SCHOOL#${SCHOOL}#YEAR#ay-1#TERM#t1`, entityType: 'TERM', termId: 't1', name: 'Term 1' });
    await put({
      tenantId: T2, entityKey: `SCHOOL#${SCHOOL}#YEAR#ay-9`, entityType: 'ACADEMIC_YEAR',
      yearId: 'ay-9', schoolId: SCHOOL, name: 'other tenant', startDate: '2025-01-01', endDate: '2025-12-31', status: 'active', isCurrent: true,
    });
    const enrollment = (tenantId: string, studentId: string, extra: Record<string, unknown>) =>
      doc.send(new PutCommand({
        TableName: academicsTable,
        Item: {
          tenantId, entityKey: `ENROLLMENT#${SCHOOL}#ay-1#${studentId}`, entityType: 'ENROLLMENT',
          enrollmentId: `enr-${studentId}`, studentId, schoolId: SCHOOL, academicYearId: 'ay-1', status: 'active', ...extra,
        },
      }));
    await enrollment(T1, 'st-1', { enrollmentType: 'new', entryDate: '2025-08-01', entrySource: 'import' });
    await enrollment(T1, 'st-2', { enrollmentType: 'returning', enrollmentDate: '2025-04-14' });
    await enrollment(T2, 'st-1', { enrollmentType: 'transfer', entryDate: '2025-05-01' });
  }, 60000);

  afterAll(async () => {
    await deleteCoreTable(raw, academicsTable);
    await deleteCoreTable(raw, table);
    raw?.destroy();
  });

  it('returns the same years as identity\'s academic-years route, and nothing from another tenant', async () => {
    process.env.TABLE_NAME = table;
    const identityDdb = new IdentityDynamoDBClientService();
    jest.spyOn(identityDdb, 'getClient').mockResolvedValue(doc as never);
    const identity = new AcademicYearsService(identityDdb, {} as never);
    const viaRoute = (await identity.listAcademicYears(SCHOOL, ctx(T1) as never, 100)).items.map((y) => ({
      yearId: y.yearId, name: y.name, startDate: y.startDate, endDate: y.endDate,
    }));

    const direct = await new DirectReads(async () => doc).academicYears(SCHOOL, ctx(T1) as never);

    expect(direct.map((y) => y.yearId).sort()).toEqual(['ay-1', 'ay-2']);
    expect(sameAcademicYears(direct, viaRoute)).toBe(true);
  });

  it('returns the same enrollment rows as academics\' internal routes, and nothing from another tenant', async () => {
    process.env.TABLE_NAME = academicsTable;
    const academicsDdb = new AcademicsDynamoDBClientService();
    jest.spyOn(academicsDdb, 'getClient').mockResolvedValue(doc as never);
    const academics = new EnrollmentService(academicsDdb, {} as never, {} as never, {} as never, {} as never);
    const reads = new DirectReads(async () => doc);

    const routeTypes = new Map(
      (await academics.listEnrollmentTypes(SCHOOL, 'ay-1', ctx(T1) as never)).items.map((e) => [e.studentId, e.enrollmentType as string]),
    );
    const directTypes = await reads.enrollmentTypesForYear(SCHOOL, 'ay-1', ctx(T1) as never);
    expect([...directTypes]).toEqual([['st-1', 'new'], ['st-2', 'returning']]);
    expect(sameEnrollmentTypes(directTypes, routeTypes)).toBe(true);

    for (const studentId of ['st-1', 'st-2', 'st-unknown']) {
      const route = await academics.getEnrollmentType(SCHOOL, 'ay-1', studentId, ctx(T1) as never);
      const direct = await reads.studentEnrollment(SCHOOL, 'ay-1', studentId, ctx(T1) as never);
      expect([studentId, sameStudentEnrollment(direct, route ?? { enrollmentType: null })]).toEqual([studentId, true]);
    }
    expect((await reads.studentEnrollment(SCHOOL, 'ay-1', 'st-1', ctx(T2) as never)).enrollmentType).toBe('transfer');
  });
});
