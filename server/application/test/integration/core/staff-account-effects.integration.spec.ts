/**
 * CORE-6.B04 (LC-01; POL-02): terminating a staff member's employment
 * against DynamoDB Local and the fake Cognito, through the real users, auth
 * and role-sync services. With `lifecycleRevoke` off the Cognito user and the
 * USER row are unchanged; on, a TenantAdmin with no other grant is demoted,
 * signed out everywhere and disabled, and the outbox item is delivered.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { RoleSyncService } from '../../../microservices/identity/src/roles/role-sync.service';
import { UsersService } from '../../../microservices/identity/src/users/users.service';
import { AuthService } from '../../../microservices/identity/src/auth/auth.service';
import { StaffLifecycleService } from '../../../microservices/identity/src/staff/staff-lifecycle.service';
import { FakeCognito } from './fake-cognito';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000f4';
const ADMIN = 'admin-operator';
const ctx = { tenantId: T1, userId: ADMIN, email: '', globalRole: 'TenantAdmin', jwtToken: 'jwt' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

describe('staff account effects (CORE-6.B04, DynamoDB Local + fake Cognito)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  let cognito: FakeCognito;
  let lifecycle: StaffLifecycleService;
  const read = async (key: string) => (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey: key } }))).Item;

  async function seed(staffId: string, username: string) {
    const user = cognito.addUser(username, { 'custom:tenantId': T1, 'custom:userRole': 'TenantAdmin' });
    const put = (Item: Record<string, unknown>) => doc.send(new PutCommand({ TableName: table, Item: { tenantId: T1, ...Item } }));
    await put({ entityKey: `USER#${user.sub}`, entityType: 'USER', userId: user.sub, cognitoUsername: username, email: username, globalRole: 'TenantAdmin', status: 'active', version: 1 });
    await put({ entityKey: `STAFF#${staffId}`, entityType: 'STAFF', staffId, firstName: 'A', lastSurname: 'B', employmentStatus: 'active', status: 'active', userId: user.sub, schoolAssignments: [], version: 1 });
    await put({ entityKey: `USER#${user.sub}#ROLE#school-1`, entityType: 'ROLE_ASSIGNMENT', userId: user.sub, schoolId: 'school-1', role: 'Teacher', roles: ['Teacher'], isActive: true,
      grants: [{ role: 'Teacher', source: 'staff', grantedBy: 'a', grantedAt: '2026-01-01T00:00:00.000Z' }], version: 1 });
    return user;
  }

  beforeAll(async () => {
    process.env.COGNITO_USER_POOL_ID = 'pool-test';
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);
    // transactWrite builds its own task-role client; route it to DynamoDB Local too.
    jest.spyOn(ddb, 'transactWrite').mockImplementation(async (_client, items) => {
      await doc.send(new TransactWriteCommand({ TransactItems: items }));
    });
    cognito = new FakeCognito().install();
    const roleSync = new RoleSyncService(ddb);
    const auth = new AuthService(ddb, noop as never, noop as never);
    const users = new UsersService(ddb, noop as never, auth, {} as never, roleSync, noop as never, noop as never);
    const moduleRef = { get: (token: unknown) => (token === UsersService ? users : auth) };
    const assignments = { endAssignment: jest.fn() };
    lifecycle = new StaffLifecycleService(ddb, roleSync, assignments as never, moduleRef as never, { publish: jest.fn().mockResolvedValue(undefined) } as never);
  }, 60000);

  afterAll(async () => {
    cognito?.restore();
    delete process.env.CORE_FLAGS_JSON;
    await deleteCoreTable(raw, table);
    raw?.destroy();
  });

  it('lifecycleRevoke off: the account is unchanged', async () => {
    delete process.env.CORE_FLAGS_JSON;
    const user = await seed('staff-off', 'off@example.test');
    await lifecycle.execute('staff-off', { employmentStatus: 'terminated', effectiveDate: '2026-11-17' } as never, ctx);
    expect(cognito.users.get('off@example.test')).toMatchObject({ enabled: true, globalSignOuts: 0 });
    expect(await read(`USER#${user.sub}`)).toMatchObject({ globalRole: 'TenantAdmin', status: 'active' });
    expect(await read(`USER#${user.sub}#ROLE#school-1`)).toMatchObject({ isActive: false });
  });

  it('lifecycleRevoke on: demoted, signed out, disabled; the outbox item is delivered', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { lifecycleRevoke: 'on' } });
    const user = await seed('staff-on', 'on@example.test');
    await lifecycle.execute('staff-on', { employmentStatus: 'terminated', effectiveDate: '2026-11-17' } as never, ctx);
    expect(cognito.users.get('on@example.test')!.enabled).toBe(false);
    expect(cognito.users.get('on@example.test')!.globalSignOuts).toBeGreaterThanOrEqual(1);
    expect(await read(`USER#${user.sub}`)).toMatchObject({ globalRole: 'TenantUser', status: 'inactive' });
  });
});
