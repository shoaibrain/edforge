/**
 * CORE-13.B01 (DATA-05) against DynamoDB Local, with more than one page:
 * 600 non-role rows ahead of an expired role under the same `USER#` prefix
 * (Limit applies before the filter), and staff spread past the first page.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { RolesService } from '../../../microservices/identity/src/roles/roles.service';
import { queryEveryPage } from '../../../microservices/identity/src/common/services/query-pages';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000a7';
const SCHOOL = 'c0de0000-0000-4000-8000-0000000000b7';
const admin = { tenantId: T1, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: '' } as never;

describe('single-page reads paginate (CORE-13.B01, DynamoDB Local)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;

  async function putMany(items: Record<string, unknown>[]) {
    for (let i = 0; i < items.length; i += 25) {
      await doc.send(new BatchWriteCommand({ RequestItems: { [table]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item: { tenantId: T1, ...Item } } })) } }));
    }
  }

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    // Sorts before the role row: USER#a… < USER#zz…
    await putMany(Array.from({ length: 600 }, (_, i) => ({ entityKey: `USER#a${String(i).padStart(4, '0')}#PREFS`, entityType: 'USER_PREFS' })));
    await doc.send(new PutCommand({ TableName: table, Item: {
      tenantId: T1, entityKey: `USER#zz-late#ROLE#${SCHOOL}`, entityType: 'ROLE_ASSIGNMENT', userId: 'zz-late', schoolId: SCHOOL,
      role: 'Teacher', roles: ['Teacher'], isActive: true, expiresAt: '2020-01-01T00:00:00.000Z', version: 1,
    } }));
    await putMany(Array.from({ length: 700 }, (_, i) => ({ entityKey: `STAFF#s${String(i).padStart(4, '0')}`, entityType: 'STAFF', staffId: `s${i}` })));
  }, 120000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw?.destroy();
  });

  it('every staff row is read, across pages', async () => {
    const staff = await queryEveryPage(ddb, doc, T1, 'STAFF#', 'entityType = :e', { ':e': 'STAFF' });
    expect(staff).toHaveLength(700);
  });

  it('the cleanup reaches the expired role behind 600 other rows', async () => {
    const roles = new RolesService(ddb, { publish: jest.fn() } as never);
    const out = await roles.cleanupExpiredRoles(admin);
    expect(out).toEqual({ deactivatedCount: 1, scannedCount: 1 });
    const row = (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey: `USER#zz-late#ROLE#${SCHOOL}` } }))).Item;
    expect(row).toMatchObject({ isActive: false, deactivationReason: 'expired' });
  });
});
