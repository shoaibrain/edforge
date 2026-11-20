/**
 * ACAD-2.B04 (#1253.2): GET /academics/courses/usage counts, per course, the
 * year's offerings, active sections, distinct teachers and enrolled students,
 * across every page. Real controller and service over DynamoDB Local.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { GlobalExceptionFilter } from '@app/exceptions';
import { ZodValidationPipe } from 'nestjs-zod';
import request = require('supertest');
import { PermissionGuard } from '../../microservices/academics/src/common/guards/permission.guard';
import { AcademicAggregatesStaffOnlyGuard } from '../../microservices/academics/src/common/guards/academic-aggregates-staff-only.guard';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../../microservices/academics/src/common/services/academics-events.service';
import { IdentityClientService } from '../../microservices/academics/src/common/services/identity-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { CoursesController } from '../../microservices/academics/src/courses/courses.controller';
import { CoursesService } from '../../microservices/academics/src/courses/courses.service';
import { StandardAlignmentService } from '../../microservices/academics/src/standards/standard-alignment.service';
import { CourseRulesService } from '../../microservices/academics/src/courses/course-rules.service';
import { createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { createCourseOfferingEntity } from '../../microservices/academics/src/common/entities/course-offering.entity';
import { createSectionEnrollmentEntity } from '../../microservices/academics/src/common/entities/section-enrollment.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('course usage (DynamoDB Local, ACAD-2.B04)', () => {
  const table = uniqueTableName('course-usage');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const year = randomUUID();
  const lastYear = randomUUID();
  const courseA = randomUUID();
  const courseB = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  let app: INestApplication;
  const audit = { createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1 };

  const offering = (courseId: string, sessionId: string) =>
    createCourseOfferingEntity(tenantId, schoolId, randomUUID(), { courseId, academicSessionId: sessionId, ...audit } as never);
  const section = (courseId: string, academicYearId: string, n: string, isActive: boolean, teacher: string, co: string[] = []) =>
    createSectionEntity(tenantId, randomUUID(), schoolId, {
      courseId, academicYearId, sectionNumber: n, primaryTeacherId: teacher, coTeacherIds: co, maxEnrollment: 900,
      currentEnrollment: 0, isActive, ...audit,
    } as never);
  const a1 = section(courseA, year, '1', true, 'teacher-1', ['teacher-2']);
  const a2 = section(courseA, year, '2', true, 'teacher-2');
  const aClosed = section(courseA, year, '3', false, 'teacher-9');
  const aOld = section(courseA, lastYear, '4', true, 'teacher-8');
  const b1 = section(courseB, year, '1', true, 'teacher-3');

  // 600 enrolled students in a1 cross the 500-row page; 40 of them are also in a2.
  const students = Array.from({ length: 600 }, () => randomUUID());
  const withdrawn = randomUUID();
  const seat = (sectionId: string, courseId: string, studentId: string, academicYearId = year) =>
    createSectionEnrollmentEntity(tenantId, schoolId, sectionId, studentId, { courseId, academicYearId, enrolledBy: 'op' });
  const schoolEnrollment = (studentId: string, status: string) =>
    createEnrollmentEntity(tenantId, randomUUID(), studentId, schoolId, year, {
      gradeLevel: '9', status, enrollmentDate: '2026-04-14', enrollmentType: 'new', ...audit,
    } as never);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const rows = [
      offering(courseA, 'term-1'), offering(courseA, 'term-2'), offering(courseA, 'old-term'), offering(courseB, 'missing-term'),
      a1, a2, aClosed, aOld, b1,
      ...students.map((s) => seat(a1.sectionId, courseA, s)),
      ...students.slice(0, 40).map((s) => seat(a2.sectionId, courseA, s)),
      seat(a2.sectionId, courseA, withdrawn),
      seat(aClosed.sectionId, courseA, randomUUID()),
      ...students.map((s) => schoolEnrollment(s, 'enrolled')),
      schoolEnrollment(withdrawn, 'withdrawn'),
    ];
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map(Item => ({ PutRequest: { Item } })) } }));
    }
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const identity = {
      getAcademicSession: jest.fn(async (_school: string, id: string) =>
        id === 'missing-term' ? null : { academicSessionId: id, academicYearId: id === 'old-term' ? lastYear : year }),
    };
    const module = await Test.createTestingModule({
      controllers: [CoursesController],
      providers: [
        CoursesService,
        StandardAlignmentService,
        CourseRulesService,
        { provide: DynamoDBClientService, useValue: ddb },
        { provide: AcademicsEventsService, useValue: {} },
        { provide: IdentityClientService, useValue: identity },
        { provide: AcademicAuditService, useValue: {} },
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionGuard).useValue({ canActivate: () => true })
      .overrideGuard(AcademicAggregatesStaffOnlyGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    app.use((req, _res, next) => {
      req.user = { tenantId, userId: 'fixture-operator', globalRole: 'TenantAdmin' };
      next();
    });
    app.useGlobalPipes(new ZodValidationPipe());
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
  });

  it('counts each course once per student and teacher, for the year only', async () => {
    const res = await request(app.getHttpServer()).get('/academics/courses/usage').query({ schoolId, academicYearId: year }).expect(200);
    expect(res.body.academicYearId).toBe(year);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items).toEqual(expect.arrayContaining([
      { courseId: courseA, offeringCount: 2, activeSectionCount: 2, teacherCount: 2, enrolledStudentCount: 600 },
      { courseId: courseB, offeringCount: 0, activeSectionCount: 1, teacherCount: 1, enrolledStudentCount: 0 },
    ]));
  });

  it('refuses a query without a valid academic year', async () => {
    await request(app.getHttpServer()).get('/academics/courses/usage').query({ schoolId }).expect(400);
  });
});
