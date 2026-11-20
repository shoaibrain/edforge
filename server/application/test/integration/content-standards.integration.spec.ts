/**
 * ACAD-8.B01 (#1255.1): ContentStandards over DynamoDB Local. A framework
 * version exists once per school, an update is bound to the version read,
 * and every write commits its audit row in the same transaction.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ContentStandardsService } from '../../microservices/academics/src/standards/content-standards.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('content standards (DynamoDB Local, ACAD-8.B01)', () => {
  const table = uniqueTableName('content-standards');
  const tenantId = randomUUID();
  const [schoolId, otherSchool] = [randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'head-1', email: 'head@example.test', jwtToken: 'jwt', role: 'User' } as any;
  let svc: ContentStandardsService;

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'on' } });
    for (const level of ['log', 'debug', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    svc = new ContentStandardsService(ddb, new AcademicAuditService(ddb));
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.restoreAllMocks();
  });

  const audits = async () => (await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': `AUDIT#ACAD#${schoolId}#` },
  }))).Items ?? [];

  it('creates once per school, updates against the version read, and audits each write', async () => {
    const ncf = await svc.create(schoolId, { title: 'National Curriculum Framework', version: '2076', publisher: 'CDC', publicationYear: 2076 }, ctx);
    await svc.create(schoolId, { title: 'Local curriculum', version: '1' }, ctx);
    await svc.create(otherSchool, { title: 'National Curriculum Framework', version: '2076' }, ctx);
    await expect(svc.create(schoolId, { title: 'national curriculum framework', version: '2076' }, ctx)).rejects.toMatchObject({ response: { code: 'CONTENT_STANDARD_EXISTS' } });

    const updated = await svc.update(schoolId, ncf.contentStandardId, { beginDate: '2023-04-14', publisher: null }, ctx);
    expect(updated).toMatchObject({ beginDate: '2023-04-14', version: '2076' });
    expect((await svc.get(schoolId, ncf.contentStandardId, ctx)).publisher).toBeUndefined();

    const list = await svc.list(schoolId, ctx);
    expect(list.items.map((c) => c.title)).toEqual(['Local curriculum', 'National Curriculum Framework']);
    expect((await audits()).map((a) => a.action).sort()).toEqual(['CONTENT_STANDARD_CREATED', 'CONTENT_STANDARD_CREATED', 'CONTENT_STANDARD_UPDATED']);
  });
});
