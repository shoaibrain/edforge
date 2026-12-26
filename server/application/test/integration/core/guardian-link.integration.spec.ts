/**
 * CORE-5.B03 (GP-04, GP-07): the guardian's `userId` on the student and the
 * `GUARDIAN_LINK#{userId}#{studentId}` row commit together against DynamoDB
 * Local — a failed condition on the student leaves no link row, a relink moves
 * the row, and removing the guardian removes it.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/academics/src/common/services/dynamodb-client.service';
import { StudentsService } from '../../../microservices/academics/src/students/students.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000b3';
const SCHOOL = 'c0de0000-0000-4000-8000-0000000000c3';
const G1 = '11111111-1111-4111-8111-1111111111b3';
const ctx = { tenantId: T1, userId: 'operator-1', jwtToken: 'jwt', role: 'TenantAdmin', username: 'op' } as never;

describe('guardian link rows (CORE-5.B03, DynamoDB Local)', () => {
  const table = uniqueTableName('academics');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  let svc: StudentsService;
  const read = async (key: string) => (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey: key } }))).Item;
  const seed = (studentId: string, guardians: Record<string, unknown>[]) => doc.send(new PutCommand({
    TableName: table,
    Item: {
      tenantId: T1, entityKey: `STUDENT#${studentId}`, entityType: 'STUDENT', studentId, firstName: 'A', lastName: 'B',
      primarySchoolId: SCHOOL, currentGradeLevel: '1', status: 'active', version: 1, isActive: true, guardians,
    },
  }));
  const guardian = (over: Record<string, unknown> = {}) => ({
    guardianId: G1, relationship: 'mother', firstName: 'G', lastName: 'One', isPrimary: true, canPickup: true, hasPortalAccess: false, ...over,
  });

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);
    svc = new (StudentsService as any)(
      ddb,
      { publishStudentUpdated: jest.fn().mockResolvedValue(undefined) },
      { getSchool: jest.fn().mockResolvedValue({ schoolId: SCHOOL }), userExistsInTenant: jest.fn().mockResolvedValue(true) },
      { generateStudentUniqueId: jest.fn() },
      { invalidateScope: jest.fn() }, {}, {},
    );
    (svc as any).findByEmisStudentId = jest.fn().mockResolvedValue(null);
    (svc as any).toStudentResponse = jest.fn((s: unknown) => s);
  }, 60000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw?.destroy();
  });

  it('the link writes the guardian userId and the link row together', async () => {
    await seed('s1', [guardian()]);
    await svc.linkGuardianToUser('s1', 'user-1', G1, '', ctx);
    expect((await read('STUDENT#s1'))!.guardians[0]).toMatchObject({ userId: 'user-1', hasPortalAccess: true });
    expect(await read('GUARDIAN_LINK#user-1#s1')).toMatchObject({ guardianId: G1, schoolId: SCHOOL, linkedBy: 'operator-1' });
  });

  it('a failed condition on the student rolls the link row back', async () => {
    const ghost = { studentId: 'gone', primarySchoolId: SCHOOL, guardians: [guardian()] };
    jest.spyOn(ddb, 'getItem').mockResolvedValueOnce(ghost);
    await expect(svc.linkGuardianToUser('gone', 'user-2', G1, '', ctx)).rejects.toBeDefined();
    expect(await read('GUARDIAN_LINK#user-2#gone')).toBeUndefined();
    expect(await read('STUDENT#gone')).toBeUndefined();
  });

  it('relinking to another user moves the row', async () => {
    await seed('s2', [guardian({ userId: 'old-user', hasPortalAccess: true })]);
    await doc.send(new PutCommand({ TableName: table, Item: { tenantId: T1, entityKey: 'GUARDIAN_LINK#old-user#s2', entityType: 'GUARDIAN_LINK' } }));
    await svc.linkGuardianToUser('s2', 'new-user', G1, '', ctx);
    expect(await read('GUARDIAN_LINK#old-user#s2')).toBeUndefined();
    expect(await read('GUARDIAN_LINK#new-user#s2')).toBeDefined();
  });

  it('removing the linked guardian removes the row in the same write', async () => {
    await seed('s3', [guardian()]);
    await svc.linkGuardianToUser('s3', 'user-3', G1, '', ctx);
    await svc.updateStudent('s3', { guardians: [] } as never, ctx);
    expect((await read('STUDENT#s3'))!.guardians).toEqual([]);
    expect(await read('GUARDIAN_LINK#user-3#s3')).toBeUndefined();
  });
});
