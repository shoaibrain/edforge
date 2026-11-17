/**
 * CORE-8.B01 (LC-10): the first sign-in against DynamoDB Local, through the
 * real security service. Registering the session of a pending user moves
 * the USER row to active (with activatedAt) and records the last-active
 * fields; a second registration leaves activatedAt alone.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { SecurityService } from '../../../microservices/identity/src/security/security.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000f9';
const USER = 'c0de0000-0000-4000-8000-0000000000c1';
const token = (originJti: string) => {
  const body = Buffer.from(JSON.stringify({ sub: USER, origin_jti: originJti, auth_time: 1794900000, exp: 1894900000 })).toString('base64url');
  return `h.${body}.s`;
};
const ctx = (jwtToken: string) => ({ tenantId: T1, userId: USER, email: '', globalRole: 'TenantUser', jwtToken }) as never;

describe('first sign-in activates the account (CORE-8.B01, DynamoDB Local)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let security: SecurityService;
  const read = async () => (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey: `USER#${USER}` } }))).Item;

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);
    security = new SecurityService(ddb);
    await doc.send(new PutCommand({ TableName: table, Item: {
      tenantId: T1, entityKey: `USER#${USER}`, entityType: 'USER', userId: USER, email: 'new@example.test', cognitoUsername: 'new@example.test',
      globalRole: 'TenantUser', status: 'pending', createdAt: '2026-11-16T00:00:00.000Z', updatedAt: '2026-11-16T00:00:00.000Z', version: 1,
    } }));
  }, 60000);

  afterAll(async () => deleteCoreTable(raw, table));

  it('the first registration activates; the next one only refreshes last-active', async () => {
    await security.registerSession(USER, ctx(token('o-1')), { ipAddress: '203.0.113.9', userAgent: 'jest' });
    const first = await read();
    expect(first).toMatchObject({ status: 'active', lastLoginIp: '203.0.113.9' });
    expect(first?.activatedAt).toBeDefined();
    await security.registerSession(USER, ctx(token('o-2')), { userAgent: 'jest' });
    const second = await read();
    expect(second).toMatchObject({ status: 'active', activatedAt: first?.activatedAt, lastLoginIp: '203.0.113.9' });
  });
});
