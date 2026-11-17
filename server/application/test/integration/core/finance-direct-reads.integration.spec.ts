/**
 * CORE-3.B07: finance's direct academic-year read returns what identity's own
 * route returns for the same table, and only the caller tenant's rows. (The
 * tenant boundary in production is the ABAC LeadingKeys condition, which
 * DynamoDB Local does not evaluate; this pins the key shape it relies on.)
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService as IdentityDynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { AcademicYearsService } from '../../../microservices/identity/src/academic-years/academic-years.service';
import { DirectReads, sameAcademicYears } from '../../../microservices/finance/src/common/services/direct-reads';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000a1';
const T2 = 'c0de0000-0000-4000-8000-0000000000a2';
const SCHOOL = 'c0de0000-0000-4000-8000-0000000000b1';

describe('finance direct reads (CORE-3.B07, DynamoDB Local)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;

  const put = (Item: Record<string, unknown>) => doc.send(new PutCommand({ TableName: table, Item }));
  const ctx = (tenantId: string) => ({ tenantId, userId: 'u', email: '', role: 'Accountant', jwtToken: 'j' });

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    process.env.IDENTITY_TABLE_NAME = table;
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
  }, 60000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw?.destroy();
  });

  it('returns the same years as identity\'s academic-years route, and nothing from another tenant', async () => {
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
});
