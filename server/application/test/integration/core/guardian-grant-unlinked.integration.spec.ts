/**
 * CORE-5.B15 (LC-14): signed GuardianUnlinked events through identity's
 * consumer against DynamoDB Local — two children at the school, one
 * unlinked → still Parent; both unlinked → the grant is gone. A forged
 * event changes nothing.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { signDetail } from '@app/common-utils';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import { RoleSyncService } from '../../../microservices/identity/src/roles/role-sync.service';
import { GuardianUnlinkedConsumer } from '../../../microservices/identity/src/jobs/guardian-unlinked.consumer';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000d5';
const SCHOOL = 'c0de0000-0000-4000-8000-0000000000e5';
const U = 'parent-1';
const KEY = 'integration-job-key';
const admin = { tenantId: T1, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: '' } as never;

describe('guardian grant ends with the link (CORE-5.B15, DynamoDB Local)', () => {
  const table = uniqueTableName('identity');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  let roleSync: RoleSyncService;
  let consumer: GuardianUnlinkedConsumer;
  const row = async () => (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey: `USER#${U}#ROLE#${SCHOOL}` } }))).Item;
  const event = (studentId: string, remaining: number) => ({
    source: 'edforge.academics-service',
    'detail-type': 'GuardianUnlinked',
    detail: signDetail({ eventType: 'GuardianUnlinked', timestamp: new Date(Date.now() + 1000).toISOString(), tenantId: T1, schoolId: SCHOOL, userId: U, studentId, remainingLinkedStudentsAtSchool: remaining }, KEY),
  });

  beforeAll(async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { grantsWrite: 'on' } });
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    roleSync = new RoleSyncService(ddb);
    consumer = new GuardianUnlinkedConsumer(async () => ({ get: () => roleSync }) as never, { JOB_CONTEXT_KEY: KEY });
  }, 60000);

  afterAll(async () => {
    delete process.env.CORE_FLAGS_JSON;
    await deleteCoreTable(raw, table);
    raw?.destroy();
  });

  it('two children: one unlinked → still Parent; both → the grant is gone', async () => {
    await roleSync.assignSchoolRole(U, SCHOOL, 'Parent', admin, 'child-1');
    await roleSync.assignSchoolRole(U, SCHOOL, 'Parent', admin, 'child-2');
    await expect(consumer.handle(event('child-1', 1))).resolves.toBe('kept');
    expect(await row()).toMatchObject({ isActive: true, role: 'Parent' });
    await expect(consumer.handle(event('child-2', 0))).resolves.toBe('removed');
    expect((await row())!.isActive).toBe(false);
  });

  it('a forged event changes nothing', async () => {
    await roleSync.assignSchoolRole(U, SCHOOL, 'Parent', admin, 'child-3');
    const forged = event('child-3', 0);
    (forged.detail as Record<string, unknown>).signature = '00'.repeat(32);
    await expect(consumer.handle(forged)).resolves.toBe('refused');
    expect(await row()).toMatchObject({ isActive: true, role: 'Parent' });
  });
});
