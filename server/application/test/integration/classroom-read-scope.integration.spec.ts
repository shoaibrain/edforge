/**
 * W1C-1.1: the classroom roster and classwork reads follow the caller's
 * scope over DynamoDB Local — the real controllers, enrollment and classwork
 * services and DataScopeService; only the identity role lookup is a stub.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { GlobalExceptionFilter } from '@app/exceptions';
import request = require('supertest');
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
import { ClassworkController } from '../../microservices/academics/src/classwork/classwork.controller';
import { ClassworkService } from '../../microservices/academics/src/classwork/classwork.service';
import { StandardAlignmentService } from '../../microservices/academics/src/standards/standard-alignment.service';
import { createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { createSectionEnrollmentEntity } from '../../microservices/academics/src/common/entities/section-enrollment.entity';
import { createClassworkItemEntity } from '../../microservices/academics/src/common/entities/classwork.entity';
import { EntityKeyBuilder, GSIKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('classroom reads follow the caller\'s scope (DynamoDB Local, W1C-1.1)', () => {
  const table = uniqueTableName('classroom-read-scope');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const year = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  let app: INestApplication;
  const meta = { createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1 };

  const teacherStaffId = randomUUID();
  const [own, other] = [randomUUID(), randomUUID()];
  const [child, stranger] = [randomUUID(), randomUUID()];
  const roles: Record<string, { role: string; staffId?: string }> = {
    teacher: { role: 'Teacher', staffId: teacherStaffId },
    parent: { role: 'Parent' },
    student: { role: 'Student' },
    principal: { role: 'Principal' },
  };

  const section = (sectionId: string, primaryTeacherId: string) => createSectionEntity(tenantId, sectionId, schoolId, {
    courseId: randomUUID(), courseName: 'Science', academicYearId: year, sectionNumber: sectionId.slice(0, 4), primaryTeacherId,
    maxEnrollment: 30, currentEnrollment: 1, isActive: true, ...meta,
  } as never);
  const student = (studentId: string, portalUserId: string, guardianUserId: string) => ({
    tenantId, entityKey: EntityKeyBuilder.student(studentId), entityType: 'STUDENT', studentId, primarySchoolId: schoolId,
    firstName: studentId.slice(0, 4), lastName: 'Rai', status: 'active', portalUserId, guardians: [{ userId: guardianUserId }],
    gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId), gsi1sk: `STUDENT#${studentId}`,
  });
  const enrollment = (sectionId: string, studentId: string) => createSectionEnrollmentEntity(tenantId, schoolId, sectionId, studentId, {
    courseId: 'course', academicYearId: year, studentName: `${studentId.slice(0, 4)} Rai`, enrolledBy: 'op',
  });
  const classwork = (sectionId: string) => createClassworkItemEntity(tenantId, randomUUID(), schoolId, sectionId, {
    type: 'assignment', title: `Homework ${sectionId.slice(0, 4)}`, sortOrder: 0, status: 'published', createdBy: 'op',
  });

  beforeAll(async () => {
    for (const level of ['log', 'debug', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const rows = [
      section(own, teacherStaffId), section(other, randomUUID()),
      student(child, 'student', 'parent'), student(stranger, 'someone-else', 'another-parent'),
      { tenantId, entityKey: EntityKeyBuilder.guardianLink('parent', child), entityType: 'GUARDIAN_LINK', userId: 'parent', studentId: child },
      enrollment(own, child), enrollment(other, stranger),
      classwork(own), classwork(other),
    ];
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.map((Item) => ({ PutRequest: { Item } })) } }));

    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const identity = { getUserRole: async (userId: string) => roles[userId] ?? null };
    const module = await Test.createTestingModule({
      controllers: [SectionsController, ClassworkController],
      providers: [
        SectionsService, SectionRulesService, SectionEnrollmentService, SectionLifecycleService, SectionRosterPdfService, AcademicAuditService,
        ClassworkService, DataScopeService,
        { provide: StandardAlignmentService, useValue: {} },
        { provide: SectionsSummaryService, useValue: {} },
        { provide: SectionTimetableService, useValue: {} },
        { provide: SectionAttentionService, useValue: {} },
        { provide: SectionCopyYearService, useValue: {} },
        { provide: DynamoDBClientService, useValue: ddb },
        { provide: AcademicsEventsService, useValue: {} },
        { provide: IdentityClientService, useValue: identity },
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionGuard).useValue({ canActivate: () => true })
      .overrideGuard(AcademicAggregatesStaffOnlyGuard).useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.use((req, _res, next) => {
      const userId = String(req.headers['x-test-user']);
      req.user = { tenantId, userId, globalRole: userId === 'admin' ? 'TenantAdmin' : 'User' };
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
    jest.restoreAllMocks();
  });

  const roster = (user: string, sectionId: string) =>
    request(app.getHttpServer()).get(`/academics/sections/${sectionId}/students`).query({ schoolId }).set('x-test-user', user);
  const work = (user: string, sectionId: string) =>
    request(app.getHttpServer()).get('/academics/classwork').query({ sectionId, schoolId }).set('x-test-user', user);

  describe('GET /academics/sections/:id/students', () => {
    it('a teacher reads their own classroom and is refused another', async () => {
      const ok = await roster('teacher', own).expect(200);
      expect(ok.body.students.map((s: { studentId: string }) => s.studentId)).toEqual([child]);
      const refused = await roster('teacher', other).expect(403);
      expect(refused.body.code).toBe('SECTION_OUT_OF_SCOPE');
    });

    it('a parent and a student are refused the full roster, even of their own classroom', async () => {
      for (const user of ['parent', 'student']) {
        expect((await roster(user, own).expect(403)).body.code).toBe('SECTION_OUT_OF_SCOPE');
      }
    });

    it('a principal and a tenant admin read any classroom', async () => {
      for (const user of ['principal', 'admin']) {
        expect((await roster(user, other).expect(200)).body.students.map((s: { studentId: string }) => s.studentId)).toEqual([stranger]);
      }
    });
  });

  describe('GET /academics/classwork', () => {
    it('a teacher reads their own classroom\'s classwork and is refused another', async () => {
      expect((await work('teacher', own).expect(200)).body.items).toHaveLength(1);
      expect((await work('teacher', other).expect(403)).body.code).toBe('SECTION_OUT_OF_SCOPE');
    });

    it('a parent reads their child\'s classroom and is refused another', async () => {
      expect((await work('parent', own).expect(200)).body.items).toHaveLength(1);
      expect((await work('parent', other).expect(403)).body.code).toBe('SECTION_OUT_OF_SCOPE');
    });

    it('a student reads their own classroom and is refused another', async () => {
      expect((await work('student', own).expect(200)).body.items).toHaveLength(1);
      expect((await work('student', other).expect(403)).body.code).toBe('SECTION_OUT_OF_SCOPE');
    });

    it('a principal reads any classroom', async () => {
      expect((await work('principal', other).expect(200)).body.items).toHaveLength(1);
    });
  });
});
