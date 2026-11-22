/**
 * ACAD-6.B09 (#1263.4): the school's generic import jobs over DynamoDB Local.
 * Generic jobs carrying 1,000 row outcomes each fill several 1 MB pages; the
 * list reads them all, newest first, leaves the row outcomes to the job read,
 * keeps register jobs and other schools out, and pages by cursor.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { IemisImportJobsService } from '../../microservices/academics/src/students/iemis-import-jobs.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createIemisImportJobEntity } from '../../microservices/academics/src/common/entities/iemis-import-job.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('generic import job list (DynamoDB Local, ACAD-6.B09)', () => {
  const table = uniqueTableName('import-jobs-list');
  const tenantId = randomUUID();
  const [schoolId, otherSchool] = [randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME };
  const ctx = { tenantId, jwtToken: 'jwt' };
  let jobs: IemisImportJobsService;
  const outcomes = Array.from({ length: 1000 }, (_, i) => ({ row: i + 1, outcome: 'new', reasons: [{ code: 'possible_duplicate', message: 'Similar name with the same date of birth', studentIds: [randomUUID()] }] }));

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const put = (school: string, i: number, generic: boolean) => {
      const job = createIemisImportJobEntity(tenantId, randomUUID(), school, 1000, { userId: 'u' }, undefined, generic ? 'generic' : undefined);
      return client.send(new PutCommand({ TableName: table, Item: { ...job, createdAt: `2026-11-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`, ...(generic && { rowOutcomes: outcomes }) } }));
    };
    for (let i = 0; i < 12; i++) await put(schoolId, i, true);
    await put(schoolId, 20, false);
    await put(otherSchool, 21, true);
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    jobs = new IemisImportJobsService(ddb);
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

  it('reads every page: 12 generic jobs of this school, newest first, without row outcomes, paged by cursor', async () => {
    const first = await jobs.list(schoolId, { limit: 10 }, ctx, 'generic');
    expect(first.items).toHaveLength(10);
    expect(first.items[0].createdAt.startsWith('2026-11-12')).toBe(true);
    expect(first.items.every((j) => j.importSource === 'generic' && j.schoolId === schoolId && j.rowOutcomes === undefined)).toBe(true);
    const second = await jobs.list(schoolId, { limit: 10, cursor: first.nextCursor }, ctx, 'generic');
    expect(second.items).toHaveLength(2);
    expect(second.nextCursor).toBeUndefined();
    expect((await jobs.list(schoolId, {}, ctx)).items.map((j) => j.importSource)).toEqual([undefined]);
  });
});
