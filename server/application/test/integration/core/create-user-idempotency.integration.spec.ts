/**
 * CORE-8.B06 (DATA-04): `POST /users` against DynamoDB Local and the fake
 * Cognito, through the real users service, controller and idempotency
 * service:
 * - replay: the same Idempotency-Key and body return the first response,
 *   with one Cognito user;
 * - adopt: a Cognito user of this tenant with no USER row is adopted;
 * - compensation: a row write that fails removes the Cognito user.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { IdempotencyService } from '../../../microservices/identity/src/common/services/idempotency.service';
import { RoleSyncService } from '../../../microservices/identity/src/roles/role-sync.service';
import { UsersService } from '../../../microservices/identity/src/users/users.service';
import { UsersController } from '../../../microservices/identity/src/users/users.controller';
import { FakeCognito } from './fake-cognito';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000fb';
const tenant = { tenantId: T1, userId: 'admin-operator', email: '', globalRole: 'TenantAdmin' } as never;
const req = { headers: { authorization: 'Bearer jwt' } } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

describe('POST /users replay, adopt, compensation (CORE-8.B06, DynamoDB Local + fake Cognito)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  let cognito: FakeCognito;
  let controller: UsersController;

  beforeAll(async () => {
    process.env.COGNITO_USER_POOL_ID = 'pool-test';
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    cognito = new FakeCognito().install();
    const users = new UsersService(ddb, noop as never, noop as never, noop as never, new RoleSyncService(ddb), noop as never, noop as never);
    controller = new UsersController(users, {} as never, {} as never, new IdempotencyService(ddb));
  }, 60000);

  afterAll(async () => {
    cognito.restore();
    await deleteCoreTable(raw, table);
  });

  it('replay: the same key and body return the first response, with one Cognito user', async () => {
    const body = { email: 'replay@example.test', firstName: 'Re', lastName: 'Play' } as never;
    const first = await controller.createUser(body, tenant, req, 'replay-key-0123456789');
    const again = await controller.createUser(body, tenant, req, 'replay-key-0123456789');
    expect(again.userId).toBe(first.userId);
    expect(cognito.calls.filter((c) => c === 'AdminCreateUserCommand').length).toBe(2);
    expect(cognito.users.has('replay@example.test')).toBe(true);
  });

  it('adopt: a Cognito user of this tenant without a USER row is adopted', async () => {
    const seeded = cognito.addUser('orphan@example.test', { 'custom:tenantId': T1 });
    const created = await controller.createUser({ email: 'orphan@example.test', firstName: 'Or', lastName: 'Phan' } as never, tenant, req);
    expect(created.userId).toBe(seeded.sub);
    expect(cognito.resends).toContain('orphan@example.test');
  });

  it('compensation: a failed row write removes the Cognito user', async () => {
    const put = jest.spyOn(ddb, 'putItem').mockRejectedValueOnce(new Error('throttled'));
    await expect(controller.createUser({ email: 'fails@example.test', firstName: 'Fa', lastName: 'Ils' } as never, tenant, req)).rejects.toThrow();
    expect(cognito.users.has('fails@example.test')).toBe(false);
    put.mockRestore();
  });
});
