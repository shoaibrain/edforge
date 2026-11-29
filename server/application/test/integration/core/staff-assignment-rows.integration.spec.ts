/**
 * CORE-13.B03 (DATA-06) against DynamoDB Local: creating and ending
 * STAFF_ASSIGNMENT rows rewrites the staff row's embedded list from them.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { RoleSyncService } from '../../../microservices/identity/src/roles/role-sync.service';
import { StaffAssignmentService } from '../../../microservices/identity/src/staff/staff-assignment.service';
import { StaffService } from '../../../microservices/identity/src/staff/staff.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000d9';
const admin = { tenantId: T1, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: '' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

describe('assignment rows are the source (CORE-13.B03, DynamoDB Local)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let assignments: StaffAssignmentService;
  let staffService: StaffService;
  let ddb: DynamoDBClientService;
  const embedded = async () => (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey: 'STAFF#s1' } }))).Item!.schoolAssignments;

  beforeAll(async () => {
    process.env.CORE_FLAGS_JSON = '{}';
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    // transactWrite builds its own task-role client; route it to DynamoDB Local too.
    jest.spyOn(ddb, 'transactWrite').mockImplementation(async (_client, items) => {
      await doc.send(new TransactWriteCommand({ TransactItems: items }));
    });
    assignments = new StaffAssignmentService(ddb, noop as never, new RoleSyncService(ddb), { emit: jest.fn() } as never);
    staffService = new StaffService(ddb, noop as never, noop as never, assignments, new RoleSyncService(ddb), noop as never);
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

  const newStaff = (n: number) => ({
    staffUniqueId: `EMP-P1-${n}`, firstName: 'C', lastSurname: `D${n}`, email: `p1-${n}@example.test`, primarySchoolId: 'A',
    role: 'teacher', employmentType: 'full_time', hireDate: '2026-04-01',
  }) as never;
  const rowsOf = async (staffId: string) => (await doc.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :k)',
    ExpressionAttributeValues: { ':t': T1, ':k': `STAFF#${staffId}` },
  }))).Items ?? [];

  it('#1592 — POST /staff commits the staff row, its primary assignment and the marker together', async () => {
    const created = await staffService.createStaff(newStaff(1), admin);
    const rows = await rowsOf(created.staffId);
    expect(rows.map((r) => r.entityType).sort()).toEqual(['STAFF', 'STAFF_ASSIGNMENT', 'STAFF_PRIMARY_ASSIGNMENT']);
    expect(rows.find((r) => r.entityType === 'STAFF_ASSIGNMENT')).toMatchObject({ schoolId: 'A', isPrimary: true, assignmentStatus: 'active' });
    expect((await assignments.listAssignmentsForStaff(created.staffId, admin)).items).toHaveLength(1);
  });

  it('#1592 — a refused write leaves neither the staff row nor an assignment', async () => {
    jest.spyOn(ddb, 'transactWrite').mockRejectedValueOnce(Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }));
    await expect(staffService.createStaff(newStaff(2), admin)).rejects.toThrow('throttled');
    const all = (await doc.send(new QueryCommand({
      TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :k)', FilterExpression: 'staffUniqueId = :u OR staffName = :n',
      ExpressionAttributeValues: { ':t': T1, ':k': 'STAFF#', ':u': 'EMP-P1-2', ':n': 'C D2' },
    }))).Items ?? [];
    expect(all).toHaveLength(0);
  });
});
