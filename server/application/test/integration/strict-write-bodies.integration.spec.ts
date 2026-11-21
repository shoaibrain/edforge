/**
 * ACAD-1.B07 (#1246.7, #1254.1): course PATCH through the real global Zod
 * pipe and the strict-body interceptor, over DynamoDB Local. Activation and
 * deactivation persist with one academic audit row each; under
 * acadStrictDtos=enforce an unknown field refuses the whole request and
 * nothing is written.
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
import { AcademicsEventsService } from '../../microservices/academics/src/common/services/academics-events.service';
import { IdentityClientService } from '../../microservices/academics/src/common/services/identity-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { CoursesController } from '../../microservices/academics/src/courses/courses.controller';
import { CoursesService } from '../../microservices/academics/src/courses/courses.service';
import { StandardAlignmentService } from '../../microservices/academics/src/standards/standard-alignment.service';
import { CourseRulesService } from '../../microservices/academics/src/courses/course-rules.service';
import { createCourseEntity, createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { GSIKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('strict write bodies and audited course activation (DynamoDB Local, ACAD-1.B07)', () => {
  const table = uniqueTableName('strict-bodies');
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const oldTable = process.env.TABLE_NAME;
  let app: INestApplication;
  let ddb: DynamoDBClientService;

  const course = (courseName = 'Science') => createCourseEntity(tenantId, randomUUID(), schoolId, {
    courseCode: `C-${randomUUID().slice(0, 6)}`, courseName, gradeLevels: ['9'], credits: 4, creditType: 'academic',
    subjectArea: 'science', courseType: 'required', typicalDuration: 'year', isActive: true,
    createdAt: 'then', createdBy: 'op', updatedAt: 'then', updatedBy: 'op', version: 1,
  } as never);
  const seed = async (row: object) => client.send(new PutCommand({ TableName: table, Item: row as Record<string, unknown> }));
  const read = async (courseId: string) =>
    (await ddb.getItem<Record<string, unknown>>(client, tenantId, `COURSE#${schoolId}#${courseId}`, true))!;
  const audits = async (courseId: string) => (await client.send(new QueryCommand({
    TableName: table, IndexName: 'GSI1',
    KeyConditionExpression: 'gsi1pk = :pk AND begins_with(gsi1sk, :sk)',
    ExpressionAttributeValues: { ':pk': GSIKeyBuilder.schoolScope(tenantId, schoolId), ':sk': 'AUDIT#ACAD#' },
  }))).Items!.filter(a => a.target.id === courseId).sort((a, b) => a.changedAt.localeCompare(b.changedAt));
  const patch = (courseId: string, body: object) =>
    request(app.getHttpServer()).patch(`/academics/courses/${courseId}`).query({ schoolId }).send(body);
  const mode = (value?: string) => {
    if (value) process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStrictDtos: value } });
    else delete process.env.CORE_FLAGS_JSON;
  };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const module = await Test.createTestingModule({
      controllers: [CoursesController],
      providers: [
        CoursesService,
        StandardAlignmentService,
        CourseRulesService,
        AcademicAuditService,
        { provide: DynamoDBClientService, useValue: ddb },
        { provide: AcademicsEventsService, useValue: { publishCourseUpdated: async () => undefined, publishCourseDeleted: async () => undefined } },
        { provide: IdentityClientService, useValue: {} },
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    app.use((req, _res, next) => {
      req.user = { tenantId, userId: 'operator-1', email: 'operator@example.test', globalRole: 'TenantAdmin' };
      next();
    });
    app.useGlobalPipes(new ZodValidationPipe());
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
  });

  afterEach(() => mode());

  afterAll(async () => {
    await app?.close();
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
  });

  it('deactivates and reactivates a course, each with its audit row', async () => {
    const row = course();
    await seed(row);

    await patch(row.courseId, { isActive: false }).expect(200);
    expect(await read(row.courseId)).toMatchObject({ isActive: false, version: 2 });
    await patch(row.courseId, { isActive: true }).expect(200);
    expect(await read(row.courseId)).toMatchObject({ isActive: true, version: 3 });

    const rows = await audits(row.courseId);
    expect(rows.map(a => a.action)).toEqual(['COURSE_DEACTIVATED', 'COURSE_ACTIVATED']);
    expect(rows[0]).toMatchObject({
      entityType: 'ACADEMIC_AUDIT', schoolId, changedBy: 'operator-1',
      changes: [{ field: 'isActive', oldValue: true, newValue: false }], before: { isActive: true }, after: { isActive: false },
    });
    expect(rows[0].changedByName).toBeUndefined();
  });

  it('a PATCH that does not change the active state writes no audit row', async () => {
    const row = course();
    await seed(row);
    await patch(row.courseId, { isActive: true, courseName: 'Science II' }).expect(200);
    expect(await read(row.courseId)).toMatchObject({ courseName: 'Science II', isActive: true, version: 2 });
    expect(await audits(row.courseId)).toHaveLength(0);
  });

  it('off: an unknown field is dropped as before and the rest saves', async () => {
    const row = course();
    await seed(row);
    await patch(row.courseId, { courseName: 'Physics', isTestRecord: true }).expect(200);
    const saved = await read(row.courseId);
    expect(saved).toMatchObject({ courseName: 'Physics', version: 2 });
    expect(saved.isTestRecord).toBeUndefined();
  });

  it('enforce: a mixed valid and unknown body is refused whole and the record is untouched', async () => {
    mode('enforce');
    const row = course();
    await seed(row);
    const res = await patch(row.courseId, { courseName: 'Physics', isActive: false, isTestRecord: true }).expect(400);
    expect(res.body).toMatchObject({ code: 'UNKNOWN_FIELDS', meta: { fields: [{ field: 'isTestRecord' }] } });
    expect(await read(row.courseId)).toMatchObject({ courseName: 'Science', isActive: true, version: 1 });
    expect(await audits(row.courseId)).toHaveLength(0);
  });

  it('enforce: a clean body saves', async () => {
    mode('enforce');
    const row = course();
    await seed(row);
    await patch(row.courseId, { courseName: 'Biology', gradeLevels: ['9', '10'] }).expect(200);
    expect(await read(row.courseId)).toMatchObject({ courseName: 'Biology', gradeLevels: ['9', '10'] });
  });

  it('refuses an invalid value with 400 before writing', async () => {
    const row = course();
    await seed(row);
    await patch(row.courseId, { isActive: 'no' }).expect(400);
    expect(await read(row.courseId)).toMatchObject({ isActive: true, version: 1 });
  });

  it('refuses to deactivate a course whose active classroom sits behind an inactive one', async () => {
    const row = course();
    await seed(row);
    const section = (sectionNumber: string, isActive: boolean) => createSectionEntity(tenantId, randomUUID(), schoolId, {
      courseId: row.courseId, sectionNumber, isActive, academicYearId: 'year-1', courseName: 'Science',
    } as never);
    await seed(section('A', false));
    await seed(section('B', true));
    const res = await patch(row.courseId, { isActive: false }).expect(400);
    expect(res.body.code).toBe('COURSE_HAS_ACTIVE_SECTIONS');
    expect(await read(row.courseId)).toMatchObject({ isActive: true, version: 1 });
    expect(await audits(row.courseId)).toHaveLength(0);
  });

  it('a stale version is a 409 and neither the course nor the audit is written', async () => {
    const row = course();
    await seed({ ...row, version: 2 });
    const getItem = ddb.getItem.bind(ddb);
    jest.spyOn(ddb, 'getItem').mockImplementationOnce(async () => ({ ...row, version: 1 }) as never).mockImplementation(getItem);
    const res = await patch(row.courseId, { isActive: false }).expect(409);
    expect(res.body.code).toBe('VERSION_CONFLICT');
    expect(await read(row.courseId)).toMatchObject({ isActive: true, version: 2 });
    expect(await audits(row.courseId)).toHaveLength(0);
  });
});
