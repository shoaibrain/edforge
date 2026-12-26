import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createGradingPolicySchema, getArchetypeDefaults, updateGradingPolicySchema, gradingPolicyResponseSchema } from '@aibrains/shared-types';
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
  let ddb: DynamoDBClientService;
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
    ddb = new DynamoDBClientService();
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
    const resolver = module.get(GradingPolicyService) as unknown as {
      getTenantMetadataReader(): { getArchetype(): Promise<string> };
    };
    jest.spyOn(resolver, 'getTenantMetadataReader').mockReturnValue({ getArchetype: async () => 'PABSON' });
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

  it('saves the PABSON scale with NG first and persists its edited display name', async () => {
    const http = request(app.getHttpServer());
    const scale = getArchetypeDefaults('PABSON').letterGrades.map(({ minPct, maxPct, ...entry }) => ({
      ...entry, minPercentage: minPct, maxPercentage: maxPct,
    })).reverse();
    expect(scale[0]).toMatchObject({ letter: 'NG', minPercentage: 0, maxPercentage: 0, isTerminalFail: true });
    const created = await http.post(route).send({ ...policy, letterGrades: scale, minimumPassingGrade: 35 }).expect(201);
    expect(created.body.letterGrades).toEqual(scale);
    const policyRoute = route + '/' + created.body.policyId;
    const edited = scale.map(entry => entry.isTerminalFail ? { ...entry, displayName: 'Not graded yet' } : entry);
    const updated = await http.patch(policyRoute).query({ schoolId }).send({ letterGrades: edited }).expect(200);
    expect(updated.body.letterGrades).toEqual(edited);
    const fetched = await http.get(policyRoute).query({ schoolId }).expect(200);
    expect(fetched.body.letterGrades).toEqual(edited);
  });

  it('rejects a terminal-only scale, a numeric overlap, a numeric coverage gap, and a passing terminal marker', async () => {
    const http = request(app.getHttpServer());
    const created = await http.post(route).send(policy).expect(201);
    const policyRoute = route + '/' + created.body.policyId;
    const terminal = { letter: 'NG', minPercentage: 0, maxPercentage: 0, gpaPoints: 0, isPassing: false, isTerminalFail: true };
    const [high, low] = policy.letterGrades;
    const cases = [
      { bands: [terminal], field: 'letterGrades' },
      { bands: [terminal, { ...low, maxPercentage: 60 }, high], field: 'letterGrades.2.minPercentage' },
      { bands: [terminal, { ...low, maxPercentage: 50 }, high], field: 'letterGrades.2.minPercentage' },
      { bands: [{ ...terminal, isPassing: true }, low, high], field: 'letterGrades.0.isPassing' },
    ];
    for (const { bands, field } of cases) {
      const failed = await http.patch(policyRoute).query({ schoolId }).send({ letterGrades: bands }).expect(400);
      expect(failed.body).toMatchObject({
        code: 'INVALID_GRADING_POLICY_FIELDS',
        meta: { fields: [{ field }] },
      });
    }
    const fetched = await http.get(policyRoute).query({ schoolId }).expect(200);
    expect(fetched.body.letterGrades).toEqual(policy.letterGrades);
  });

  it('keeps a default on invalid demotion and switches it atomically between saved policies', async () => {
    const http = request(app.getHttpServer());
    const school = 'switch-school';
    const active = await http.post(route).send({ ...policy, schoolId: school, isDefault: true }).expect(201);
    const alternative = await http.post(route).send({ ...policy, schoolId: school, policyName: 'Alternative' }).expect(201);
    const activePath = route + '/' + active.body.policyId;
    const alternativePath = route + '/' + alternative.body.policyId;
    for (const [patch, field] of [[{ isDefault: false }, 'isDefault'], [{ isActive: false }, 'isActive']] as const) {
      const rejected = await http.patch(activePath).query({ schoolId: school }).send(patch).expect(400);
      expect(rejected.body).toMatchObject({ code: 'POLICY_DEFAULT_REQUIRED', meta: { fields: [{ field }] } });
    }
    const inactive = await http.patch(alternativePath).query({ schoolId: school }).send({ isDefault: true, isActive: false }).expect(400);
    expect(inactive.body).toMatchObject({ code: 'POLICY_DEFAULT_INACTIVE', meta: { fields: [{ field: 'isActive' }] } });

    const write = ddb.transactWrite.bind(ddb);
    const simulateStaleEdit = jest.spyOn(ddb, 'transactWrite').mockImplementationOnce(async (client, actions) => {
      actions[1].Update.ExpressionAttributeValues[':currentVersion'] = -1;
      await write(client, actions);
    });
    try {
      const rejected = await http.patch(alternativePath).query({ schoolId: school }).send({
        isDefault: true, policyName: 'Stale edit',
      }).expect(409);
      expect(rejected.body.code).toBe('POLICY_DEFAULT_CONFLICT');
    } finally {
      simulateStaleEdit.mockRestore();
    }

    const before = await http.get(route).query({ schoolId: school }).expect(200);
    expect(before.body.filter(row => row.isDefault).map(row => row.policyId)).toEqual([active.body.policyId]);
    expect(before.body.find(row => row.policyId === alternative.body.policyId).policyName).toBe('Alternative');

    const replacement = await http.patch(alternativePath).query({ schoolId: school }).send({ isDefault: true }).expect(200);
    expect(replacement.body.isDefault).toBe(true);
    const after = await http.get(route).query({ schoolId: school }).expect(200);
    expect(after.body.filter(row => row.isDefault).map(row => row.policyId)).toEqual([alternative.body.policyId]);
    await http.patch(activePath).query({ schoolId: school }).send({ isActive: false }).expect(200);
  });

  it('saves one neutrally named archetype default on competing first reads', async () => {
    const http = request(app.getHttpServer());
    const school = 'seed-school';
    const lists = await Promise.all([
      http.get(route).query({ schoolId: school }).expect(200),
      http.get(route).query({ schoolId: school }).expect(200),
    ]);
    const [first, second] = lists.map(response => response.body);
    expect(first).toEqual(second);
    expect(first).toMatchObject([{ policyName: 'Standard grading policy', isDefault: true, minimumPassingGrade: 35 }]);
    const saved = await http.get(route + '/' + first[0].policyId).query({ schoolId: school }).expect(200);
    expect(saved.body).toMatchObject({ policyName: 'Standard grading policy', isDefault: true });
  });

  it('keeps exactly one default when competing requests try to set the first one', async () => {
    const http = request(app.getHttpServer());
    const school = 'competing-school';
    const requests = Array.from({ length: 4 }, (_, index) => http.post(route).send({
      ...policy, schoolId: school, policyName: 'Candidate ' + index, isDefault: true,
    }));
    const responses = await Promise.all(requests);
    expect(responses.some(response => response.status === 201)).toBe(true);
    for (const response of responses) {
      expect([201, 409]).toContain(response.status);
    }

    const policies = await http.get(route).query({ schoolId: school }).expect(200);
    expect(policies.body.filter(row => row.isDefault)).toHaveLength(1);
    const saved = await ddb.query(
      await ddb.getClient(tenantId, ''), tenantId, `GRADEPOLICY#${school}#`,
      'isDefault = :yes AND isActive = :yes', { ':yes': true }, undefined, undefined, undefined, true,
    );
    expect(saved.items).toHaveLength(1);
  });
});
