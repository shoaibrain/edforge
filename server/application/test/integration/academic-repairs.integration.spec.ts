import { randomUUID } from 'crypto';
import { BatchWriteCommand, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { AcademicRepairsService } from '../../microservices/academics/src/repairs/academic-repairs.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

/**
 * ACAD-10.B03 — the counter and exam-score repairs over DynamoDB Local: a dry
 * run changes nothing, an apply fixes each row with one audit row in the same
 * transaction, and a second apply finds nothing to do.
 */
describe('academic repairs over DynamoDB Local (ACAD-10.B03)', () => {
  const table = uniqueTableName('academic-repairs');
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const pk = `TENANT#${tenantId}#SCHOOL#${schoolId}`;
  const admin = { tenantId, userId: 'admin-1', role: 'TenantAdmin', jwtToken: '' } as never;
  const oldTable = process.env.TABLE_NAME;
  let svc: AcademicRepairsService;

  const get = (entityKey: string) => client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } })).then((r) => r.Item);
  const audits = () => client.send(new QueryCommand({
    TableName: table, IndexName: 'GSI1',
    KeyConditionExpression: 'gsi1pk = :pk AND begins_with(gsi1sk, :sk)',
    ExpressionAttributeValues: { ':pk': pk, ':sk': 'AUDIT#ACAD#' },
  })).then((r) => r.Items ?? []);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const ddb = new DynamoDBClientService();
    const scoped = Object.assign(Object.create(ddb), { getClient: async () => client });
    svc = new AcademicRepairsService(
      scoped, { resolveScope: async () => ({ type: 'school' }) } as never, new AcademicAuditService(ddb),
      { getTenantMetadata: async () => ({ tenantId, tenantTag: 'internal-dev' }) } as never, {} as never, {} as never, {} as never,
    );
    const items: Array<Record<string, unknown>> = [
      { tenantId, entityKey: `SECTION#${schoolId}#sec-a`, entityType: 'SECTION', sectionId: 'sec-a', schoolId, isActive: true, currentEnrollment: 5, gsi1pk: pk, gsi1sk: 'SECTION#c-1#A' },
      { tenantId, entityKey: `SECTION#${schoolId}#sec-b`, entityType: 'SECTION', sectionId: 'sec-b', schoolId, isActive: true, currentEnrollment: 1, gsi1pk: pk, gsi1sk: 'SECTION#c-1#B' },
      ...['s1', 's2'].map((s) => ({ tenantId, entityKey: `SEC_ENROLL#${schoolId}#sec-a#${s}`, entityType: 'SEC_ENROLL', isActive: true, gsi1pk: pk, gsi1sk: `SEC_ENROLL#sec-a#${s}` })),
      { tenantId, entityKey: `SEC_ENROLL#${schoolId}#sec-a#s3`, entityType: 'SEC_ENROLL', isActive: false, gsi1pk: pk, gsi1sk: 'SEC_ENROLL#sec-a#s3' },
      { tenantId, entityKey: `SEC_ENROLL#${schoolId}#sec-b#s1`, entityType: 'SEC_ENROLL', isActive: true, gsi1pk: pk, gsi1sk: 'SEC_ENROLL#sec-b#s1' },
      { tenantId, entityKey: `ENROLLMENT#${schoolId}#y1#st-1`, entityType: 'ENROLLMENT', enrollmentId: 'en-1', studentId: 'st-1', gsi1pk: pk, gsi1sk: 'ENROLLMENT#y1#st-1' },
      ...[['sc-1', 'en-1'], ['sc-2', 'en-gone']].map(([id, en]) => ({
        tenantId, entityKey: `EXAM_SCORE#e1#${id}`, entityType: 'EXAM_SCORE', examScoreId: id, examId: 'e1', enrollmentId: en, studentId: 'unknown',
        gsi1pk: `tenant#${tenantId}#school#${schoolId}`, gsi1sk: `exam-score#e1#ec-1#${en}`, gsi2pk: 'student#unknown',
      })),
    ];
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: items.map((Item) => ({ PutRequest: { Item } })) } }));
  });

  afterAll(async () => {
    process.env.TABLE_NAME = oldTable;
    await deleteCoreTable(raw, table);
  });

  it('section counters: dry run, apply with audit, then nothing left', async () => {
    const dry = await svc.sectionCounters({ schoolId }, admin);
    expect(dry.items).toEqual([{ key: { sectionId: 'sec-a' }, from: 5, to: 2, status: 'planned' }]);
    expect(await get(`SECTION#${schoolId}#sec-a`)).toMatchObject({ currentEnrollment: 5 });

    const applied = await svc.sectionCounters({ schoolId, apply: true, confirm: true }, admin);
    expect(applied.counts).toEqual({ planned: 0, applied: 1, skipped: 0 });
    expect(await get(`SECTION#${schoolId}#sec-a`)).toMatchObject({ currentEnrollment: 2, updatedBy: 'admin-1' });
    expect((await audits()).filter((a) => a.action === 'SECTION_COUNTER_REPAIRED')).toHaveLength(1);

    expect((await svc.sectionCounters({ schoolId, apply: true, confirm: true }, admin)).items).toEqual([]);
    expect((await audits()).filter((a) => a.action === 'SECTION_COUNTER_REPAIRED')).toHaveLength(1);
  });

  it('exam score students: the resolvable score is re-pointed with its index key, the other counted; a second apply does nothing', async () => {
    const applied = await svc.examScoreStudents({ schoolId, apply: true, confirm: true }, admin);
    expect(applied).toMatchObject({ unresolved: 1, counts: { applied: 1, skipped: 0 } });
    expect(await get('EXAM_SCORE#e1#sc-1')).toMatchObject({ studentId: 'st-1', gsi2pk: 'student#st-1' });
    expect(await get('EXAM_SCORE#e1#sc-2')).toMatchObject({ studentId: 'unknown' });
    const again = await svc.examScoreStudents({ schoolId, apply: true, confirm: true }, admin);
    expect(again).toMatchObject({ unresolved: 1, items: [] });
    expect((await audits()).filter((a) => a.action === 'EXAM_SCORE_STUDENT_REPAIRED')).toHaveLength(1);
  });
});
