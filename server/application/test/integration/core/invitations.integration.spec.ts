/**
 * CORE-8.B03 (LC-09): invitation history against DynamoDB Local and the
 * fake Cognito, through the real users service. Creating a user records the
 * `created` invitation and stamps `lastInvitedAt`; a later invitation is
 * listed first and moves `lastInvitedAt`. CORE-8.B04: resending goes
 * through Cognito's RESEND and is recorded.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { RoleSyncService } from '../../../microservices/identity/src/roles/role-sync.service';
import { UsersService } from '../../../microservices/identity/src/users/users.service';
import { FakeCognito } from './fake-cognito';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000fa';
const ctx = { tenantId: T1, userId: 'admin-operator', email: '', globalRole: 'TenantAdmin', jwtToken: 'jwt' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

describe('invitation history (CORE-8.B03, DynamoDB Local + fake Cognito)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let cognito: FakeCognito;
  let users: UsersService;

  beforeAll(async () => {
    process.env.COGNITO_USER_POOL_ID = 'pool-test';
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    // transactWrite builds its own task-role client; route it to DynamoDB Local too.
    jest.spyOn(ddb, 'transactWrite').mockImplementation(async (_client, items) => {
      await doc.send(new TransactWriteCommand({ TransactItems: items }));
    });
    cognito = new FakeCognito().install();
    users = new UsersService(ddb, noop as never, noop as never, noop as never, new RoleSyncService(ddb), noop as never, noop as never);
  }, 60000);

  afterAll(async () => {
    cognito.restore();
    await deleteCoreTable(raw, table);
  });

  it('records the created invitation, then a later one first', async () => {
    const created = await users.createUser({ email: 'invitee@example.test', firstName: 'In', lastName: 'Vitee' } as never, ctx);
    const first = await users.listInvitations(created.userId, ctx);
    expect(first.items).toEqual([expect.objectContaining({ kind: 'created', sentBy: 'admin-operator' })]);

    await users.invitations.record(doc, ctx, created.userId, 'resent', new Date(Date.now() + 60_000).toISOString());
    const second = await users.listInvitations(created.userId, ctx);
    expect(second.items.map((i) => i.kind)).toEqual(['resent', 'created']);
    const row = (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey: `USER#${created.userId}` } }))).Item;
    expect(row?.lastInvitedAt).toBe(second.items[0].sentAt);
  });

  it('CORE-8.B04: an open invitation is resent through Cognito RESEND and recorded', async () => {
    const created = await users.createUser({ email: 'resend@example.test', firstName: 'Re', lastName: 'Send' } as never, ctx);
    const result = await users.sendInvitation(created.userId, ctx);
    expect(result).toMatchObject({ userId: created.userId, accountStatus: 'invited', invitation: { kind: 'resent' } });
    expect(cognito.resends).toContain('resend@example.test');
    expect((await users.listInvitations(created.userId, ctx)).items.map((i) => i.kind)).toEqual(['resent', 'created']);
  });
});
