import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import request = require('supertest');
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { OpaqueCursorInterceptor } from '@app/common-utils';
import { gradeOverviewResponseSchema } from '@aibrains/shared-types';
import { PermissionGuard } from '../../microservices/academics/src/common/guards/permission.guard';
import { createGradingPolicyEntity } from '../../microservices/academics/src/common/entities/grading-policy.entity';
import { createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { createGradeEntity } from '../../microservices/academics/src/common/entities/grade.entity';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { AcademicsEventsService } from '../../microservices/academics/src/common/services/academics-events.service';
import { DataScopeService } from '../../microservices/academics/src/common/services/data-scope.service';
import { GradingPolicyService } from '../../microservices/academics/src/grades/grading-policy.service';
import { GradesController } from '../../microservices/academics/src/grades/grades.controller';
import { GradesService } from '../../microservices/academics/src/grades/grades.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('academics gradebook reads (DynamoDB Local)', () => {
  const table = uniqueTableName('gradebook');
  const tenant = randomUUID();
  const raw = localDynamoDB();
  const doc = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const oldKey = process.env.CURSOR_KEY;
  const route = '/academics/grades/section/target';
  const filters = { schoolId: 'school', termId: 'term' };
  let app: INestApplication;

  const audit = { version: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01', createdBy: 'fixture', updatedBy: 'fixture' };
  const overviewSchool = 'overview-school';

  function grade(
    student: string, section: string, course: string, term = 'term',
    schoolId = 'school', year = 'year',
  ) {
    return createGradeEntity(tenant, randomUUID(), student, schoolId, course, term, year, {
      ...audit, sectionId: section, teacherId: 'teacher', isFinal: false,
    });
  }

  function overviewSection(sectionId: string, courseId: string, courseName: string, academicYearId: string, termId?: string) {
    return createSectionEntity(tenant, sectionId, overviewSchool, {
      ...audit, courseId, courseName, academicYearId, termId, sectionNumber: sectionId,
      primaryTeacherId: 'teacher', maxEnrollment: 30, currentEnrollment: 1, isActive: true,
    });
  }

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CURSOR_KEY = randomUUID();
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    const module = await Test.createTestingModule({
      controllers: [GradesController],
      providers: [
        GradesService,
        { provide: DynamoDBClientService, useValue: ddb },
        GradingPolicyService,
        AcademicAuditService,
        { provide: AcademicsEventsService, useValue: {
          publishGradeFinalized: async () => undefined, publishGradeBulkFinalized: async () => undefined,
        } },
        { provide: DataScopeService, useValue: {
          resolveScope: async () => ({ type: 'school' }), isSectionInScope: () => true, isStudentInScope: () => true,
          filterByStudentScope: (_scope, rows) => rows,
        } },
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    app.use((req, _res, next) => {
      req.user = { tenantId: tenant, userId: 'operator', globalRole: 'TenantAdmin' };
      next();
    });
    app.useGlobalInterceptors(new OpaqueCursorInterceptor());
    await app.init();

    // The index sorts by course and term. All first 500 evaluated rows belong to a different section.
    const policies = Array.from({ length: 501 }, (_, index) => createGradingPolicyEntity(tenant, `policy-${index}`, 'school', {
      policyName: index === 500 ? 'Z default' : `A policy ${index}`,
      isDefault: index === 500, minimumPassingGrade: 35, roundingRule: 'nearest', gpaScale: '4.0',
      categoryWeights: [], createdBy: 'fixture',
      letterGrades: [
        { letter: 'D+', minPercentage: 35, maxPercentage: 100, gpaPoints: 2, isPassing: true },
        { letter: 'E', minPercentage: 0, maxPercentage: 34.99, gpaPoints: 0, isPassing: false },
      ],
    }));
    const overviewPolicy = createGradingPolicyEntity(tenant, 'overview-policy', overviewSchool, {
      ...policies[500], policyName: 'Overview policy',
    });
    const rows = [
      ...policies,
      overviewPolicy,
      // These earlier grade pages are filtered out of both term and year summaries.
      ...Array.from({ length: 2001 }, (_, i) => ({
        ...grade('prior-grade-' + i, 'prior-section', 'a', 'term-one', overviewSchool, 'previous-year'),
        numericGrade: 100,
      })),
      { ...grade('term-one-student', 'one-section', 'b', 'term-one', overviewSchool), numericGrade: 40 },
      { ...grade('term-two-student', 'two-section', 'c', 'term-two', overviewSchool), numericGrade: 20 },
      ...Array.from({ length: 501 }, (_, i) =>
        overviewSection('prior-section-' + i, 'a', 'Previous year', 'previous-year', 'term-one')),
      overviewSection('one-section', 'b', 'Mathematics', 'year', 'term-one'),
      overviewSection('two-section', 'c', 'Science', 'year', 'term-two'),
      overviewSection('yearlong-section', 'd', 'Yearlong seminar', 'year'),
      ...Array.from({ length: 501 }, (_, i) => grade('other-' + i, 'other', 'a')),
      { ...grade('first', 'target', 'b'), numericGrade: 40 },
      { ...grade('second', 'target', 'c'), numericGrade: 0, assignments: [] },
      { ...grade('first', 'other', 'e'), numericGrade: 20 },
      grade('old', 'target', 'd', 'old-term'),
    ];
    for (let i = 0; i < rows.length; i += 25) {
      const requests = rows.slice(i, i + 25).map(Item => ({ PutRequest: { Item } }));
      const result = await doc.send(new BatchWriteCommand({ RequestItems: { [table]: requests } }));
      expect(result.UnprocessedItems?.[table] ?? []).toHaveLength(0);
    }
  }, 120000);

  afterAll(async () => {
    await app?.close();
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
    if (oldKey === undefined) delete process.env.CURSOR_KEY;
    else process.env.CURSOR_KEY = oldKey;
  });

  it('preserves the complete array and resumes opaque, filter-bound pages exactly once', async () => {
    const http = request(app.getHttpServer());
    const full = await http.get(route).query(filters).expect(200);
    expect(full.body.map(g => g.studentId)).toEqual(['first', 'second']);
    const allTerms = await http.get(route).query({ schoolId: 'school' }).expect(200);
    expect(allTerms.body.map(g => g.studentId)).toEqual(['first', 'second', 'old']);

    const first = await http.get(route).query({ ...filters, limit: 1 }).expect(200);
    expect(first.body.items.map(g => g.studentId)).toEqual(['first']);
    expect(first.body.hasMore).toBe(true);
    const cursor = first.body.lastEvaluatedKey;
    expect(cursor).toMatch(/^c1\./);
    const last = await http.get(route).query({ ...filters, cursor }).expect(200);
    expect(last.body.items.map(g => g.studentId)).toEqual(['second']);
    expect(last.body.hasMore).toBe(false);
    await http.get(route).query({ ...filters, termId: 'old-term', cursor }).expect(400);
    await http.get(route.replace('target', 'other')).query({ ...filters, cursor }).expect(400);
    await http.get(route).query({ ...filters, limit: -1 }).expect(400);
  });

  it('finalizes both later-page grades, preserves other terms and sections, and counts a retry', async () => {
    const http = request(app.getHttpServer());
    const finalize = () => http.post('/academics/grades/finalize/bulk').send({ ...filters, sectionId: 'target' });
    expect((await finalize().expect(201)).body).toEqual({ finalized: 2, alreadyFinalized: 0, errors: [] });
    expect((await finalize().expect(201)).body).toEqual({ finalized: 0, alreadyFinalized: 2, errors: [] });
    const allTerms = await http.get(route).query({ schoolId: 'school' }).expect(200);
    expect(allTerms.body.map(g => g.isFinal)).toEqual([true, true, false]);
    const other = await http.get(route.replace('target', 'other')).query(filters).expect(200);
    expect(other.body).toHaveLength(502);
    expect(other.body.every(g => !g.isFinal)).toBe(true);
  });
  it('uses the later-page default and sends one at-risk student with every scored course', async () => {
    const response = await request(app.getHttpServer()).get('/academics/grades/overview')
      .query({ schoolId: 'school', academicYearId: 'year' }).expect(200);
    expect(gradeOverviewResponseSchema.parse(response.body)).toMatchObject({
      totalStudentsGraded: 1,
      averageGrade: 30,
      atRiskCount: 1,
      gradeDistribution: [{ range: 'D+ (35-100)', count: 0 }, { range: 'E (0-34.99)', count: 1 }],
      atRiskStudents: [{
        studentId: 'first', courseId: 'e', courses: [
          { courseId: 'b', numericGrade: 40, isPassing: true },
          { courseId: 'e', numericGrade: 20, isPassing: false },
        ],
      }],
    });
  });

  it('reads beyond 2,000 filtered grade rows and 500 sections, with distinct summaries for each term and the year', async () => {
    const http = request(app.getHttpServer());
    const overview = '/academics/grades/overview';
    const query = { schoolId: overviewSchool, academicYearId: 'year' };
    const first = await http.get(overview).query({ ...query, termId: 'term-one' }).expect(200);
    expect(first.body).toMatchObject({
      totalStudentsGraded: 1, averageGrade: 40, passRate: 100, atRiskCount: 0, totalSections: 2, sectionsWithGrades: 1,
      coursePerformance: [{ courseId: 'b', courseName: 'Mathematics' }],
    });

    const second = await http.get(overview).query({ ...query, termId: 'term-two' }).expect(200);
    expect(second.body).toMatchObject({
      totalStudentsGraded: 1, averageGrade: 20, passRate: 0, atRiskCount: 1, totalSections: 2, sectionsWithGrades: 1,
      coursePerformance: [{ courseId: 'c', courseName: 'Science' }],
    });

    const year = await http.get(overview).query(query).expect(200);
    expect(year.body).toMatchObject({
      totalStudentsGraded: 2, averageGrade: 30, passRate: 50, atRiskCount: 1, totalSections: 3, sectionsWithGrades: 2,
    });
    const noMatches = await http.get(overview).query({ ...query, termId: 'another-term' }).expect(200);
    expect(noMatches.body).toMatchObject({ totalStudentsGraded: 0, totalSections: 1 });
    const repeated = await http.get(overview).query({ ...query, termId: 'term-one' }).expect(200);
    expect(repeated.body).toEqual(first.body);
    await http.get(overview).query({ ...query, termId: '' }).expect(400);
    await http.get(overview).query({ ...query, termId: ['term-one', 'term-two'] }).expect(400);
  });
});
