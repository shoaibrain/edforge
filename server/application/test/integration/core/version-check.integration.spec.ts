/**
 * CORE-13.B02 (DATA-08) against DynamoDB Local: two edits of the same staff
 * row read the same version; with `versionCheck` on, the second write fails
 * with 409 instead of overwriting the first.
 */
import 'reflect-metadata';
import { ConflictException } from '@nestjs/common';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { StaffService } from '../../../microservices/identity/src/staff/staff.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000c8';
const ctx = { tenantId: T1, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: '' } as never;

describe('optimistic concurrency on staff (CORE-13.B02, DynamoDB Local)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  let svc: StaffService;
  const row = { tenantId: T1, entityKey: 'STAFF#s1', entityType: 'STAFF', staffId: 's1', firstName: 'A', lastSurname: 'B', primarySchoolId: 'school-1', role: 'teacher', version: 1 };

  beforeAll(async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { versionCheck: 'on' } });
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    svc = Object.create(StaffService.prototype) as StaffService;
    Object.assign(svc, { dynamoDBClient: ddb, analytics: { emitUserUpdated: jest.fn() }, logger: { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } });
    await doc.send(new PutCommand({ TableName: table, Item: row }));
  }, 60000);

  afterAll(async () => {
    delete process.env.CORE_FLAGS_JSON;
    await deleteCoreTable(raw, table);
    raw?.destroy();
  });

  it('the second of two edits from the same read is 409 and the first edit stands', async () => {
    await svc.updateStaff('s1', { lastSurname: 'First' } as never, ctx);
    jest.spyOn(ddb, 'getItem').mockResolvedValueOnce(row);
    await expect(svc.updateStaff('s1', { lastSurname: 'Second' } as never, ctx)).rejects.toBeInstanceOf(ConflictException);
    const stored = (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey: 'STAFF#s1' } }))).Item;
    expect(stored).toMatchObject({ lastSurname: 'First', version: 2 });
  });
});
