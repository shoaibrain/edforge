/**
 * W1C-1.4 (#1540): updates that touch a DynamoDB reserved word (`name`,
 * `capacity`, `language`) alias it. DynamoDB Local enforces the reserved-word
 * list, so each case fails with a ValidationException without the alias.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { DynamoDBClientService } from '../../microservices/identity/src/common/services/dynamodb-client.service';
import { AuditedWriteService } from '../../microservices/identity/src/common/services/audited-write.service';
import { AcademicYearsService } from '../../microservices/identity/src/academic-years/academic-years.service';
import { SchoolsService } from '../../microservices/identity/src/schools/schools.service';
import { LocationService } from '../../microservices/identity/src/schools/location.service';
import { UsersService } from '../../microservices/identity/src/users/users.service';
import { EntityKeyBuilder } from '../../microservices/identity/src/common/entities/base.entity';
import { LocationKeyBuilder } from '../../microservices/identity/src/common/entities/location.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('identity updates alias reserved words (DynamoDB Local, #1540)', () => {
  const table = uniqueTableName('identity-reserved');
  const tenantId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME };
  const ctx = { tenantId, userId: 'op', jwtToken: 'jwt' } as any;
  let ddb: DynamoDBClientService;

  const put = (Item: Record<string, unknown>) => client.send(new PutCommand({ TableName: table, Item: { tenantId, ...Item } }));
  const row = async (entityKey: string) =>
    (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } }))).Item as Record<string, any>;

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.restoreAllMocks();
  });

  it('renames an academic year', async () => {
    const schoolId = randomUUID();
    const yearId = randomUUID();
    const key = EntityKeyBuilder.academicYear(schoolId, yearId);
    await put({ entityKey: key, entityType: 'ACADEMIC_YEAR', schoolId, yearId, name: '2082', startDate: '2025-04-14',
      endDate: '2026-04-13', status: 'active', isCurrent: true, version: 1 });
    const years = new AcademicYearsService(ddb, new AuditedWriteService(ddb), undefined as never);

    const out = await years.updateAcademicYear(schoolId, yearId, { name: '2082/83' } as any, ctx);

    expect(out.name).toBe('2082/83');
    expect(await row(key)).toMatchObject({ name: '2082/83', version: 2 });
  });

  it('renames a term', async () => {
    const schoolId = randomUUID();
    const yearId = randomUUID();
    const termId = randomUUID();
    const key = EntityKeyBuilder.term(schoolId, yearId, termId);
    await put({ entityKey: key, entityType: 'TERM', schoolId, yearId, termId, name: 'First', sequence: 1,
      startDate: '2025-04-14', endDate: '2025-07-15', isActive: true });
    const years = new AcademicYearsService(ddb, new AuditedWriteService(ddb), undefined as never);

    await years.updateGradingPeriod(schoolId, yearId, termId, { name: 'First Terminal' } as any, ctx);

    expect((await row(key)).name).toBe('First Terminal');
  });

  it('renames a department', async () => {
    const schoolId = randomUUID();
    const departmentId = randomUUID();
    const key = `SCHOOL#${schoolId}#DEPT#${departmentId}`;
    await put({ entityKey: key, entityType: 'DEPARTMENT', schoolId, departmentId, code: 'SCI', name: 'Science', isActive: true });
    const schools = new SchoolsService(ddb, {} as never, new AuditedWriteService(ddb), {} as never, {} as never);

    const out = await schools.updateDepartment(schoolId, departmentId, { name: 'Science and Technology' } as any, ctx);

    expect(out.name).toBe('Science and Technology');
    expect((await row(key)).name).toBe('Science and Technology');
  });

  it("edits a room's capacity alongside its description", async () => {
    const schoolId = randomUUID();
    const locationId = randomUUID();
    const key = LocationKeyBuilder.location(schoolId, locationId);
    await put({ entityKey: key, entityType: 'LOCATION', schoolId, locationId, roomNumber: '101', capacity: 30, isActive: true });
    const locations = new LocationService(ddb);

    await locations.updateLocation(schoolId, locationId, { capacity: 42, description: 'Lab' } as any, ctx);

    expect(await row(key)).toMatchObject({ capacity: 42, description: 'Lab' });
  });

  it("saves a user's language preference", async () => {
    const userId = randomUUID();
    const key = EntityKeyBuilder.userPreferences(userId);
    const users = new UsersService(ddb, {} as never, {} as never, {} as never, {} as never, {} as never, { emit: jest.fn() } as never);

    await users.updatePreferences(userId, { language: 'ne-NP', timezone: 'Asia/Kathmandu' } as any, ctx);

    expect(await row(key)).toMatchObject({ language: 'ne-NP', timezone: 'Asia/Kathmandu' });
  });
});
