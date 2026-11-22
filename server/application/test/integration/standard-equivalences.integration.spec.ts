/**
 * ACAD-8.B07 (#1255.7): crosswalks over DynamoDB Local. A pair reads from
 * both sides, a repeat is refused, delete removes both sides with the audit
 * rows, and a second delete is not found.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { ContentStandardsService } from '../../microservices/academics/src/standards/content-standards.service';
import { LearningStandardsService } from '../../microservices/academics/src/standards/learning-standards.service';
import { StandardEquivalencesService } from '../../microservices/academics/src/standards/standard-equivalences.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('standard equivalences (DynamoDB Local, ACAD-8.B07)', () => {
  const table = uniqueTableName('standard-equivalences');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'head-1', jwtToken: 'jwt', role: 'User' } as any;

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'on' } });
    for (const level of ['log', 'debug', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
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

  it('links two frameworks\' standards both ways and unlinks both', async () => {
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const audit = new AcademicAuditService(ddb);
    const frameworks = new ContentStandardsService(ddb, audit);
    const standards = new LearningStandardsService(ddb, audit, frameworks);
    const svc = new StandardEquivalencesService(ddb, audit, standards);
    const [ncf, local] = [await frameworks.create(schoolId, { title: 'NCF', version: '2076' }, ctx), await frameworks.create(schoolId, { title: 'Local', version: '1' }, ctx)];
    const a = await standards.create(schoolId, { contentStandardId: ncf.contentStandardId, learningStandardItemCode: 'SCI.4.1', description: 'Plants' }, ctx);
    const b = await standards.create(schoolId, { contentStandardId: local.contentStandardId, learningStandardItemCode: 'L.SCI.4', description: 'Plants (local)' }, ctx);

    await svc.create(schoolId, a.learningStandardId, { targetLearningStandardId: b.learningStandardId, learningStandardEquivalenceStrengthDescriptor: 'identical' }, ctx);
    await expect(svc.create(schoolId, b.learningStandardId, { targetLearningStandardId: a.learningStandardId }, ctx)).rejects.toMatchObject({ response: { code: 'LEARNING_STANDARD_EQUIVALENCE_EXISTS' } });
    expect((await svc.list(schoolId, a.learningStandardId, ctx)).items.map((e) => e.targetLearningStandardItemCode)).toEqual(['L.SCI.4']);
    expect((await svc.list(schoolId, b.learningStandardId, ctx)).items.map((e) => [e.targetLearningStandardItemCode, e.learningStandardEquivalenceStrengthDescriptor])).toEqual([['SCI.4.1', 'identical']]);

    await svc.remove(schoolId, b.learningStandardId, a.learningStandardId, ctx);
    expect((await svc.list(schoolId, a.learningStandardId, ctx)).items).toEqual([]);
    await expect(svc.remove(schoolId, a.learningStandardId, b.learningStandardId, ctx)).rejects.toMatchObject({ response: { code: 'LEARNING_STANDARD_EQUIVALENCE_NOT_FOUND' } });
    const actions = ((await client.send(new QueryCommand({ TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#' } }))).Items ?? []).map((r) => r.action);
    expect(actions.filter((x) => x.startsWith('LEARNING_STANDARD_EQUIVALENCE')).sort()).toEqual(['LEARNING_STANDARD_EQUIVALENCE_CREATED', 'LEARNING_STANDARD_EQUIVALENCE_DELETED']);
  });
});
