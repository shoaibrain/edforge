/**
 * "Is this the same person?" (Identity and Access Management plan, task A2)
 * against DynamoDB Local and the fake Cognito, through the real staff, account
 * and import paths: the cases that mocks cannot show, because they are about
 * what the table holds at the same moment.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutCommand, QueryCommand, TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { RoleSyncService } from '../../../microservices/identity/src/roles/role-sync.service';
import { UsersService } from '../../../microservices/identity/src/users/users.service';
import { StaffService } from '../../../microservices/identity/src/staff/staff.service';
import { StaffAssignmentService } from '../../../microservices/identity/src/staff/staff-assignment.service';
import { StaffAccountService } from '../../../microservices/identity/src/staff/staff-account.service';
import { AcademicsContactMarksReaderService } from '../../../microservices/identity/src/common/services/academics-contact-marks-reader.service';
import { FakeCognito } from './fake-cognito';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000fa';
const SCHOOL = 'c0de0000-0000-4000-8000-0000000000aa';
const ctx = { tenantId: T1, userId: 'admin-operator', email: '', globalRole: 'TenantAdmin', jwtToken: 'jwt' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

const person = (n: number, over: Record<string, unknown> = {}) => ({
  staffUniqueId: `EMP-${n}`, firstName: 'Mina', lastSurname: `Shah ${n}`, email: `mina${n}@example.test`, phone: `98000000${String(n).padStart(2, '0')}`,
  primarySchoolId: SCHOOL, role: 'teacher', employmentType: 'full_time', hireDate: '2026-04-01', ...over,
}) as never;

describe('same-person check (DynamoDB Local + fake Cognito)', () => {
  const table = uniqueTableName('identity');
  const flags = process.env.CORE_FLAGS_JSON;
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let cognito: FakeCognito;
  let staffService: StaffService;
  let users: UsersService;
  let accounts: StaffAccountService;
  const rows = async (prefix: string, type: string) => (await doc.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', FilterExpression: 'entityType = :e',
    ExpressionAttributeValues: { ':t': T1, ':p': prefix, ':e': type }, ConsistentRead: true,
  }))).Items ?? [];
  const staffCount = async () => (await rows('STAFF#', 'STAFF')).length;

  beforeAll(async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { samePersonCheck: 'on' } });
    process.env.COGNITO_USER_POOL_ID = 'pool-test';
    process.env.AWS_REGION = 'us-east-1';
    // The academics table is not part of this harness.
    jest.spyOn(AcademicsContactMarksReaderService.prototype, 'contactBlock').mockResolvedValue({ block: { login: () => false } } as never);
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);
    jest.spyOn(ddb, 'transactWrite').mockImplementation(async (_client, items) => {
      await doc.send(new TransactWriteCommand({ TransactItems: items }));
    });
    cognito = new FakeCognito().install();
    const roleSync = new RoleSyncService(ddb);
    const assignments = new StaffAssignmentService(ddb, noop as never, roleSync, noop as never);
    staffService = new StaffService(ddb, noop as never, noop as never, assignments, roleSync, noop as never);
    users = new UsersService(ddb, noop as never, noop as never, staffService, roleSync, noop as never, noop as never);
    accounts = new StaffAccountService(ddb, staffService, users, roleSync);
  }, 60000);

  afterAll(async () => {
    process.env.CORE_FLAGS_JSON = flags;
    cognito.restore();
    await deleteCoreTable(raw, table);
  });

  it('two admins adding one person at once: one is created, one is refused', async () => {
    const before = await staffCount();
    const results = await Promise.allSettled([
      staffService.createStaff(person(1), ctx),
      staffService.createStaff(person(1, { staffUniqueId: 'EMP-1B', email: 'mina.other@example.test' }), ctx),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await staffCount()).toBe(before + 1);
    expect(await rows('PERSON_LOCK#', 'PERSON_LOCK')).toEqual([]);
  });

  it('refuses an unanswered match sent straight to the service, and takes the answer', async () => {
    const first = await staffService.createStaff(person(2), ctx);
    const again = person(2, { staffUniqueId: 'EMP-2B', email: 'second.address@example.test' });
    await expect(staffService.createStaff(again, ctx)).rejects.toMatchObject({
      response: { code: 'SAME_PERSON_UNANSWERED', candidates: [{ id: first.staffId, matchedOn: ['phone'] }] },
    });
    const before = await staffCount();
    const second = await staffService.createStaff({ ...(again as object), samePerson: { differentFrom: [first.staffId] } } as never, ctx);
    expect(await staffCount()).toBe(before + 1);
    expect(await rows('PERSON_DIFFERENT#', 'PERSON_DIFFERENT')).toMatchObject([{ ids: [second.staffId, first.staffId] }]);
  });

  it('an invite for someone on a staff record asks before any account is made', async () => {
    await staffService.createStaff(person(3), ctx);
    const accountsBefore = cognito.users.size;
    await expect(users.createUser({ email: 'mina3@example.test', firstName: 'Mina', lastName: 'Shah 3' } as never, ctx))
      .rejects.toMatchObject({ response: { code: 'SAME_PERSON_UNANSWERED' } });
    expect(cognito.users.size).toBe(accountsBefore);
  });

  it('a file with one person twice, then the same file again, makes one record', async () => {
    const row = { firstName: 'Ira', lastName: 'Lama', email: 'ira@example.test', phone: '9811111111', role: 'teacher' };
    const file = { schoolId: SCHOOL, rows: [row, { ...row, email: 'ira.two@example.test' }] } as never;
    await doc.send(new PutCommand({ TableName: table, Item: { tenantId: T1, entityKey: `SCHOOL#${SCHOOL}`, entityType: 'SCHOOL', schoolId: SCHOOL, isActive: true } }));
    const before = await staffCount();
    await staffService.importStaff(file, ctx);
    await staffService.importStaff(file, ctx);
    expect(await staffCount()).toBe(before + 1);
  });

  it('Give a login asks about a login with the same email, and links the one the admin names', async () => {
    const login = await users.createUser({ email: 'tara@example.test', firstName: 'Tara', lastName: 'Rai' } as never, ctx);
    // A record as it would be from before the check: same address, not joined.
    const staff = await staffService.createStaff(person(5, { email: 'tara@example.test' }), ctx, { samePersonAsked: true });

    await expect(accounts.giveLogin(staff.staffId, {}, ctx)).rejects.toMatchObject({
      response: { code: 'SAME_PERSON_UNANSWERED', candidates: [{ id: login.userId, matchedOn: ['email'] }] },
    });
    const linked = await accounts.giveLogin(staff.staffId, { samePerson: { differentFrom: [], sameAs: login.userId } }, ctx);
    expect(linked).toMatchObject({ userId: login.userId, outcome: 'linked' });
  });
});
