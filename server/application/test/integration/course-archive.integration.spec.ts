/**
 * ACAD-2.B07 (#1254.4, POL-A6 recommended default): archiving a course is
 * audited in the same transaction, refused while classrooms are active, kept
 * apart from isActive, and archived courses leave the list unless asked for.
 * Real controller, services and audit writer over DynamoDB Local.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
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
import { StandardAlignmentService } from '../../microservices/academics/src/standards/standard-alignment.service';
import { CourseRulesService } from '../../microservices/academics/src/courses/course-rules.service';
import { createCourseEntity, createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('course archive (DynamoDB Local, ACAD-2.B07)', () => {
  const table = uniqueTableName('course-archive');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const oldFlags = process.env.CORE_FLAGS_JSON;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const meta = { createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1 };
  const course = (code: string) => createCourseEntity(tenantId, randomUUID(), schoolId, {
    courseCode: code, courseName: `Course ${code}`, gradeLevels: ['5'], credits: 1, subjectArea: 'mathematics', courseType: 'required',
    typicalDuration: 'year', isActive: true, ...meta,
  } as never);
  const smoke = course('SMOKE-1');
  const taught = course('MATH-5');
  const section = createSectionEntity(tenantId, randomUUID(), schoolId, {
    courseId: taught.courseId, academicYearId: randomUUID(), sectionNumber: 'A', primaryTeacherId: 't', maxEnrollment: 30,
    currentEnrollment: 0, isActive: true, ...meta,
  } as never);

  const codes = async (query: Record<string, string> = {}) =>
    (await http().get('/academics/courses').query({ schoolId, ...query }).expect(200)).body.items.map((c: { courseCode: string }) => c.courseCode).sort();
  const audits = async () => ((await client.send(new QueryCommand({
    TableName: table,
    KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
    ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#' },
  }))).Items ?? []).map((a) => a.action).sort();

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: [smoke, taught, section].map(Item => ({ PutRequest: { Item } })) } }));
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const module = await Test.createTestingModule({
      controllers: [CoursesController],
      providers: [
        CoursesService,
        StandardAlignmentService,
        CourseRulesService,
        AcademicAuditService,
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
    app.use((req, _res, next) => {
      req.user = { tenantId, userId: 'fixture-operator', email: 'operator@school.test', globalRole: 'TenantAdmin' };
      next();
    });
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
    if (oldFlags === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = oldFlags;
  });

  it('flag off: an archive request is refused and nothing changes', async () => {
    process.env.CORE_FLAGS_JSON = '{}';
    const res = await http().patch(`/academics/courses/${smoke.courseId}`).query({ schoolId }).send({ archived: true }).expect(400);
    expect(res.body.code).toBe('COURSE_ARCHIVE_NOT_ENABLED');
    expect(await codes()).toEqual(['MATH-5', 'SMOKE-1']);
    expect(await audits()).toEqual([]);
  });

  it('flag on: archives with its audit row, keeps isActive, and leaves the default list', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCourseArchive: 'on' } });
    const res = await http().patch(`/academics/courses/${smoke.courseId}`).query({ schoolId }).send({ archived: true }).expect(200);
    expect(res.body).toMatchObject({ archived: true, isActive: true });
    expect(res.body.archivedAt).toEqual(expect.any(String));
    expect(await audits()).toEqual(['COURSE_ARCHIVED']);

    expect(await codes()).toEqual(['MATH-5']);
    expect(await codes({ archived: 'true' })).toEqual(['SMOKE-1']);
    expect(await codes({ archived: 'any' })).toEqual(['MATH-5', 'SMOKE-1']);
    const first = await http().get('/academics/courses').query({ schoolId }).expect(200);
    expect(first.body.total).toBe(1);
    await http().get(`/academics/courses/${smoke.courseId}`).query({ schoolId }).expect(200);
  });

  it('refuses archiving a course with an active classroom', async () => {
    const res = await http().patch(`/academics/courses/${taught.courseId}`).query({ schoolId }).send({ archived: true }).expect(400);
    expect(res.body).toMatchObject({ code: 'COURSE_HAS_ACTIVE_SECTIONS', meta: { sectionCount: 1 } });
    expect(await codes()).toEqual(['MATH-5']);
  });

  it('unarchives back into the list, audited', async () => {
    const res = await http().patch(`/academics/courses/${smoke.courseId}`).query({ schoolId }).send({ archived: false }).expect(200);
    expect(res.body.archived).toBe(false);
    expect(res.body).not.toHaveProperty('archivedAt');
    expect(await codes()).toEqual(['MATH-5', 'SMOKE-1']);
    expect(await audits()).toEqual(['COURSE_ARCHIVED', 'COURSE_UNARCHIVED']);
  });
});
