/**
 * ACAD-8.B04 (#1255.4): CourseLearningStandard over DynamoDB Local. A PATCH
 * through the real courses controller aligns a course by catalogue ids
 * (unknown ids refused); copied standards[] labels are refused once
 * acadStandardIds enforces; the migration moves stored labels to ids,
 * keeps what it cannot match, and audits each course. With the flag
 * turned off again, resending the stored ids unchanged still saves.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BatchWriteCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { GlobalExceptionFilter } from '@app/exceptions';
import request = require('supertest');
import { PermissionGuard } from '../../microservices/academics/src/common/guards/permission.guard';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../../microservices/academics/src/common/services/academics-events.service';
import { IdentityClientService } from '../../microservices/academics/src/common/services/identity-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { CoursesController } from '../../microservices/academics/src/courses/courses.controller';
import { CoursesService } from '../../microservices/academics/src/courses/courses.service';
import { CourseRulesService } from '../../microservices/academics/src/courses/course-rules.service';
import { createCourseEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { StandardAlignmentService } from '../../microservices/academics/src/standards/standard-alignment.service';
import { ContentStandardsService } from '../../microservices/academics/src/standards/content-standards.service';
import { LearningStandardsService } from '../../microservices/academics/src/standards/learning-standards.service';
import { StandardsImportService } from '../../microservices/academics/src/standards/standards-import.service';
import { CourseStandardsMigrationService } from '../../microservices/academics/src/standards/course-standards-migration.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('course standards by id (DynamoDB Local, ACAD-8.B04)', () => {
  const table = uniqueTableName('course-standards');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'head-1', jwtToken: 'jwt', role: 'User' } as any;
  const meta = { createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1 };
  const course = (code: string, standards?: unknown[]) => createCourseEntity(tenantId, randomUUID(), schoolId, {
    courseCode: code, courseName: `Course ${code}`, gradeLevels: ['4'], credits: 1, subjectArea: 'science', courseType: 'required',
    typicalDuration: 'year', isActive: true, ...(standards && { standards }), ...meta,
  } as never);
  const science = course('SCI-4');
  const legacy = course('SCI-5', [
    { standardId: 'old-1', standardCode: 'SCI.4.1', standardName: 'Plants', framework: 'NCF' },
    { standardId: 'old-2', standardCode: 'ART.9', standardName: 'Art', framework: 'NCF' },
  ]);
  let app: INestApplication;
  let migration: CourseStandardsMigrationService;
  let outcomeId: string;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'on' } });
    for (const level of ['log', 'debug', 'error', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: [science, legacy].map((Item) => ({ PutRequest: { Item } })) } }));
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const audit = new AcademicAuditService(ddb);
    const frameworks = new ContentStandardsService(ddb, audit);
    const standards = new LearningStandardsService(ddb, audit, frameworks);
    const ncf = await frameworks.create(schoolId, { title: 'NCF', version: '2076' }, ctx);
    const imported = await new StandardsImportService(ddb, audit, frameworks, standards).import(schoolId, ncf.contentStandardId, {
      format: 'json', standards: [{ learningStandardItemCode: 'SCI.B2', description: 'Band' }, { learningStandardItemCode: 'SCI.4.1', description: 'Plants', parentLearningStandardItemCode: 'SCI.B2' }],
    }, ctx);
    outcomeId = imported.items.find((i) => i.learningStandardItemCode === 'SCI.4.1')!.learningStandardId;
    migration = new CourseStandardsMigrationService(ddb, audit, frameworks, standards);
    const module = await Test.createTestingModule({
      controllers: [CoursesController],
      providers: [
        CoursesService, StandardAlignmentService, CourseRulesService, AcademicAuditService,
        { provide: DynamoDBClientService, useValue: ddb },
        { provide: AcademicsEventsService, useValue: { publishCourseUpdated: jest.fn().mockResolvedValue(undefined) } },
        { provide: IdentityClientService, useValue: {} },
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionGuard).useValue({ canActivate: () => true }).compile();
    for (const svc of [module.get(CoursesService), module.get(CourseRulesService)]) {
      (svc as unknown as { _tenantMetadataReader: unknown })._tenantMetadataReader = { getArchetype: async () => undefined };
    }
    app = module.createNestApplication();
    app.use((req, _res, next) => { req.user = { tenantId, userId: 'fixture-operator', email: 'operator@school.test', globalRole: 'TenantAdmin' }; next(); });
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await deleteCoreTable(raw, table);
    raw.destroy();
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.restoreAllMocks();
  });

  it('PATCH aligns by catalogue id, refuses an unknown id, and refuses copied labels once enforced', async () => {
    const ok = await http().patch(`/academics/courses/${science.courseId}`).query({ schoolId }).send({ learningStandardIds: [outcomeId] }).expect(200);
    expect(ok.body.learningStandardIds).toEqual([outcomeId]);
    const bad = await http().patch(`/academics/courses/${science.courseId}`).query({ schoolId }).send({ learningStandardIds: [randomUUID()] }).expect(400);
    expect(bad.body.code).toBe('LEARNING_STANDARD_UNKNOWN');
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'on', acadStandardIds: 'enforce' } });
    const copied = await http().patch(`/academics/courses/${science.courseId}`).query({ schoolId })
      .send({ standards: [{ standardId: 'x', standardCode: 'SCI.4.1', standardName: 'Plants', framework: 'NCF' }] }).expect(400);
    expect(copied.body.code).toBe('COURSE_STANDARDS_COPIED');
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'on' } });
  });

  it('the migration moves a stored label to its id, keeps the unmatched one, and audits the course', async () => {
    const dry = await migration.migrate(schoolId, true, ctx);
    expect(dry).toEqual({ dryRun: true, coursesWithCopiedStandards: 1, migrated: 0, matched: 1, notFound: 1, ambiguous: 0 });
    const res = await migration.migrate(schoolId, false, ctx, true);
    expect(res.courses![0]).toMatchObject({ courseCode: 'SCI-5', matched: [{ standardCode: 'SCI.4.1', learningStandardId: outcomeId }], unmatched: [{ standardCode: 'ART.9', reason: 'not_found' }] });
    const got = await http().get(`/academics/courses/${legacy.courseId}`).query({ schoolId }).expect(200);
    expect(got.body.learningStandardIds).toEqual([outcomeId]);
    expect(got.body.standards.map((s: { standardCode: string }) => s.standardCode)).toEqual(['ART.9']);
    const audits = ((await client.send(new QueryCommand({ TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#' } }))).Items ?? []).map((a) => a.action);
    expect(audits).toContain('COURSE_STANDARDS_MIGRATED');
    expect((await migration.migrate(schoolId, false, ctx)).migrated).toBe(0);
  });

  it('with acadStandards turned off again, a PATCH resending the stored ids saves; a new id is refused (ACAD-REVIEW-92)', async () => {
    await http().patch(`/academics/courses/${science.courseId}`).query({ schoolId }).send({ learningStandardIds: [outcomeId] }).expect(200);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'off' } });
    try {
      const kept = await http().patch(`/academics/courses/${science.courseId}`).query({ schoolId }).send({ courseName: 'Science 4', learningStandardIds: [outcomeId] }).expect(200);
      expect(kept.body).toMatchObject({ courseName: 'Science 4', learningStandardIds: [outcomeId] });
      const added = await http().patch(`/academics/courses/${science.courseId}`).query({ schoolId }).send({ learningStandardIds: [outcomeId, randomUUID()] }).expect(409);
      expect(added.body.code).toBe('STANDARDS_DISABLED');
    } finally {
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'on' } });
    }
  });
});
