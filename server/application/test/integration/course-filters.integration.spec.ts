/**
 * ACAD-1.B08 (#1253.1): GET /academics/courses honours gradeLevel,
 * academicSubject and curriculumRef, fills every filtered page, and returns
 * the exact total. Real controller and service over DynamoDB Local.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { GlobalExceptionFilter } from '@app/exceptions';
import request = require('supertest');
import { PermissionGuard } from '../../microservices/academics/src/common/guards/permission.guard';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../../microservices/academics/src/common/services/academics-events.service';
import { IdentityClientService } from '../../microservices/academics/src/common/services/identity-client.service';
import { CoursesController } from '../../microservices/academics/src/courses/courses.controller';
import { CoursesService } from '../../microservices/academics/src/courses/courses.service';
import { StandardAlignmentService } from '../../microservices/academics/src/standards/standard-alignment.service';
import { CourseRulesService } from '../../microservices/academics/src/courses/course-rules.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { createCourseEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('course list filters (DynamoDB Local, ACAD-1.B08)', () => {
  const table = uniqueTableName('course-filters');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  let app: INestApplication;

  // 60 courses in index order; the filtered matches sit at the end of the index.
  const courses = Array.from({ length: 60 }, (_, i) => {
    const n = String(i).padStart(2, '0');
    const late = i >= 55;
    return createCourseEntity(tenantId, randomUUID(), schoolId, {
      courseCode: `C${n}`,
      courseName: `Course ${n}`,
      gradeLevels: late ? ['9', '10'] : i % 2 ? ['1', '2'] : ['PG', 'NUR'],
      credits: 1,
      creditType: 'carnegie_unit',
      subjectArea: 'mathematics',
      courseType: 'core',
      academicSubject: late ? 'optional_mathematics' : 'mathematics',
      curriculumRef: late ? 'cdc-secondary' : 'cdc-basic',
      typicalDuration: 'year',
      isActive: true,
      createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1,
    } as never);
  });

  async function every(query: Record<string, string | number>) {
    const http = request(app.getHttpServer());
    const pages: { items: { courseCode: string }[]; hasMore: boolean; total?: number }[] = [];
    let cursor: string | undefined;
    do {
      const res = await http.get('/academics/courses').query({ schoolId, ...query, ...(cursor && { cursor }) }).expect(200);
      pages.push(res.body);
      cursor = res.body.hasMore ? res.body.lastEvaluatedKey : undefined;
    } while (cursor);
    return { pages, codes: pages.flatMap(p => p.items.map(c => c.courseCode)) };
  }

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    // An offering row shares the course index prefix and must never be listed.
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: [{ PutRequest: { Item: {
      tenantId, entityKey: `COURSE_OFFERING#${schoolId}#offering-1`, entityType: 'COURSE_OFFERING', courseId: courses[0].courseId,
      gradeLevels: ['10'], gsi1pk: courses[0].gsi1pk, gsi1sk: `COURSE#${courses[0].courseId}#ACADSESSION#session-1`,
    } } }] } }));
    for (let i = 0; i < courses.length; i += 25) {
      await client.send(new BatchWriteCommand({
        RequestItems: { [table]: courses.slice(i, i + 25).map(Item => ({ PutRequest: { Item } })) },
      }));
    }
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const module = await Test.createTestingModule({
      controllers: [CoursesController],
      providers: [
        CoursesService,
        StandardAlignmentService,
        CourseRulesService,
        { provide: DynamoDBClientService, useValue: ddb },
        { provide: AcademicsEventsService, useValue: {} },
        { provide: IdentityClientService, useValue: {} },
        { provide: AcademicAuditService, useValue: {} },
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    app.use((req, _res, next) => {
      req.user = { tenantId, userId: 'fixture-operator', globalRole: 'TenantAdmin' };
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
  });

  it.each([
    ['gradeLevel', { gradeLevel: '10' }, 5],
    ['gradeLevel (pre-primary label)', { gradeLevel: 'NUR' }, 28],
    ['academicSubject', { academicSubject: 'optional_mathematics' }, 5],
    ['curriculumRef', { curriculumRef: 'cdc-secondary' }, 5],
    ['combined', { gradeLevel: '1', curriculumRef: 'cdc-basic' }, 27],
  ])('%s: every match across pages, once, with the exact total', async (_name, filter, expected) => {
    const { pages, codes } = await every({ ...filter, limit: 4 });
    expect(codes).toHaveLength(expected);
    expect(new Set(codes).size).toBe(expected);
    expect(pages[0].total).toBe(expected);
    expect(pages.slice(1).every(p => p.total === undefined)).toBe(true);
  });

  it('a selective filter fills its first page instead of returning it empty', async () => {
    const res = await request(app.getHttpServer()).get('/academics/courses')
      .query({ schoolId, curriculumRef: 'cdc-secondary', limit: 2 }).expect(200);
    expect(res.body.items.map((c: { courseCode: string }) => c.courseCode)).toEqual(['C55', 'C56']);
    expect(res.body).toMatchObject({ hasMore: true, total: 5 });
  });

  it('a filter with no match ends on one empty page with total 0', async () => {
    const { pages } = await every({ gradeLevel: '12', limit: 10 });
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({ items: [], hasMore: false, total: 0 });
  });

  it('an unfiltered list returns every course and the school total', async () => {
    const { pages, codes } = await every({ limit: 25 });
    expect(codes).toHaveLength(60);
    expect(pages[0].total).toBe(60);
  });

  it('refuses a cursor from another school', async () => {
    const http = request(app.getHttpServer());
    const first = await http.get('/academics/courses').query({ schoolId, limit: 2 }).expect(200);
    const res = await http.get('/academics/courses').query({ schoolId: randomUUID(), cursor: first.body.lastEvaluatedKey }).expect(400);
    expect(res.body.message).toBe('Invalid cursor');
  });
});
