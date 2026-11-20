/**
 * ACAD-2.B08 (#1256.1, #1256.2): GET /academics/grade-level-rules serves the
 * archetype's bands with the school's local-subject replacement, and the PUT
 * commits the setting and its academic audit row together, version-checked.
 * Real controller, service and audit writer over DynamoDB Local.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ZodValidationPipe } from 'nestjs-zod';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { GlobalExceptionFilter } from '@app/exceptions';
import request = require('supertest');
import { PermissionGuard } from '../../microservices/academics/src/common/guards/permission.guard';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { GradeLevelRulesController } from '../../microservices/academics/src/courses/grade-level-rules.controller';
import { GradeLevelRulesService } from '../../microservices/academics/src/courses/grade-level-rules.service';
import { createCourseEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('grade-level rules (DynamoDB Local, ACAD-2.B08)', () => {
  const table = uniqueTableName('grade-level-rules');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const courseId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  const audits = async () => (await client.send(new QueryCommand({
    TableName: table,
    KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
    ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#' },
  }))).Items ?? [];

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    await client.send(new PutCommand({ TableName: table, Item: createCourseEntity(tenantId, courseId, schoolId, {
      courseCode: 'ENG-X', courseName: 'Extra English', gradeLevels: ['4'], credits: 1, subjectArea: 'english_language_arts',
      courseType: 'required', typicalDuration: 'year', isActive: true, createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1,
    } as never) }));
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const module = await Test.createTestingModule({
      controllers: [GradeLevelRulesController],
      providers: [GradeLevelRulesService, AcademicAuditService, { provide: DynamoDBClientService, useValue: ddb }],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionGuard).useValue({ canActivate: () => true }).compile();
    (module.get(GradeLevelRulesService) as unknown as { _tenantMetadataReader: unknown })._tenantMetadataReader = { getArchetype: async () => 'PABSON' };
    app = module.createNestApplication();
    app.use((req, _res, next) => {
      req.user = { tenantId, userId: 'fixture-operator', email: 'operator@school.test', globalRole: 'TenantAdmin' };
      next();
    });
    app.useGlobalPipes(new ZodValidationPipe());
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
  });

  it('serves the bands and no replacement before the school saves one', async () => {
    const res = await http().get('/academics/grade-level-rules').query({ schoolId }).expect(200);
    expect(res.body).toMatchObject({ archetype: 'PABSON', localSubjectReplacement: { replacedBy: null, version: 0 } });
    expect(res.body.bands).toHaveLength(5);
  });

  it('records the replacement with its audit row, then refuses a stale version without writing', async () => {
    const saved = await http().put('/academics/grade-level-rules/local-subject').query({ schoolId })
      .send({ replacedBy: { courseId }, expectedVersion: 0 }).expect(200);
    expect(saved.body.localSubjectReplacement).toMatchObject({ replacedBy: { courseId }, version: 1, updatedBy: 'fixture-operator' });
    expect(await audits()).toEqual([expect.objectContaining({ action: 'CURRICULUM_LOCAL_SUBJECT_REPLACED' })]);

    const stale = await http().put('/academics/grade-level-rules/local-subject').query({ schoolId })
      .send({ replacedBy: null, expectedVersion: 0 }).expect(409);
    expect(stale.body.code).toBe('VERSION_CONFLICT');
    expect(await audits()).toHaveLength(1);

    const cleared = await http().put('/academics/grade-level-rules/local-subject').query({ schoolId })
      .send({ replacedBy: null, expectedVersion: 1 }).expect(200);
    expect(cleared.body.localSubjectReplacement).toMatchObject({ replacedBy: null, version: 2 });
    expect((await audits()).map((a) => a.action).sort()).toEqual(['CURRICULUM_LOCAL_SUBJECT_REPLACED', 'CURRICULUM_LOCAL_SUBJECT_RESTORED']);
  });

  it('with versionCheck on, refuses a change to the saved setting that sends no version, without writing', async () => {
    const oldFlags = process.env.CORE_FLAGS_JSON;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { versionCheck: 'on' } });
    try {
      const before = await audits();
      const missing = await http().put('/academics/grade-level-rules/local-subject').query({ schoolId })
        .send({ replacedBy: { academicSubject: 'english' } }).expect(409);
      expect(missing.body.code).toBe('VERSION_CONFLICT');
      expect(await audits()).toHaveLength(before.length);
      const rules = await http().get('/academics/grade-level-rules').query({ schoolId }).expect(200);
      expect(rules.body.localSubjectReplacement).toMatchObject({ replacedBy: null, version: 2 });
    } finally {
      if (oldFlags === undefined) delete process.env.CORE_FLAGS_JSON;
      else process.env.CORE_FLAGS_JSON = oldFlags;
    }
  });

  it('refuses an unknown course and a replacement naming both a course and a subject', async () => {
    await http().put('/academics/grade-level-rules/local-subject').query({ schoolId })
      .send({ replacedBy: { courseId: randomUUID() } }).expect(400);
    await http().put('/academics/grade-level-rules/local-subject').query({ schoolId })
      .send({ replacedBy: { courseId, academicSubject: 'english' } }).expect(400);
  });
});
