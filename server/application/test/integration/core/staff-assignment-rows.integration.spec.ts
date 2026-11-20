/**
 * CORE-13.B03 (DATA-06) against DynamoDB Local: creating and ending
 * STAFF_ASSIGNMENT rows rewrites the staff row's embedded list from them.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { RoleSyncService } from '../../../microservices/identity/src/roles/role-sync.service';
import { StaffAssignmentService } from '../../../microservices/identity/src/staff/staff-assignment.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000d9';
const admin = { tenantId: T1, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: '' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

describe('assignment rows are the source (CORE-13.B03, DynamoDB Local)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let assignments: StaffAssignmentService;
  const embedded = async () => (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey: 'STAFF#s1' } }))).Item!.schoolAssignments;

  beforeAll(async () => {
    process.env.CORE_FLAGS_JSON = '{}';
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
    assignments = new StaffAssignmentService(ddb, noop as never, new RoleSyncService(ddb), { emit: jest.fn() } as never);
    await doc.send(new PutCommand({ TableName: table, Item: {
      tenantId: T1, entityKey: 'STAFF#s1', entityType: 'STAFF', staffId: 's1', firstName: 'A', lastSurname: 'B',
      employmentStatus: 'active', status: 'active', schoolAssignments: [], version: 1,
    } }));
  }, 60000);

  afterAll(async () => {
    delete process.env.CORE_FLAGS_JSON;
    await deleteCoreTable(raw, table);
    raw?.destroy();
  });

  it('create then end: the embedded list follows the rows', async () => {
    const a = await assignments.createAssignment('s1', { schoolId: 'A', role: 'teacher', isPrimary: true, beginDate: '2026-04-01' } as never, admin);
    expect(await embedded()).toEqual([expect.objectContaining({ schoolId: 'A', isPrimary: true })]);
    await assignments.endAssignment('s1', a.assignmentId, '2026-11-01', admin);
    expect(await embedded()).toEqual([expect.objectContaining({ schoolId: 'A', isPrimary: false, endDate: '2026-11-01' })]);
  });
});
