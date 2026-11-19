import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createGradingPolicySchema, updateGradingPolicySchema, gradingPolicyResponseSchema } from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { GlobalExceptionFilter } from '@app/exceptions';
import request = require('supertest');
import { PermissionGuard } from '../../microservices/academics/src/common/guards/permission.guard';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../../microservices/academics/src/common/services/academics-events.service';
import { GradingPolicyController } from '../../microservices/academics/src/grades/grading-policy.controller';
import { GradingPolicyService } from '../../microservices/academics/src/grades/grading-policy.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('grading policy scheme fields (DynamoDB Local)', () => {
  const table = uniqueTableName('grading-policy');
  const tenantId = randomUUID();
  const raw = localDynamoDB();
  const oldTable = process.env.TABLE_NAME;
  const route = '/academics/grading-policies';
  const schoolId = 'fixture-school';
  let app: INestApplication;
  const initialScheme = {
    gpaScale: '5.0',
    schemeType: 'division',
    divisions: [{ label: 'Distinction', minPercentage: 80 }, { label: 'First', minPercentage: 65 }],
  };
  const policy = {
    schoolId,
    policyName: 'Test Grading Policy',
    ...initialScheme,
    letterGrades: [
      { letter: 'P', minPercentage: 60, maxPercentage: 100, gpaPoints: 4, isPassing: true },
      { letter: 'F', minPercentage: 0, maxPercentage: 59.99, gpaPoints: 0, isPassing: false },
    ],
    categoryWeights: [{ categoryId: 'test', categoryName: 'Test', weight: 100 }],
    roundingRule: 'nearest',
    minimumPassingGrade: 60,
  };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(documentClient(raw));
    const module = await Test.createTestingModule({
      controllers: [GradingPolicyController],
      providers: [
        GradingPolicyService,
        { provide: DynamoDBClientService, useValue: ddb },
        { provide: AcademicsEventsService, useValue: {
          publishGradingPolicyCreated: async () => undefined,
          publishGradingPolicyUpdated: async () => undefined,
        } },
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

  it('round-trips the configured scale and scheme on create, patch and read', async () => {
    const http = request(app.getHttpServer());
    const created = await http.post(route).send(createGradingPolicySchema.parse(policy)).expect(201);
    expect(gradingPolicyResponseSchema.parse(created.body)).toMatchObject(initialScheme);
    const policyRoute = route + '/' + created.body.policyId;
    const patch = updateGradingPolicySchema.parse({
      gpaScale: '4.0',
      schemeType: 'letter_gpa',
      divisions: [{ label: 'Distinction', minPercentage: 85 }],
    });

    const updated = await http.patch(policyRoute).query({ schoolId }).send(patch).expect(200);
    expect(gradingPolicyResponseSchema.parse(updated.body)).toMatchObject(patch);
    const fetched = await http.get(policyRoute).query({ schoolId }).expect(200);
    expect(gradingPolicyResponseSchema.parse(fetched.body)).toMatchObject(patch);

    const cleared = await http.patch(policyRoute).query({ schoolId }).send({ divisions: [] }).expect(200);
    expect(cleared.body).toMatchObject({ gpaScale: '4.0', schemeType: 'letter_gpa', divisions: [] });
    const renamed = await http.patch(policyRoute).query({ schoolId }).send({ policyName: 'Renamed' }).expect(200);
    expect(renamed.body).toMatchObject({ policyName: 'Renamed', gpaScale: '4.0', schemeType: 'letter_gpa', divisions: [] });
  });

  it('returns field errors for invalid schemes before applying any part of a PATCH', async () => {
    const http = request(app.getHttpServer());
    const invalidCreate = await http.post(route).send({ ...policy, gpaScale: 5 }).expect(400);
    expect(invalidCreate.body).toMatchObject({
      code: 'INVALID_GRADING_POLICY_FIELDS',
      meta: { fields: [{ field: 'gpaScale' }] },
    });

    const created = await http.post(route).send(policy).expect(201);
    const policyRoute = route + '/' + created.body.policyId;
    const failed = await http.patch(policyRoute).query({ schoolId }).send({
      policyName: 'Invalid edit',
      gpaScale: '6.0',
      schemeType: 'unknown',
      divisions: [{ label: 'Invalid', minPercentage: 101 }],
    }).expect(400);
    expect(failed.body).toMatchObject({
      code: 'INVALID_GRADING_POLICY_FIELDS',
      message: 'Check the grading policy fields',
      errors: [{ path: ['gpaScale'] }, { path: ['schemeType'] }, { path: ['divisions', 0, 'minPercentage'] }],
      meta: { fields: [
        { field: 'gpaScale' }, { field: 'schemeType' }, { field: 'divisions.0.minPercentage' },
      ] },
    });
    const fetched = await http.get(policyRoute).query({ schoolId }).expect(200);
    expect(fetched.body).toMatchObject({ policyName: policy.policyName, ...initialScheme });
  });
});
