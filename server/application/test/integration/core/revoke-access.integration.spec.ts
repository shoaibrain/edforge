/**
 * CORE-9.B01 (SEC-10): suspending a user with `sessionRevoke` on, against
 * DynamoDB Local and the fake Cognito, through the real users and auth
 * services: the Cognito user is disabled and signed out everywhere, every
 * active session row is revoked, and an ACCESS_REVOKED audit row is written.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { RoleSyncService } from '../../../microservices/identity/src/roles/role-sync.service';
import { UsersService } from '../../../microservices/identity/src/users/users.service';
import { AuthService } from '../../../microservices/identity/src/auth/auth.service';
import { FakeCognito } from './fake-cognito';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000fc';
const ctx = { tenantId: T1, userId: 'admin-operator', email: '', globalRole: 'TenantAdmin', jwtToken: 'jwt' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

describe('revokeAccess (CORE-9.B01, DynamoDB Local + fake Cognito)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let cognito: FakeCognito;
  let users: UsersService;

  beforeAll(async () => {
    process.env.COGNITO_USER_POOL_ID = 'pool-test';
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { sessionRevoke: 'on' } });
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);
    cognito = new FakeCognito().install();
    const auth = new AuthService(ddb, noop as never, noop as never);
    users = new UsersService(ddb, noop as never, auth, noop as never, new RoleSyncService(ddb), noop as never, noop as never);
  }, 60000);

  afterAll(async () => {
    delete process.env.CORE_FLAGS_JSON;
    cognito.restore();
    await deleteCoreTable(raw, table);
  });

  it('suspending ends every session and signs the user out of Cognito', async () => {
    const u = cognito.addUser('suspend@example.test', { 'custom:tenantId': T1 });
    const put = (Item: Record<string, unknown>) => doc.send(new PutCommand({ TableName: table, Item: { tenantId: T1, ...Item } }));
    await put({ entityKey: `USER#${u.sub}`, entityType: 'USER', userId: u.sub, cognitoUsername: 'suspend@example.test', email: 'suspend@example.test', globalRole: 'TenantUser', status: 'active', version: 1 });
    for (const id of ['s1', 's2']) await put({ entityKey: `SESSION#${id}`, entityType: 'SESSION', sessionId: id, userId: u.sub, status: 'active' });

    await users.updateUser(u.sub, { status: 'suspended' } as never, ctx);

    expect(cognito.users.get('suspend@example.test')).toMatchObject({ enabled: false, globalSignOuts: 1 });
    const sessions = await doc.send(new QueryCommand({
      TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': T1, ':p': 'SESSION#' },
    }));
    expect(sessions.Items?.map((s) => s.status)).toEqual(['revoked', 'revoked']);
    const audit = await doc.send(new QueryCommand({
      TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': T1, ':p': 'AUDIT#PEOPLE#' },
    }));
    expect(audit.Items?.map((a) => a.action)).toContain('ACCESS_REVOKED');
  });
});
