/**
 * CORE-11.B01 (LC-13, LC-14; POL-05) against DynamoDB Local: a signed
 * PortalAccessChanged event moves a guardian's grant from the old school to
 * the new one; when the window closes on a student still gone, the guardian
 * links end in one write (link rows deleted, `userId` cleared) and an
 * access-change item per portal user is queued; a student who came back
 * keeps everything.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { signDetail } from '@app/common-utils';
import { DynamoDBClientService as IdentityDdb } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { RoleSyncService } from '../../../microservices/identity/src/roles/role-sync.service';
import { PortalAccessChangedConsumer } from '../../../microservices/identity/src/jobs/portal-access-changed.consumer';
import { DynamoDBClientService as AcademicsDdb } from '../../../microservices/academics/src/common/services/dynamodb-client.service';
import { accessExpiryItem, AccessExpiryHandler, PORTAL_ACCESS_CHANGED } from '../../../microservices/academics/src/students/portal-access-lifecycle';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000f1';
const OLD = 'c0de0000-0000-4000-8000-0000000000f2';
const NEW = 'c0de0000-0000-4000-8000-0000000000f3';
const U = 'parent-1';
const KEY = 'integration-job-key';
const admin = { tenantId: T1, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: '' } as never;

describe('portal access follows the student (CORE-11.B01, DynamoDB Local)', () => {
  const identityTable = uniqueTableName('identity');
  const academicsTable = uniqueTableName('academics');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let roleSync: RoleSyncService;
  let consumer: PortalAccessChangedConsumer;
  let expiry: AccessExpiryHandler;

  const get = async (table: string, entityKey: string) => (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey } }))).Item;
  const put = (table: string, item: Record<string, unknown>) => doc.send(new PutCommand({ TableName: table, Item: { tenantId: T1, ...item } }));
  const event = (detail: Record<string, unknown>) => ({
    source: 'edforge.academics-service',
    'detail-type': 'PortalAccessChanged',
    detail: signDetail({ eventType: 'PortalAccessChanged', timestamp: new Date(Date.now() + 1000).toISOString(), tenantId: T1, userId: U, role: 'Parent', remainingLinkedStudentsAtFromSchool: 0, ...detail }, KEY),
  });
  const seedStudent = (studentId: string, schoolId: string) => Promise.all([
    put(academicsTable, {
      entityKey: `STUDENT#${studentId}`, entityType: 'STUDENT', studentId, firstName: 'A', lastName: 'B', primarySchoolId: schoolId,
      currentGradeLevel: '5', status: 'withdrawn', version: 2, isActive: true, portalUserId: `login-${studentId}`,
      guardians: [{ guardianId: 'g1', userId: U, linkStatus: 'linked', relationship: 'mother', firstName: 'G', lastName: 'One', isPrimary: true, canPickup: true, hasPortalAccess: true }],
    }),
    put(academicsTable, { entityKey: `GUARDIAN_LINK#${U}#${studentId}`, entityType: 'GUARDIAN_LINK', userId: U, studentId, guardianId: 'g1', schoolId }),
  ]);
  const seedEnrollment = (studentId: string, status: string) => put(academicsTable, {
    entityKey: `ENROLLMENT#${OLD}#ay-1#${studentId}`, entityType: 'ENROLLMENT', studentId, schoolId: OLD, academicYearId: 'ay-1', status,
    gsi2pk: studentId, gsi2sk: 'ENROLLMENT#ay-1',
  });
  const outbox = async () => ((await doc.send(new QueryCommand({
    TableName: academicsTable, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': T1, ':p': 'OUTBOX#' },
  }))).Items ?? []).filter((i) => i.kind === PORTAL_ACCESS_CHANGED);

  beforeAll(async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { grantsWrite: 'on' } });
    raw = localDynamoDB();
    await Promise.all([createCoreTable(raw, identityTable), createCoreTable(raw, academicsTable)]);
    doc = documentClient(raw);

    process.env.TABLE_NAME = identityTable;
    const identityDdb = new IdentityDdb();
    jest.spyOn(identityDdb, 'getClient').mockResolvedValue(doc);
    roleSync = new RoleSyncService(identityDdb);
    consumer = new PortalAccessChangedConsumer(async () => ({ get: () => roleSync }) as never, { JOB_CONTEXT_KEY: KEY });

    process.env.TABLE_NAME = academicsTable;
    const academicsDdb = new AcademicsDdb();
    jest.spyOn(academicsDdb, 'getSystemClient').mockReturnValue(doc);
    jest.spyOn(academicsDdb, 'getTableName').mockReturnValue(academicsTable);
    expiry = new AccessExpiryHandler(academicsDdb);
  }, 60000);

  afterAll(async () => {
    delete process.env.CORE_FLAGS_JSON;
    await Promise.all([deleteCoreTable(raw, identityTable), deleteCoreTable(raw, academicsTable)]);
    raw?.destroy();
  });

  it('a transfer event grants Parent at the new school and ends it at the old one', async () => {
    await roleSync.assignSchoolRole(U, OLD, 'Parent', admin, 'child-1');
    await expect(consumer.handle(event({ studentId: 'child-1', fromSchoolId: OLD, toSchoolId: NEW }))).resolves.toEqual({ granted: true, ended: 'removed' });
    expect(await get(identityTable, `USER#${U}#ROLE#${NEW}`)).toMatchObject({ isActive: true, role: 'Parent' });
    expect((await get(identityTable, `USER#${U}#ROLE#${OLD}`))!.isActive).toBe(false);
  });

  it('the window closes on a student still gone: links end in one write and an access change is queued per user', async () => {
    await seedStudent('child-2', OLD);
    await seedEnrollment('child-2', 'withdrawn');
    await expect(expiry.handle(accessExpiryItem(T1, { studentId: 'child-2', schoolId: OLD, reason: 'withdrawn' }, '2026-01-01'))).resolves.toBe('ended');
    expect(await get(academicsTable, `GUARDIAN_LINK#${U}#child-2`)).toBeUndefined();
    const student = await get(academicsTable, 'STUDENT#child-2');
    expect(student!.guardians[0]).toMatchObject({ hasPortalAccess: false });
    expect(student!.guardians[0].userId).toBeUndefined();
    expect(student!.version).toBe(3);
    expect((await outbox()).map((i) => [i.payload.userId, i.payload.role]).sort()).toEqual([[U, 'Parent'], ['login-child-2', 'Student']].sort());
  });

  it('a student who came back keeps the links', async () => {
    await seedStudent('child-3', OLD);
    await seedEnrollment('child-3', 'enrolled');
    await expect(expiry.handle(accessExpiryItem(T1, { studentId: 'child-3', schoolId: OLD, reason: 'withdrawn' }, '2026-01-01'))).resolves.toBe('still-enrolled');
    expect(await get(academicsTable, `GUARDIAN_LINK#${U}#child-3`)).toBeDefined();
  });
});
