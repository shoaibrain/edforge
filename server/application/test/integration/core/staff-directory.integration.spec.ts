/**
 * CORE-7.B06 (UX-11): a school's staff directory against DynamoDB Local,
 * through the real staff and assignment services. A staff member whose
 * primary school is elsewhere but who holds an active assignment here is
 * listed; one whose assignment here ended is not; an archived record is
 * not; the employment-status and department filters apply.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { RoleSyncService } from '../../../microservices/identity/src/roles/role-sync.service';
import { StaffService } from '../../../microservices/identity/src/staff/staff.service';
import { StaffAssignmentService } from '../../../microservices/identity/src/staff/staff-assignment.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000f8';
const HERE = 'c0de0000-0000-4000-8000-0000000000b1';
const ELSEWHERE = 'c0de0000-0000-4000-8000-0000000000b2';
const ctx = { tenantId: T1, userId: 'admin-operator', email: '', globalRole: 'TenantAdmin', jwtToken: 'jwt' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

describe('school staff directory (CORE-7.B06, DynamoDB Local)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let staff: StaffService;
  let assignments: StaffAssignmentService;
  const create = (n: number, last: string, schoolId: string) => staff.createStaff({
    staffUniqueId: `EMP-${n}`, firstName: 'A', lastSurname: last, email: `staff${n}@example.test`, primarySchoolId: schoolId,
    role: 'teacher', employmentType: 'full_time', hireDate: '2026-04-01',
  } as never, ctx);

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    const roleSync = new RoleSyncService(ddb);
    assignments = new StaffAssignmentService(ddb, noop as never, roleSync, noop as never);
    staff = new StaffService(ddb, noop as never, noop as never, assignments, roleSync, noop as never);
  }, 60000);

  afterAll(async () => deleteCoreTable(raw, table));

  it('lists primary and assigned staff, not ended assignments or archived records; filters apply', async () => {
    const primary = await create(1, 'Adhikari', HERE);
    const assigned = await create(2, 'Rai', ELSEWHERE);
    const endedHere = await create(3, 'Shrestha', ELSEWHERE);
    const archived = await create(4, 'Basnet', HERE);
    await assignments.createAssignment(assigned.staffId, { schoolId: HERE, role: 'counselor', isPrimary: false, beginDate: '2026-05-01' } as never, ctx);
    const ended = await assignments.createAssignment(endedHere.staffId, { schoolId: HERE, role: 'teacher', isPrimary: false, beginDate: '2026-05-01' } as never, ctx);
    await assignments.endAssignment(endedHere.staffId, ended.assignmentId, '2026-06-01', ctx);
    await doc.send(new UpdateCommand({
      TableName: table, Key: { tenantId: T1, entityKey: `STAFF#${archived.staffId}` },
      UpdateExpression: 'SET employmentStatus = :e, archivedAt = :a', ExpressionAttributeValues: { ':e': 'resigned', ':a': '2026-11-01T00:00:00.000Z' },
    }));

    const all = await staff.listStaffBySchool(HERE, ctx, { limit: 20 } as never);
    expect(all.items.map((s) => s.staffId)).toEqual([primary.staffId, assigned.staffId]);
    const counselors = await staff.listStaffBySchool(HERE, ctx, { role: 'counselor', limit: 20 } as never);
    expect(counselors.items.map((s) => s.staffId)).toEqual([assigned.staffId]);
    const terminated = await staff.listStaffBySchool(HERE, ctx, { employmentStatus: 'terminated', limit: 20 } as never);
    expect(terminated.items).toEqual([]);
  });
});
