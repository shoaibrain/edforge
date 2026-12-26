/**
 * CORE-5.B11 (GP-01 remediation): repair-link against DynamoDB Local, with
 * identity stubbed at the HTTP client — missing → linked, already linked →
 * no change, no account → invited, stale id → replaced (its link row gone).
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/academics/src/common/services/dynamodb-client.service';
import { StudentsService } from '../../../microservices/academics/src/students/students.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000bb';
const SCHOOL = 'c0de0000-0000-4000-8000-0000000000cb';
const G1 = '11111111-1111-4111-8111-1111111111bb';
const ctx = { tenantId: T1, userId: 'admin-1', jwtToken: 'jwt', role: 'TenantAdmin', username: 'admin' } as never;

describe('repair-link (CORE-5.B11, DynamoDB Local)', () => {
  const table = uniqueTableName('academics');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  const accounts = new Map<string, string>();
  const identity = {
    lookupSchoolUser: jest.fn(async (_s: string, email: string) => (accounts.has(email) ? { userId: accounts.get(email)!, accountStatus: 'active' } : null)),
    createParentAccount: jest.fn(async (dto: { email: string }) => {
      const reused = accounts.has(dto.email);
      if (!reused) accounts.set(dto.email, `new-${accounts.size}`);
      return { userId: accounts.get(dto.email)!, reused, inviteSent: !reused };
    }),
  };
  const read = async (key: string) => (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey: key } }))).Item;
  const seed = (studentId: string, email: string, extra: Record<string, unknown> = {}) => doc.send(new PutCommand({
    TableName: table,
    Item: {
      tenantId: T1, entityKey: `STUDENT#${studentId}`, entityType: 'STUDENT', studentId, primarySchoolId: SCHOOL, version: 1,
      guardians: [{ guardianId: G1, relationship: 'mother', firstName: 'Pat', lastName: 'Rai', email, isPrimary: true, canPickup: true, hasPortalAccess: false, ...extra }],
    },
  }));
  let svc: StudentsService;

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);
    svc = new (StudentsService as any)(ddb, {}, identity, {}, { invalidateScope: jest.fn() }, {}, {});
  }, 60000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw?.destroy();
  });

  it('missing → linked', async () => {
    accounts.set('a@example.test', 'parent-a');
    await seed('s1', 'a@example.test', { hasPortalAccess: true });
    await expect(svc.repairGuardianLink('s1', G1, ctx)).resolves.toMatchObject({ linkStatus: 'linked', reused: true });
    expect((await read('STUDENT#s1'))!.guardians[0]).toMatchObject({ userId: 'parent-a', linkStatus: 'linked', hasPortalAccess: true });
    expect(await read('GUARDIAN_LINK#parent-a#s1')).toBeDefined();
  });

  it('already linked → no change to the student', async () => {
    const before = await read('STUDENT#s1');
    await expect(svc.repairGuardianLink('s1', G1, ctx)).resolves.toMatchObject({ linkStatus: 'linked' });
    expect(await read('STUDENT#s1')).toEqual(before);
  });

  it('no account → invited', async () => {
    await seed('s2', 'b@example.test', { portalIntent: true });
    await expect(svc.repairGuardianLink('s2', G1, ctx)).resolves.toMatchObject({ linkStatus: 'invited', reused: false });
    const g = (await read('STUDENT#s2'))!.guardians[0];
    expect(g.linkStatus).toBe('invited');
    expect(await read(`GUARDIAN_LINK#${g.userId}#s2`)).toBeDefined();
  });

  it('stale id → replaced, and the stale link row is gone', async () => {
    accounts.set('c@example.test', 'parent-c');
    await seed('s3', 'c@example.test', { userId: 'stale-user', hasPortalAccess: true });
    await doc.send(new PutCommand({ TableName: table, Item: { tenantId: T1, entityKey: 'GUARDIAN_LINK#stale-user#s3', entityType: 'GUARDIAN_LINK' } }));
    await expect(svc.repairGuardianLink('s3', G1, ctx)).resolves.toMatchObject({ linkStatus: 'linked' });
    expect((await read('STUDENT#s3'))!.guardians[0].userId).toBe('parent-c');
    expect(await read('GUARDIAN_LINK#stale-user#s3')).toBeUndefined();
    expect(await read('GUARDIAN_LINK#parent-c#s3')).toBeDefined();
  });
});
