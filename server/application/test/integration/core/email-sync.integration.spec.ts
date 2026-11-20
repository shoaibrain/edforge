/**
 * CORE-13.B08 (DATA-13) against DynamoDB Local: a verified Cognito email
 * change writes the new email to USER and the linked STAFF row and queues
 * the event, in one transaction; a second sync from the stale read writes
 * nothing more.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { syncAccountEmail, USER_EMAIL_CHANGED } from '../../../microservices/identity/src/users/email-change';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000e8';
const ctx = { tenantId: T1, userId: 'u1', email: '', globalRole: 'TenantUser', jwtToken: '' } as never;

describe('account email sync (CORE-13.B08, DynamoDB Local)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  const user = { tenantId: T1, entityKey: 'USER#u1', entityType: 'USER', userId: 'u1', email: 'old@example.test', staffId: 's1', globalRole: 'TenantUser', status: 'active', firstName: 'A', lastName: 'B' };
  const get = async (entityKey: string) => (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey } }))).Item;

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    // transactWrite builds its own task-role client; route it to DynamoDB Local too.
    jest.spyOn(ddb, 'transactWrite').mockImplementation(async (_client, items) => {
      await doc.send(new TransactWriteCommand({ TransactItems: items }));
    });
    await doc.send(new PutCommand({ TableName: table, Item: user }));
    await doc.send(new PutCommand({ TableName: table, Item: { tenantId: T1, entityKey: 'STAFF#s1', entityType: 'STAFF', staffId: 's1', userId: 'u1', email: 'old@example.test' } }));
  }, 60000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw?.destroy();
  });

  it('USER, STAFF and the outbox item change together; a stale second sync is refused by the condition', async () => {
    await expect(syncAccountEmail(ddb, doc, ctx, user as never, 'New@Example.test')).resolves.toBe('synced');
    expect(await get('USER#u1')).toMatchObject({ email: 'new@example.test' });
    expect(await get('STAFF#s1')).toMatchObject({ email: 'new@example.test', gsi2pk: 'EMAIL#new@example.test' });
    const outbox = (await doc.send(new QueryCommand({ TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': T1, ':p': 'OUTBOX#' } }))).Items ?? [];
    expect(outbox.filter((i) => i.kind === USER_EMAIL_CHANGED)).toHaveLength(1);
    await expect(syncAccountEmail(ddb, doc, ctx, user as never, 'other@example.test')).rejects.toBeDefined();
  });
});
