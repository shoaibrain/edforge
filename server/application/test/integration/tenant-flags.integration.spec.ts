/**
 * The per-tenant override of the acad* flags over DynamoDB Local, through the
 * real classroom roll-numbers route (PUT /academics/sections/:id/roll-numbers),
 * which carries one refusal flag (acadStrictDtos, the strict-body interceptor)
 * and one feature flag (acadRollNumbers). Each flag is on for tenant A by its
 * `<flag>@tenant:<id>` key and off for tenant B. The tenant comes from the
 * verified token user; the x-tenant-id header, which the correlation
 * middleware copies to req.tenantId, never selects an override.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BatchWriteCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { GlobalExceptionFilter } from '@app/exceptions';
import { correlationMiddleware } from '@app/logger';
import { tenantFlagKey } from '@app/common-utils';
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
import { createSectionEnrollmentEntity, sectionEnrollmentKey } from '../../microservices/academics/src/common/entities/section-enrollment.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('per-tenant acad flag override (DynamoDB Local, real HTTP route)', () => {
  const table = uniqueTableName('tenant-flags');
  const [tenantA, tenantB] = [randomUUID(), randomUUID()];
  const schoolId = randomUUID();
  const sectionId = randomUUID();
  const studentId = randomUUID();
  const year = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  let app: INestApplication;

  const flags = (academics: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics }); };
  const tenantOn = (global: Record<string, string> = {}) => flags({
    acadStrictDtos: 'off', acadRollNumbers: 'off', ...global,
    [tenantFlagKey('acadStrictDtos', tenantA)]: 'on', [tenantFlagKey('acadRollNumbers', tenantA)]: 'on',
  });
  const roll = async (tenantId: string) => (await client.send(new GetCommand({
    TableName: table, Key: { tenantId, entityKey: sectionEnrollmentKey(schoolId, sectionId, studentId) },
  }))).Item?.rollNumber;
  const put = (token: string, body: object, header?: string) => {
    const req = request(app.getHttpServer()).put(`/academics/sections/${sectionId}/roll-numbers`).query({ schoolId }).set('x-test-token-tenant', token);
    return (header ? req.set('x-tenant-id', header) : req).send(body);
  };
  const items = (rollNumber: string, extra: object = {}) => ({ items: [{ studentId, rollNumber }], ...extra });

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const rows = [tenantA, tenantB].flatMap((tenantId) => [
      { tenantId, entityKey: EntityKeyBuilder.section(schoolId, sectionId), entityType: 'SECTION', sectionId, schoolId, isActive: true, status: 'active', currentEnrollment: 1, maxEnrollment: 40 },
      createSectionEnrollmentEntity(tenantId, schoolId, sectionId, studentId, { courseId: 'c', academicYearId: year, studentName: 'Asha Rai', enrolledBy: 's' }),
    ]);
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const module = await Test.createTestingModule({
      controllers: [SectionsController],
      providers: [
        SectionsService, SectionRulesService, SectionEnrollmentService, SectionLifecycleService, SectionRosterPdfService, AcademicAuditService,
        { provide: SectionsSummaryService, useValue: {} },
        { provide: SectionTimetableService, useValue: {} },
        { provide: SectionAttentionService, useValue: {} },
        { provide: SectionCopyYearService, useValue: {} },
        { provide: DynamoDBClientService, useValue: ddb },
        { provide: AcademicsEventsService, useValue: {} },
        { provide: IdentityClientService, useValue: {} },
        { provide: DataScopeService, useValue: { resolveScope: async () => ({ type: 'school', schoolId }), isSectionInScope: () => true, checkSectionWrite: async () => undefined } },
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionGuard).useValue({ canActivate: () => true })
      .overrideGuard(AcademicAggregatesStaffOnlyGuard).useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.use(correlationMiddleware);
    // Stands in for the JWT guard: the verified token's tenant.
    app.use((req, _res, next) => {
      req.user = { tenantId: req.headers['x-test-token-tenant'], userId: 'fixture-principal', email: 'principal@school.test', globalRole: 'TenantAdmin' };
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
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.restoreAllMocks();
  });

  it('no tenant keys: both tenants read the global value, as before', async () => {
    flags({ acadRollNumbers: 'off' });
    for (const tenantId of [tenantA, tenantB]) {
      const res = await put(tenantId, items('1')).expect(409);
      expect(res.body).toMatchObject({ code: 'ROLL_NUMBERS_DISABLED' });
    }
    flags({ acadRollNumbers: 'on' });
    for (const tenantId of [tenantA, tenantB]) await put(tenantId, items('1')).expect(200);
    expect([await roll(tenantA), await roll(tenantB)]).toEqual(['1', '1']);
  });

  it('acadRollNumbers: tenant A\'s key turns the route on for A only', async () => {
    tenantOn();
    await put(tenantA, items('2')).expect(200);
    const refused = await put(tenantB, items('2')).expect(409);
    expect(refused.body).toMatchObject({ code: 'ROLL_NUMBERS_DISABLED' });
    expect([await roll(tenantA), await roll(tenantB)]).toEqual(['2', '1']);
  });

  it('acadStrictDtos: tenant A\'s key refuses an unknown field for A; B\'s is dropped as today', async () => {
    tenantOn({ acadRollNumbers: 'on' });
    const refused = await put(tenantA, items('3', { archived: true })).expect(400);
    expect(refused.body).toMatchObject({ code: 'UNKNOWN_FIELDS', meta: { fields: [{ field: 'archived' }] } });
    expect(await roll(tenantA)).toBe('2');
    await put(tenantB, items('3', { archived: true })).expect(200);
    expect(await roll(tenantB)).toBe('3');
  });

  it('a token for tenant B with the x-tenant-id header set to tenant A does not get A\'s override', async () => {
    tenantOn();
    const refused = await put(tenantB, items('4'), tenantA).expect(409);
    expect(refused.body).toMatchObject({ code: 'ROLL_NUMBERS_DISABLED' });
    tenantOn({ acadRollNumbers: 'on' });
    await put(tenantB, items('4', { archived: true }), tenantA).expect(200);
    expect([await roll(tenantA), await roll(tenantB)]).toEqual(['2', '4']);
  });

  it('a token for tenant A keeps A\'s override whatever the header says', async () => {
    tenantOn();
    await put(tenantA, items('5', { archived: true }), tenantB).expect(400);
    await put(tenantA, items('5'), tenantB).expect(200);
    expect([await roll(tenantA), await roll(tenantB)]).toEqual(['5', '4']);
  });
});
