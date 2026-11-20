import { randomUUID } from 'crypto';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { GSIKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('academic audit writer (DynamoDB Local, ACAD-1.B13)', () => {
  const table = uniqueTableName('academic-audit');
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const tenantId = randomUUID();
  let schoolId = '';
  const context = { tenantId, userId: 'user-1', email: 'teacher@example.test', role: 'User', jwtToken: '' };
  const oldTable = process.env.TABLE_NAME;
  let audit: AcademicAuditService;

  const courseKey = () => `COURSE#${schoolId}#course-1`;
  const deactivate = (version: number) => ({
    Update: {
      TableName: table,
      Key: { tenantId, entityKey: courseKey() },
      UpdateExpression: 'SET isActive = :no, #version = #version + :one',
      ConditionExpression: '#version = :version',
      ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: { ':no': false, ':one': 1, ':version': version },
    },
  });
  const event = (mutationId?: string) => ({
    schoolId,
    action: 'COURSE_DEACTIVATED',
    target: { type: 'COURSE', id: 'course-1' },
    before: { isActive: true },
    after: { isActive: false },
    ...(mutationId && { mutationId }),
  });
  const course = () => client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: courseKey() } })).then(r => r.Item);
  const audits = () => client.send(new QueryCommand({
    TableName: table,
    IndexName: 'GSI1',
    KeyConditionExpression: 'gsi1pk = :pk AND begins_with(gsi1sk, :sk)',
    ExpressionAttributeValues: { ':pk': GSIKeyBuilder.schoolScope(tenantId, schoolId), ':sk': 'AUDIT#ACAD#' },
  })).then(r => r.Items ?? []);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    audit = new AcademicAuditService(new DynamoDBClientService());
  });

  beforeEach(async () => {
    schoolId = randomUUID();
    await client.send(new PutCommand({ TableName: table, Item: { tenantId, entityKey: courseKey(), isActive: true, version: 1 } }));
  });

  afterAll(async () => {
    process.env.TABLE_NAME = oldTable;
    await deleteCoreTable(raw, table);
  });

  it('commits the change and its audit row together, readable by school', async () => {
    await expect(audit.commit(client, context, [deactivate(1)], [event('m-commit')])).resolves.toBe('committed');
    expect(await course()).toMatchObject({ isActive: false, version: 2 });
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entityType: 'ACADEMIC_AUDIT', action: 'COURSE_DEACTIVATED', changedBy: 'user-1',
      changes: [{ field: 'isActive', oldValue: true, newValue: false }],
    });
    expect(rows[0].changedByName).toBeUndefined();
    expect(JSON.stringify(rows[0])).not.toContain('teacher@example.test');
  });

  it('one mutation with several events commits a row for each, and its retry records nothing twice', async () => {
    const second = { ...event('m-multi'), action: 'COURSE_RENAMED', before: { courseName: 'A' }, after: { courseName: 'B' } };
    await expect(audit.commit(client, context, [deactivate(1)], [event('m-multi'), second])).resolves.toBe('committed');
    expect((await audits()).map(row => row.action).sort()).toEqual(['COURSE_DEACTIVATED', 'COURSE_RENAMED']);
    await expect(audit.commit(client, context, [deactivate(1)], [event('m-multi'), second])).resolves.toBe('already-recorded');
    expect(await audits()).toHaveLength(2);
  });

  it('rolls both back when the change fails its condition', async () => {
    await expect(audit.commit(client, context, [deactivate(7)], [event('m-stale')])).rejects.toMatchObject({ name: 'TransactionCanceledException' });
    expect(await course()).toMatchObject({ isActive: true, version: 1 });
    expect(await audits()).toHaveLength(0);
  });

  it('rolls the change back when the audit row cannot be written', async () => {
    const tooLarge = { ...event('m-large'), reason: 'x'.repeat(410 * 1024) };
    await expect(audit.commit(client, context, [deactivate(1)], [tooLarge])).rejects.toBeDefined();
    expect(await course()).toMatchObject({ isActive: true, version: 1 });
  });

  it('a retry of a committed mutation records nothing twice', async () => {
    await audit.commit(client, context, [deactivate(1)], [event('m-retry')]);
    await expect(audit.commit(client, context, [deactivate(1)], [event('m-retry')])).resolves.toBe('already-recorded');
    expect(await course()).toMatchObject({ isActive: false, version: 2 });
    expect(await audits()).toHaveLength(1);
  });

  it('without a mutation id a stale retry is an error, not a silent success', async () => {
    await audit.commit(client, context, [deactivate(1)], [event()]);
    await expect(audit.commit(client, context, [deactivate(1)], [event()])).rejects.toMatchObject({ name: 'TransactionCanceledException' });
    expect(await audits()).toHaveLength(1);
  });
});
