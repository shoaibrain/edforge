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
    jest.spyOn(AcademicsContactMarksReaderService.prototype, 'contactBlock').mockResolvedValue({ block: { login: () => false, person: () => false }, studentGuardians: [] } as never);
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
    const first = await staffService.importStaff(file, ctx);
    expect(first.rows.map((r) => [r.outcome, r.reasons[0]?.code])).toEqual([['new', undefined], ['fix', 'same_person']]);
    await staffService.importStaff(file, ctx);
    expect(await staffCount()).toBe(before + 1);
    // The preview puts the question before anything is saved.
    const preview = await staffService.importStaff({ ...(file as object), dryRun: true } as never, ctx);
    expect(preview.rows[1].reasons[0]).toMatchObject({ code: 'same_person', candidates: [{ id: first.rows[0].staffId, matchedOn: ['phone', 'name_birth_date'].slice(0, 1) }] });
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

  it('a taken email is refused as taken even when a staff record holds the login, so a parent account can reuse it', async () => {
    const teacher = await users.createUser({ email: 'both@example.test', firstName: 'Nima', lastName: 'Tamang' } as never, ctx);
    await staffService.createStaff(person(7, { email: 'both@example.test', userId: teacher.userId }), ctx, { samePersonAsked: true });
    await expect(users.createUser({ email: 'both@example.test', firstName: 'Nima', lastName: 'Tamang' } as never, ctx))
      .rejects.toMatchObject({ response: { code: 'EMAIL_IN_USE' } });
  });

  it('Give a login for a login on another address moves the staff email to it', async () => {
    const admin = await users.createUser({ email: 'office@example.test', firstName: 'Sana', lastName: 'Gurung' } as never, ctx);
    const staff = await staffService.createStaff(person(8, { firstName: 'Sana', lastSurname: 'Gurung' }), ctx, { samePersonAsked: true });
    const other = await users.createUser({ email: 'mina8@example.test', firstName: 'Other', lastName: 'Person', samePerson: { differentFrom: [staff.staffId] } } as never, ctx);
    await accounts.giveLogin(staff.staffId, { samePerson: { differentFrom: [other.userId], sameAs: admin.userId } }, ctx);
    expect(await staffService.getStaffByEmail('mina8@example.test', ctx)).toBeFalsy();
    expect((await staffService.getStaffByEmail('office@example.test', ctx))?.staffId).toBe(staff.staffId);
  });

  it('a named admin login is offered by name, and someone who may not read a match is told to ask an admin', async () => {
    const admin = await users.createUser({ email: 'head@example.test', firstName: 'Dipa', lastName: 'Karki' } as never, ctx);
    const again = person(9, { firstName: 'Dipa', lastSurname: 'Karki' });
    await expect(staffService.createStaff(again, ctx)).rejects.toMatchObject({
      response: { code: 'SAME_PERSON_UNANSWERED', candidates: [{ id: admin.userId, matchedOn: ['name'] }] },
    });
    const principal = { ...(ctx as object), userId: 'principal-1', globalRole: 'TenantUser' } as never;
    await expect(staffService.createStaff({ ...(again as object), samePerson: { differentFrom: [admin.userId] } } as never, principal))
      .rejects.toMatchObject({ response: { code: 'SAME_PERSON_NEEDS_ADMIN' } });
  });

  it('a parent account asks before it gives another login a child, and not for a parent’s second child', async () => {
    const teacher = await users.createUser({ email: 'shared@example.test', firstName: 'Anu', lastName: 'Rai' } as never, ctx);
    const parent = { email: 'shared@example.test', firstName: 'Bimal', lastName: 'Thapa', schoolId: SCHOOL, studentId: '5c000000-0000-4000-8000-000000000001' };
    await expect(users.createParentAccount(parent as never, ctx)).rejects.toMatchObject({
      response: { code: 'SAME_PERSON_UNANSWERED', candidates: [{ id: teacher.userId }] },
    });
    const yes = { ...parent, firstName: 'Anu', lastName: 'Rai', samePerson: { differentFrom: [], sameAs: teacher.userId } };
    expect(await users.createParentAccount(yes as never, ctx)).toMatchObject({ userId: teacher.userId, reused: true });
    const sibling = { ...yes, samePerson: undefined, studentId: '5c000000-0000-4000-8000-000000000002' };
    expect(await users.createParentAccount(sibling as never, ctx)).toMatchObject({ userId: teacher.userId, reused: true });
  });

  it('the import preview gives someone who may not read one match nothing to answer on that row', async () => {
    await doc.send(new PutCommand({ TableName: table, Item: { tenantId: T1, entityKey: 'USER#principal-2#ROLE#' + SCHOOL, entityType: 'ROLE_ASSIGNMENT', schoolId: SCHOOL, role: 'Principal', isActive: true } }));
    const shared = { phone: '9822222222' };
    await staffService.createStaff(person(10, { ...shared, primarySchoolId: SCHOOL }), ctx, { samePersonAsked: true });
    await staffService.createStaff(person(11, { ...shared, primarySchoolId: 'b0000000-0000-4000-8000-0000000000ff' }), ctx, { samePersonAsked: true });
    const principal = { ...(ctx as object), userId: 'principal-2', globalRole: 'TenantUser' } as never;
    const row = { firstName: 'New', lastName: 'Row', email: 'new10@example.test', role: 'teacher', ...shared };
    const preview = await staffService.importStaff({ schoolId: SCHOOL, rows: [row], dryRun: true } as never, principal);
    expect(preview.rows[0].reasons[0]).toMatchObject({ code: 'same_person', candidates: [] });
    const admin = await staffService.importStaff({ schoolId: SCHOOL, rows: [row], dryRun: true } as never, ctx);
    expect(admin.rows[0].reasons[0].candidates).toHaveLength(2);
  });
});
