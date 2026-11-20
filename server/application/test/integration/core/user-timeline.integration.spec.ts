/**
 * CORE-10.B01 (DATA-01): the access timeline against DynamoDB Local, through
 * the real users service. Checks what the unit spec cannot: the key-range
 * query (BETWEEN, newest first, a FilterExpression under Limit) and the
 * cursor over real LastEvaluatedKeys.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { UsersService } from '../../../microservices/identity/src/users/users.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000fb';
const U = 'timeline-user';
const ctx = { tenantId: T1, userId: 'admin-operator', email: '', globalRole: 'TenantAdmin', jwtToken: 'jwt' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
const ts = (minute: number) => new Date(Date.UTC(2026, 10, 1, 8, minute)).toISOString();

describe('access timeline (CORE-10.B01, DynamoDB Local)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let users: UsersService;
  const put = (Item: Record<string, unknown>) => doc.send(new PutCommand({ TableName: table, Item: { tenantId: T1, ...Item } }));

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    users = new UsersService(ddb, noop as never, noop as never, noop as never, noop as never, noop as never, noop as never);

    await put({ entityKey: `USER#${U}`, entityType: 'USER', userId: U, firstName: 'Tim', lastName: 'Line', email: 'timeline@example.test', status: 'active' });
    await put({ entityKey: 'USER#admin-operator', entityType: 'USER', userId: 'admin-operator', firstName: 'Ada', lastName: 'Admin' });
    const audit = (minute: number, action: string, subjectUser: string, n = 0) => put({
      entityKey: `AUDIT#PEOPLE#${ts(minute)}#a-${minute}-${n}`, entityType: 'PEOPLE_AUDIT', auditId: `a-${minute}-${n}`, occurredAt: ts(minute),
      action, actor: { userId: 'admin-operator', kind: 'user' }, target: { type: 'USER', id: subjectUser }, subject: { userId: subjectUser },
    });
    await audit(1, 'USER_CREATED', U);
    for (let i = 0; i < 30; i++) await audit(3, 'ROLE_ASSIGNED', `other-${i}`, i);
    await audit(9, 'GLOBAL_ROLE_CHANGED', U);
    await put({ entityKey: `USER#${U}#INVITE#${ts(2)}#i1`, entityType: 'USER_INVITATION', invitationId: 'i1', userId: U, kind: 'created', sentAt: ts(2), sentBy: 'admin-operator', expiresAt: ts(60) });
    await put({ entityKey: `USER#${U}#LOGIN#${ts(4)}`, entityType: 'LOGIN_HISTORY', userId: U, timestamp: ts(4), status: 'success' });
    await put({ entityKey: `USER#${U}#LOGINSEEN#jti-1`, entityType: 'LOGIN_SEEN', userId: U });
    await put({ entityKey: 'SESSION#s1', entityType: 'SESSION', userId: U, status: 'revoked', updatedAt: ts(9), revokedReason: 'role change' });
    await put({ entityKey: 'SESSION#s2', entityType: 'SESSION', userId: U, status: 'revoked', updatedAt: ts(9), revokedReason: 'role change' });
  }, 60000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
  });

  it('merges the sources newest first and names the admin', async () => {
    const page = await users.timeline(U, {}, ctx);
    expect(page.items.map((e) => [e.kind, e.occurredAt])).toEqual([
      ['sessions_revoked', ts(9)],
      ['audit', ts(9)],
      ['sign_in', ts(4)],
      ['invitation', ts(2)],
      ['audit', ts(1)],
    ]);
    expect(page.items[0]).toMatchObject({ count: 2, reason: 'role change' });
    expect(page.items[1]).toMatchObject({ actorName: 'Ada Admin' });
    expect(page.hasMore).toBe(false);
  });

  it('pages of two cover the same entries once each', async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await users.timeline(U, { limit: 2, cursor }, ctx);
      seen.push(...page.items.map((e) => e.entryId));
      cursor = page.lastEvaluatedKey;
    } while (cursor);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });
});
