/**
 * #1544 (W1C-1.10): disabling and enabling an account that never signed in
 * keeps it invited, so Resend works again. Over DynamoDB Local with the real
 * UsersService; Cognito is a fake that keeps the user in
 * FORCE_CHANGE_PASSWORD, as a never-used invitation is.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { DynamoDBClientService } from '../../microservices/identity/src/common/services/dynamodb-client.service';
import { UsersService } from '../../microservices/identity/src/users/users.service';
import { EntityKeyBuilder } from '../../microservices/identity/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('re-enabling an invited account keeps it invited (DynamoDB Local, #1544)', () => {
  const table = uniqueTableName('identity-reenable');
  const tenantId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, COGNITO_USER_POOL_ID: process.env.COGNITO_USER_POOL_ID };
  const ctx = { tenantId, userId: 'admin', email: 'admin@school.test', jwtToken: 'jwt', globalRole: 'TenantAdmin' } as any;
  const noop = new Proxy({}, { get: () => async () => undefined });
  let users: UsersService;
  const cognito = new Map<string, { enabled: boolean; userStatus: string }>();
  const sent: string[] = [];

  const put = (Item: Record<string, unknown>) => client.send(new PutCommand({ TableName: table, Item: { tenantId, ...Item } }));
  const row = async (userId: string) =>
    (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: EntityKeyBuilder.user(userId) } }))).Item as Record<string, any>;
  const newUser = async (over: Record<string, unknown> = {}) => {
    const userId = randomUUID();
    const cognitoUsername = `u-${userId}`;
    cognito.set(cognitoUsername, { enabled: true, userStatus: 'FORCE_CHANGE_PASSWORD' });
    await put({ entityKey: EntityKeyBuilder.user(userId), entityType: 'USER', userId, cognitoUsername, email: `${userId}@school.test`,
      firstName: 'Asha', lastName: 'Rai', globalRole: 'TenantUser', status: 'pending', createdAt: new Date().toISOString(), version: 1, ...over });
    return { userId, cognitoUsername };
  };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.COGNITO_USER_POOL_ID = 'pool-test';
    for (const level of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const auth = { invalidateAllUserSessions: async () => ({ revokedCount: 0 }) };
    users = new UsersService(ddb, noop as never, auth as never, noop as never, noop as never, noop as never, { emit: jest.fn() } as never);
    (users as any).cognitoClient = {
      send: async (cmd: { constructor: { name: string }; input: { Username: string } }) => {
        const name = cmd.constructor.name;
        sent.push(name);
        const state = cognito.get(cmd.input.Username)!;
        if (name === 'AdminGetUserCommand') return { Enabled: state.enabled, UserStatus: state.userStatus };
        if (name === 'AdminDisableUserCommand') state.enabled = false;
        if (name === 'AdminEnableUserCommand') state.enabled = true;
        return {};
      },
    };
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

  it('disable → enable stores pending, and Resend is accepted', async () => {
    const { userId } = await newUser();
    await users.updateUser(userId, { status: 'inactive' } as never, ctx);
    expect((await row(userId)).status).toBe('inactive');

    await users.updateUser(userId, { status: 'active' } as never, ctx);
    expect((await row(userId)).status).toBe('pending');
    expect(sent).toContain('AdminEnableUserCommand');

    await expect(users.sendInvitation(userId, ctx)).resolves.toMatchObject({ userId, accountStatus: 'invited' });
    expect((await row(userId)).lastInvitedAt).toBeDefined();
  });

  it('an account that has signed in is enabled as active, and Resend is refused', async () => {
    const { userId, cognitoUsername } = await newUser({ status: 'active', lastLoginAt: '2026-10-01T00:00:00.000Z' });
    cognito.get(cognitoUsername)!.userStatus = 'CONFIRMED';
    await users.updateUser(userId, { status: 'inactive' } as never, ctx);
    await users.updateUser(userId, { status: 'active' } as never, ctx);
    expect((await row(userId)).status).toBe('active');
    await expect(users.sendInvitation(userId, ctx)).rejects.toMatchObject({ response: { code: 'ACCOUNT_ALREADY_ACTIVE' } });
  });
});
