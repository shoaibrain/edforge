/**
 * ACAD-8.B02 (#1255.2): LearningStandards over DynamoDB Local. A code exists
 * once per framework, the hierarchy reads back by parent, and `resolve`
 * names the ids the school does not hold.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { ContentStandardsService } from '../../microservices/academics/src/standards/content-standards.service';
import { LearningStandardsService } from '../../microservices/academics/src/standards/learning-standards.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('learning standards (DynamoDB Local, ACAD-8.B02)', () => {
  const table = uniqueTableName('learning-standards');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'head-1', jwtToken: 'jwt', role: 'User' } as any;
  let frameworks: ContentStandardsService;
  let svc: LearningStandardsService;

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'on' } });
    for (const level of ['log', 'debug', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const audit = new AcademicAuditService(ddb);
    frameworks = new ContentStandardsService(ddb, audit);
    svc = new LearningStandardsService(ddb, audit, frameworks);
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

  it('builds a competency → outcome hierarchy, refuses a repeated code, and resolves ids', async () => {
    const ncf = await frameworks.create(schoolId, { title: 'NCF', version: '2076' }, ctx);
    const local = await frameworks.create(schoolId, { title: 'Local', version: '1' }, ctx);
    const band = await svc.create(schoolId, { contentStandardId: ncf.contentStandardId, learningStandardItemCode: 'SCI.B2', description: 'Science, grades 4–5', academicSubjectDescriptor: 'Science', gradeLevels: ['4', '5'], learningStandardCategory: 'competency' }, ctx);
    const o1 = await svc.create(schoolId, { contentStandardId: ncf.contentStandardId, learningStandardItemCode: 'SCI.4.1', description: 'Names the parts of a plant', gradeLevels: ['4'], parentLearningStandardId: band.learningStandardId, learningStandardCategory: 'outcome' }, ctx);
    await svc.create(schoolId, { contentStandardId: local.contentStandardId, learningStandardItemCode: 'SCI.4.1', description: 'Same code, other framework' }, ctx);
    await expect(svc.create(schoolId, { contentStandardId: ncf.contentStandardId, learningStandardItemCode: 'sci.4.1', description: 'again' }, ctx)).rejects.toMatchObject({ response: { code: 'LEARNING_STANDARD_CODE_TAKEN' } });
    await expect(svc.create(schoolId, { contentStandardId: randomUUID(), learningStandardItemCode: 'X', description: 'x' }, ctx)).rejects.toMatchObject({ response: { code: 'CONTENT_STANDARD_NOT_FOUND' } });

    const children = await svc.list({ schoolId, parentLearningStandardId: band.learningStandardId }, ctx);
    expect(children.items.map((s) => s.learningStandardItemCode)).toEqual(['SCI.4.1']);
    expect((await svc.list({ schoolId, contentStandardId: ncf.contentStandardId, gradeLevel: '5' }, ctx)).items.map((s) => s.learningStandardItemCode)).toEqual(['SCI.B2']);

    await expect(svc.update(schoolId, band.learningStandardId, { parentLearningStandardId: o1.learningStandardId }, ctx)).rejects.toMatchObject({ response: { code: 'LEARNING_STANDARD_PARENT_CYCLE' } });
    const moved = await svc.update(schoolId, o1.learningStandardId, { parentLearningStandardId: null, gradeLevels: ['4', '5'] }, ctx);
    expect(moved.parentLearningStandardId).toBeUndefined();

    const unknown = randomUUID();
    const { found, missing } = await svc.resolve(client, schoolId, [o1.learningStandardId, unknown, o1.learningStandardId], ctx);
    expect(found.map((s) => s.learningStandardId)).toEqual([o1.learningStandardId]);
    expect(missing).toEqual([unknown]);
  });
});
