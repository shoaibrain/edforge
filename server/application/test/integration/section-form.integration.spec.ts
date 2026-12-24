/**
 * ACAD-3.B09 (#1264): the classroom form backend over DynamoDB Local. Real
 * controller, section service and rules; identity is a stub. Proves the
 * identifier is unique per course and year (exact on save, across every
 * page), the dry run reports clashes across the school's classrooms, and a
 * dated teacher change keeps history under the version condition.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BatchWriteCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { GlobalExceptionFilter } from '@app/exceptions';
import request = require('supertest');
import { ZodValidationPipe } from 'nestjs-zod';
import { PermissionGuard } from '../../microservices/academics/src/common/guards/permission.guard';
import { AcademicAggregatesStaffOnlyGuard } from '../../microservices/academics/src/common/guards/academic-aggregates-staff-only.guard';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../../microservices/academics/src/common/services/academics-events.service';
import { IdentityClientService } from '../../microservices/academics/src/common/services/identity-client.service';
import { DataScopeService } from '../../microservices/academics/src/common/services/data-scope.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { SectionsController } from '../../microservices/academics/src/sections/sections.controller';
import { SectionsService } from '../../microservices/academics/src/sections/sections.service';
import { SectionEnrollmentService } from '../../microservices/academics/src/sections/section-enrollment.service';
import { SectionRulesService } from '../../microservices/academics/src/sections/section-rules.service';
import { SectionLifecycleService } from '../../microservices/academics/src/sections/section-lifecycle.service';
import { SectionRosterPdfService } from '../../microservices/academics/src/sections/section-roster-pdf.service';
import { SectionsSummaryService } from '../../microservices/academics/src/sections/sections-summary.service';
import { SectionTimetableService } from '../../microservices/academics/src/sections/section-timetable.service';
import { SectionAttentionService } from '../../microservices/academics/src/sections/section-attention.service';
import { SectionCopyYearService } from '../../microservices/academics/src/sections/section-copy-year.service';
import { createCourseEntity, createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('classroom form backend (DynamoDB Local, ACAD-3.B09)', () => {
  const table = uniqueTableName('section-form');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const year = randomUUID();
  const lastYear = randomUUID();
  const [teacher, other, newTeacher] = [randomUUID(), randomUUID(), randomUUID()];
  const [p1, p2, room] = [randomUUID(), randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const oldFlags = process.env.CORE_FLAGS_JSON;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const meta = { createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1 };
  const course = createCourseEntity(tenantId, randomUUID(), schoolId, {
    courseCode: 'SCI-6', courseName: 'Science 6', gradeLevels: ['6'], credits: 1, subjectArea: 'science', courseType: 'required',
    typicalDuration: 'year', isActive: true, periodsPerWeek: 2, ...meta,
  } as never);
  const section = (n: string, o: Record<string, unknown> = {}) => createSectionEntity(tenantId, randomUUID(), schoolId, {
    courseId: course.courseId, courseName: 'Science 6', academicYearId: year, sectionNumber: n, primaryTeacherId: other, maxEnrollment: 30,
    currentEnrollment: 0, isActive: true, ...meta, ...o,
  } as never);
  // Prefix neighbours of "1" and a deleted "6A" fill pages before the real conflict.
  const seeded = [
    ...Array.from({ length: 30 }, (_, i) => section(`1${i}`)),
    section('6A', { isActive: false }),
    section('6A', { academicYearId: lastYear }),
    section('6B', { classPeriodId: p1, primaryTeacherId: other, locationId: room }),
  ];

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = '{}';
    for (let i = 0; i < seeded.length + 1; i += 25) {
      const rows = [course, ...seeded].slice(i, i + 25);
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.map(Item => ({ PutRequest: { Item } })) } }));
    }
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const identity = {
      validateSchoolExists: async () => true,
      validateStaffExists: async () => true,
      getStaff: async () => ({ firstName: 'Sita', lastSurname: 'Rai' }),
      getStaffIfExists: async () => ({ firstName: 'Sita', lastSurname: 'Rai' }),
      getAcademicYears: async () => [{ yearId: year, status: 'active' }],
      getClassPeriod: async (_s: string, id: string) => ({ periodId: id, classPeriodName: 'P' }),
      getLocation: async () => null,
      getSchoolConfiguration: async () => ({ schoolDays: [0, 1, 2, 3, 4, 5] }),
      listBellSchedules: async () => [],
      listClassPeriods: async () => [{ periodId: p1, classPeriodName: 'First' }, { periodId: p2, classPeriodName: 'Second' }],
    };
    const module = await Test.createTestingModule({
      controllers: [SectionsController],
      providers: [
        SectionsService, SectionRulesService, SectionEnrollmentService, SectionLifecycleService, SectionRosterPdfService, AcademicAuditService,
        { provide: SectionsSummaryService, useValue: {} },
        { provide: SectionTimetableService, useValue: {} },
        { provide: SectionAttentionService, useValue: {} },
        { provide: SectionCopyYearService, useValue: {} },
        { provide: DynamoDBClientService, useValue: ddb },
        { provide: AcademicsEventsService, useValue: { publishSectionCreated: async () => undefined, publishSectionUpdated: async () => undefined } },
        { provide: IdentityClientService, useValue: identity },
        { provide: DataScopeService, useValue: { resolveScope: async () => ({ type: 'school', schoolId }), isSectionInScope: () => true } },
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionGuard).useValue({ canActivate: () => true })
      .overrideGuard(AcademicAggregatesStaffOnlyGuard).useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.use((req, _res, next) => {
      req.user = { tenantId, userId: 'fixture-operator', email: 'operator@school.test', globalRole: 'TenantAdmin' };
      next();
    });
    app.useGlobalFilters(new GlobalExceptionFilter());
    app.useGlobalPipes(new ZodValidationPipe());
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

  const body = (n: string, o: Record<string, unknown> = {}) => ({
    courseId: course.courseId, schoolId, academicYearId: year, sectionNumber: n, primaryTeacherId: teacher, maxEnrollment: 30, ...o,
  });

  it('"1" is free beside 10–39, and 6A is free beside a deleted and a last-year 6A', async () => {
    await http().post('/academics/sections').send(body('1')).expect(201);
    const res = await http().post('/academics/sections').send(body('6A', {
      meetings: [{ dayOfWeek: 0, classPeriodId: p2 }, { dayOfWeek: 1, classPeriodId: p2 }],
      staff: [{ staffId: teacher, classroomPosition: 'TeacherOfRecord' }, { staffId: newTeacher, classroomPosition: 'SupportTeacher' }],
      educationalEnvironment: 'Laboratory', instructionLanguage: 'nep',
    })).expect(201);
    expect(res.body).toMatchObject({ coTeacherIds: [newTeacher], meetings: [{ dayOfWeek: 0, classPeriodId: p2 }, { dayOfWeek: 1, classPeriodId: p2 }], instructionLanguage: 'nep' });
  });

  it('refuses an identifier the course uses this year with the code, the classroom and a suggestion', async () => {
    const res = await http().post('/academics/sections').send(body('6B')).expect(409);
    expect(res.body).toMatchObject({ code: 'SECTION_IDENTIFIER_TAKEN', meta: { suggestion: '2' } });
    const free = await http().get('/academics/sections/identifier-availability').query({ schoolId, courseId: course.courseId, academicYearId: year, identifier: '6b' }).expect(200);
    expect(free.body).toMatchObject({ available: false, nextIdentifier: '2' });
  });

  it('the dry run reports a room clash with the legacy every-day period, and availability leaves that cell out', async () => {
    const res = await http().post('/academics/sections/check').send({
      mode: 'create', section: { ...body('6D'), locationId: room, meetings: [{ dayOfWeek: 3, classPeriodId: p1 }] },
    }).expect(200);
    expect(res.body.errors).toEqual([expect.objectContaining({ code: 'SECTION_ROOM_CLASH', meta: expect.objectContaining({ dayOfWeek: 3, classPeriodId: p1 }) })]);
    const free = await http().get('/academics/sections/availability').query({ schoolId, academicYearId: year, locationId: room }).expect(200);
    expect(free.body.free).toHaveLength(6);
    expect(free.body.free.every((m: { classPeriodId: string }) => m.classPeriodId === p2)).toBe(true);
  });

  it('a dated teacher change keeps the old assignment as history and the teacher fields in step', async () => {
    const target = seeded[seeded.length - 1];
    const res = await http().patch(`/academics/sections/${target.sectionId}`).query({ schoolId })
      .send({ primaryTeacherId: newTeacher, effectiveDate: '2026-11-01' }).expect(200);
    expect(res.body.staff).toEqual([{ staffId: newTeacher, classroomPosition: 'TeacherOfRecord', beginDate: '2026-11-01' }]);
    expect(res.body.staffHistory).toEqual([{ staffId: other, classroomPosition: 'TeacherOfRecord', endDate: '2026-10-31' }]);
    const row = (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: EntityKeyBuilder.section(schoolId, target.sectionId) } }))).Item;
    expect(row).toMatchObject({ primaryTeacherId: newTeacher, coTeacherIds: [], version: 2 });
  });
});
