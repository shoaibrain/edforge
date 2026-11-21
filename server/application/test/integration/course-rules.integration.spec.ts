/**
 * ACAD-2.B02 (PR #1180, #1246.1): the course rules read every page (a course
 * code past the first 500 rows is still taken), report what an edit touches,
 * and refuse in the standard envelope. Real controller and services over
 * DynamoDB Local.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BatchWriteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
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
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createSectionEnrollmentEntity } from '../../microservices/academics/src/common/entities/section-enrollment.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('course rules (DynamoDB Local, ACAD-2.B02)', () => {
  const table = uniqueTableName('course-rules');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const yearId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const oldFlags = process.env.CORE_FLAGS_JSON;
  let app: INestApplication;

  const course = (courseId: string, code: string, name: string, gradeLevels: string[]) =>
    createCourseEntity(tenantId, courseId, schoolId, {
      courseCode: code, courseName: name, gradeLevels, credits: 1, subjectArea: 'mathematics', courseType: 'required',
      typicalDuration: 'year', isActive: true, createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1,
    } as never);

  // 505 filler courses sort before the one holding the code, so it sits past the first page.
  const filler = Array.from({ length: 505 }, (_, i) => course(randomUUID(), `F${String(i).padStart(3, '0')}`, `A filler ${i}`, ['5']));
  const holderId = randomUUID();
  const holder = course(holderId, 'ZZ-MATH', 'Zz Mathematics', ['9', '10']);
  const section = (sectionNumber: string, isActive: boolean, classPeriodId?: string) =>
    createSectionEntity(tenantId, randomUUID(), schoolId, {
      courseId: holderId, academicYearId: yearId, sectionNumber, primaryTeacherId: 'teacher', maxEnrollment: 30,
      currentEnrollment: 1, isActive, classPeriodId, createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1,
    } as never);
  const closed = section('A', false);
  const openOne = section('B', true, 'period-1');
  const openTwo = section('C', true);
  const enroll = (sectionId: string, grade: string) =>
    createSectionEnrollmentEntity(tenantId, schoolId, sectionId, randomUUID(), {
      courseId: holderId, academicYearId: yearId, currentGradeLevel: grade, enrolledBy: 'op',
    });

  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = '{}';
    const rows = [...filler, holder, closed, openOne, openTwo,
      enroll(closed.sectionId, '9'), enroll(openOne.sectionId, '9'), enroll(openOne.sectionId, 'Class 10'), enroll(openTwo.sectionId, '10')];
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({
        RequestItems: { [table]: rows.slice(i, i + 25).map(Item => ({ PutRequest: { Item } })) },
      }));
    }
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const identity = { getSchool: jest.fn().mockResolvedValue({ schoolId, enabledGradeLevels: ['5', '9', '10'] }) };
    const module = await Test.createTestingModule({
      controllers: [CoursesController],
      providers: [
        CoursesService,
        StandardAlignmentService,
        CourseRulesService,
        { provide: DynamoDBClientService, useValue: ddb },
        { provide: AcademicsEventsService, useValue: { publishCourseCreated: jest.fn().mockResolvedValue(undefined), publishCourseUpdated: jest.fn().mockResolvedValue(undefined) } },
        { provide: IdentityClientService, useValue: identity },
        { provide: AcademicAuditService, useValue: {} },
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionGuard).useValue({ canActivate: () => true }).compile();
    for (const svc of [module.get(CoursesService), module.get(CourseRulesService)]) {
      (svc as unknown as { _tenantMetadataReader: unknown })._tenantMetadataReader = { getArchetype: async () => 'PABSON' };
    }
    app = module.createNestApplication();
    app.use((req, _res, next) => {
      req.user = { tenantId, userId: 'fixture-operator', globalRole: 'TenantAdmin' };
      next();
    });
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
    if (oldFlags === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = oldFlags;
  });

  it('code availability finds a code held past the first page', async () => {
    const res = await http().get('/academics/courses/code-availability').query({ schoolId, code: 'ZZ-MATH' }).expect(200);
    expect(res.body).toEqual({ available: false, existingCourseId: holderId, suggestion: 'ZZ-MATH-2' });
    await http().get('/academics/courses/code-availability').query({ schoolId, code: 'FREE-1' }).expect(200, { available: true });
  });

  it('create refuses that code with COURSE_CODE_TAKEN in the standard envelope', async () => {
    const res = await http().post('/academics/courses').send({
      courseCode: 'ZZ-MATH', courseName: 'Another', schoolId, gradeLevels: ['9'], credits: 1, subjectArea: 'mathematics',
      courseType: 'required', typicalDuration: 'year',
    }).expect(409);
    expect(res.body).toMatchObject({ code: 'COURSE_CODE_TAKEN', meta: { existingCourseId: holderId, suggestion: 'ZZ-MATH-2' } });
  });

  it('validate reports every rule and the duplicate warning, and writes nothing', async () => {
    const res = await http().post('/academics/courses/validate').send({
      mode: 'create',
      schoolId,
      course: { courseCode: 'NEW-1', courseName: '  zz   mathematics ', gradeLevels: ['10', '11'], courseType: 'ap', creditType: 'honors' },
    }).expect(200);
    expect(res.body.errors.map((e: { code: string }) => e.code)).toEqual(['COURSE_GRADE_NOT_OFFERED', 'COURSE_CREDIT_TYPE_MISMATCH']);
    expect(res.body.warnings).toEqual([expect.objectContaining({ code: 'COURSE_POSSIBLE_DUPLICATE', meta: { matches: [expect.objectContaining({ courseId: holderId })] } })]);
    await http().get('/academics/courses/code-availability').query({ schoolId, code: 'NEW-1' }).expect(200, { available: true });
  });

  it('create saves a likely duplicate and returns the warning with it (ACAD-2.B03)', async () => {
    const res = await http().post('/academics/courses').send({
      courseCode: 'ZZ-MATH-B', courseName: 'ZZ  MATHEMATICS', schoolId, gradeLevels: ['10'], credits: 1, subjectArea: 'mathematics',
      courseType: 'required', typicalDuration: 'year',
    }).expect(201);
    expect(res.body.warnings).toEqual([expect.objectContaining({ code: 'COURSE_POSSIBLE_DUPLICATE', meta: { matches: [expect.objectContaining({ courseId: holderId })] } })]);
    const read = await http().get(`/academics/courses/${res.body.courseId}`).query({ schoolId }).expect(200);
    expect(read.body.requirement).toBe('compulsory');
  });

  it('a PATCH stores the requirement and reads it back (ACAD-2.B05)', async () => {
    const res = await http().patch(`/academics/courses/${holderId}`).query({ schoolId }).send({ requirement: 'optional' }).expect(200);
    expect(res.body.requirement).toBe('optional');
    expect((await http().get(`/academics/courses/${holderId}`).query({ schoolId }).expect(200)).body.requirement).toBe('optional');
  });

  it('validate refuses a body school that is not the query school the request was authorized for', async () => {
    const res = await http().post('/academics/courses/validate').query({ schoolId: randomUUID() })
      .send({ mode: 'create', schoolId, course: { courseCode: 'ZZ-MATH' } }).expect(400);
    expect(res.body).toMatchObject({ code: 'SCHOOL_MISMATCH' });
    expect(JSON.stringify(res.body)).not.toContain(holderId);
  });

  it('with acadCourseRules off, create stores no credit type it was not sent and a course-type PATCH keeps the stored one', async () => {
    const created = await http().post('/academics/courses').send({
      courseCode: 'CT-NEW', courseName: 'Credit type off', schoolId, gradeLevels: ['9'], credits: 1, subjectArea: 'mathematics',
      courseType: 'elective', typicalDuration: 'year',
    }).expect(201);
    const createdRow = await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: EntityKeyBuilder.course(schoolId, created.body.courseId) } }));
    expect(createdRow.Item).toBeDefined();
    expect(createdRow.Item).not.toHaveProperty('creditType');

    const storedId = randomUUID();
    await client.send(new PutCommand({ TableName: table, Item: { ...course(storedId, 'CT-OLD', 'Credit type kept', ['9']), creditType: 'academic' } }));
    await http().patch(`/academics/courses/${storedId}`).query({ schoolId }).send({ courseType: 'ap' }).expect(200);
    const stored = await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: EntityKeyBuilder.course(schoolId, storedId) } }));
    expect(stored.Item).toMatchObject({ courseType: 'ap', creditType: 'academic' });
  });

  it('impact counts active sections, sections per student grade and timetable placements', async () => {
    const res = await http().get(`/academics/courses/${holderId}/impact`).query({ schoolId }).expect(200);
    expect(res.body).toMatchObject({ activeSectionCount: 2, examCount: 0, timetableSlots: 1 });
    expect(res.body.activeSectionsByGrade).toHaveLength(2);
    expect(res.body.activeSectionsByGrade).toEqual(expect.arrayContaining([{ grade: '9', sectionCount: 1 }, { grade: '10', sectionCount: 2 }]));
  });

  it('deactivation counts every active section, past the inactive one that sorts first', async () => {
    const res = await http().delete(`/academics/courses/${holderId}`).query({ schoolId }).expect(400);
    expect(res.body).toMatchObject({ code: 'COURSE_HAS_ACTIVE_SECTIONS', meta: { sectionCount: 2 } });
  });
});
