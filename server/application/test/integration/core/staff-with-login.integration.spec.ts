/**
 * CORE-7.B01 (LC-07, DATA-07): `POST /staff/with-user` against DynamoDB
 * Local and the fake Cognito, through the real staff, assignment, users and
 * role-sync services. Every staff field the caller sent persists, the STAFF
 * and USER rows point at each other, the staff role is granted, and a replay
 * returns the same ids without a second staff record or Cognito user.
 * CORE-7.B02: an existing staff member without a login is given one.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, QueryCommand, TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { RoleSyncService } from '../../../microservices/identity/src/roles/role-sync.service';
import { UsersService } from '../../../microservices/identity/src/users/users.service';
import { StaffService } from '../../../microservices/identity/src/staff/staff.service';
import { StaffAssignmentService } from '../../../microservices/identity/src/staff/staff-assignment.service';
import { StaffAccountService } from '../../../microservices/identity/src/staff/staff-account.service';
import { FakeCognito } from './fake-cognito';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000f7';
const SCHOOL = 'c0de0000-0000-4000-8000-0000000000a7';
const ctx = { tenantId: T1, userId: 'admin-operator', email: '', globalRole: 'TenantAdmin', jwtToken: 'jwt' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

describe('staff with a login (CORE-7.B01, DynamoDB Local + fake Cognito)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let cognito: FakeCognito;
  let accounts: StaffAccountService;
  let staffService: StaffService;
  const read = async (key: string) => (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey: key } }))).Item;
  const dto = {
    staffUniqueId: 'EMP-0042', firstName: 'Asha', lastSurname: 'Rai', email: 'asha.rai@example.test', primarySchoolId: SCHOOL,
    role: 'teacher', employmentType: 'part_time', hireDate: '2026-04-01', title: 'Science teacher', globalRole: 'TenantUser', createUserAccount: true,
  } as never;

  beforeAll(async () => {
    process.env.COGNITO_USER_POOL_ID = 'pool-test';
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);
    // transactWrite builds its own task-role client; route it to DynamoDB Local too.
    jest.spyOn(ddb, 'transactWrite').mockImplementation(async (_client, items) => {
      await doc.send(new TransactWriteCommand({ TransactItems: items }));
    });
    cognito = new FakeCognito().install();
    const roleSync = new RoleSyncService(ddb);
    const assignments = new StaffAssignmentService(ddb, noop as never, roleSync, noop as never);
    staffService = new StaffService(ddb, noop as never, noop as never, assignments, roleSync, noop as never);
    const users = new UsersService(ddb, noop as never, noop as never, staffService, roleSync, noop as never, noop as never);
    accounts = new StaffAccountService(ddb, staffService, users, roleSync);
  }, 60000);

  afterAll(async () => {
    cognito.restore();
    await deleteCoreTable(raw, table);
  });

  it('keeps every field, links both ways, grants the role; a replay changes nothing', async () => {
    const first = await accounts.createWithLogin(dto, ctx);
    const staff = await read(`STAFF#${first.staff.staffId}`);
    expect(staff).toMatchObject({ staffUniqueId: 'EMP-0042', hireDate: '2026-04-01', employmentType: 'part_time', title: 'Science teacher', userId: first.userId });
    expect(await read(`USER#${first.userId}`)).toMatchObject({ staffId: first.staff.staffId, email: 'asha.rai@example.test' });
    expect(await read(`USER#${first.userId}#ROLE#${SCHOOL}`)).toMatchObject({ isActive: true, role: 'Teacher' });

    const again = await accounts.createWithLogin(dto, ctx);
    expect(again).toMatchObject({ userId: first.userId, staff: { staffId: first.staff.staffId } });
    const staffRows = await doc.send(new QueryCommand({
      TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', FilterExpression: 'entityType = :e',
      ExpressionAttributeValues: { ':t': T1, ':p': 'STAFF#', ':e': 'STAFF' },
    }));
    expect(staffRows.Items).toHaveLength(1);
    // A replay may call AdminCreateUser again and adopt the existing user on UsernameExists; one user results.
    expect(cognito.users.size).toBe(1);
  });

  it('CORE-7.B02: an existing staff member gets an invited login, linked both ways, with the role', async () => {
    const staff = await staffService.createStaff({
      staffUniqueId: 'EMP-0043', firstName: 'Bina', lastSurname: 'Thapa', email: 'bina.thapa@example.test', primarySchoolId: SCHOOL,
      role: 'teacher', employmentType: 'full_time', hireDate: '2026-04-01',
    } as never, ctx);
    const res = await accounts.giveLogin(staff.staffId, {}, ctx);
    expect(res).toMatchObject({ staffId: staff.staffId, outcome: 'created', accessStatus: 'invited' });
    expect(await read(`STAFF#${staff.staffId}`)).toMatchObject({ userId: res.userId });
    expect(await read(`USER#${res.userId}`)).toMatchObject({ staffId: staff.staffId, status: 'pending' });
    expect(await read(`USER#${res.userId}#ROLE#${SCHOOL}`)).toMatchObject({ isActive: true, role: 'Teacher' });
    await expect(accounts.giveLogin(staff.staffId, {}, ctx)).rejects.toMatchObject({ response: { code: 'STAFF_ALREADY_HAS_LOGIN' } });
  });
});
