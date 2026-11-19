import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import request = require('supertest');
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { OpaqueCursorInterceptor } from '@app/common-utils';
import { PermissionGuard } from '../../microservices/academics/src/common/guards/permission.guard';
import { createGradeEntity } from '../../microservices/academics/src/common/entities/grade.entity';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../../microservices/academics/src/common/services/academics-events.service';
import { DataScopeService } from '../../microservices/academics/src/common/services/data-scope.service';
import { GradingPolicyService } from '../../microservices/academics/src/grades/grading-policy.service';
import { GradesController } from '../../microservices/academics/src/grades/grades.controller';
import { GradesService } from '../../microservices/academics/src/grades/grades.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('complete section gradebook (DynamoDB Local)', () => {
  const table = uniqueTableName('gradebook');
  const tenant = randomUUID();
  const raw = localDynamoDB();
  const doc = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const oldKey = process.env.CURSOR_KEY;
  const route = '/academics/grades/section/target';
  const filters = { schoolId: 'school', termId: 'term' };
  let app: INestApplication;

  function grade(student: string, section: string, course: string, term = 'term') {
    return createGradeEntity(tenant, randomUUID(), student, 'school', course, term, 'year', {
      sectionId: section, teacherId: 'teacher', isFinal: false, version: 1,
      createdAt: '2026-01-01', updatedAt: '2026-01-01', createdBy: 'fixture', updatedBy: 'fixture',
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
        { provide: GradingPolicyService, useValue: {} },
        { provide: AcademicsEventsService, useValue: {
          publishGradeFinalized: async () => undefined, publishGradeBulkFinalized: async () => undefined,
        } },
        { provide: DataScopeService, useValue: {
          resolveScope: async () => ({ type: 'school' }), isSectionInScope: () => true, isStudentInScope: () => true,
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
    const rows = [
      ...Array.from({ length: 501 }, (_, i) => grade('other-' + i, 'other', 'a')),
      grade('first', 'target', 'b'), grade('second', 'target', 'c'), grade('old', 'target', 'd', 'old-term'),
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
    expect(other.body).toHaveLength(501);
    expect(other.body.every(g => !g.isFinal)).toBe(true);
  });
});
