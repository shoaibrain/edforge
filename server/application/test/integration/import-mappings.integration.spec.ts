/**
 * ACAD-6.B08 (#1263.3): saved column mappings over DynamoDB Local. A mapping
 * is saved per school and source; saving the source again replaces it; the
 * list is the school's only.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { ImportMappingsService } from '../../microservices/academics/src/students/import-mappings';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('import mappings (DynamoDB Local, ACAD-6.B08)', () => {
  const table = uniqueTableName('import-mappings');
  const tenantId = randomUUID();
  const [schoolId, otherSchool] = [randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME };
  const ctx = (userId: string) => ({ tenantId, userId, jwtToken: 'jwt', role: 'User' }) as any;
  let svc: ImportMappingsService;

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    svc = new ImportMappingsService(ddb);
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

  it('saves per school and source, replaces on a second save, and lists the school\'s only', async () => {
    await svc.save(schoolId, 'old-sis', { label: 'Old SIS', columns: { fullName: 'Student Name', dateOfBirth: 'DOB' } }, ctx('office-1'));
    await svc.save(schoolId, 'template', { columns: { firstName: 'First name' } }, ctx('office-1'));
    await svc.save(otherSchool, 'old-sis', { columns: { fullName: 'Name' } }, ctx('office-9'));
    const again = await svc.save(schoolId, 'old-sis', { label: 'Old SIS', columns: { fullName: 'Pupil', gradeLevel: 'Class' } }, ctx('office-2'));
    expect(again).toMatchObject({ columns: { fullName: 'Pupil', gradeLevel: 'Class' }, updatedBy: 'office-2' });
    const list = await svc.list(schoolId, ctx('office-1'));
    expect(list.items.map((m) => [m.source, m.columns])).toEqual([
      ['old-sis', { fullName: 'Pupil', gradeLevel: 'Class' }],
      ['template', { firstName: 'First name' }],
    ]);
  });
});
