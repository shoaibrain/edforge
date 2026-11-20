/**
 * CORE-5.B08 (GP-02, GP-03, GP-05): the PROVISION_GUARDIAN_PORTAL handler
 * against DynamoDB Local, with a real JobRunner on a signed job context and
 * identity stubbed at the invoke boundary — a new account is linked
 * (invited) with its link row, an existing one is linked, and an identity
 * 403 or 409 leaves the guardian `failed` with the code and no link row.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { newOutboxItem, signJobContext, type IdentityJobResult } from '@app/common-utils';
import { DynamoDBClientService } from '../../../microservices/academics/src/common/services/dynamodb-client.service';
import { JobRunner } from '../../../microservices/academics/src/common/services/job-runner';
import { GuardianPortalProvisioner } from '../../../microservices/academics/src/students/guardian-portal-worker';
import { PROVISION_GUARDIAN_PORTAL } from '../../../microservices/academics/src/students/guardian-portal-provisioning';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000b8';
const SCHOOL = 'c0de0000-0000-4000-8000-0000000000c8';
const G1 = '11111111-1111-4111-8111-1111111111b8';
const KEY = 'integration-job-context-key';

describe('guardian portal provisioning worker (CORE-5.B08, DynamoDB Local)', () => {
  const table = uniqueTableName('academics');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  let jobs: JobRunner;
  const read = async (key: string) => (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey: key } }))).Item;
  const seed = (studentId: string) => doc.send(new PutCommand({
    TableName: table,
    Item: {
      tenantId: T1, entityKey: `STUDENT#${studentId}`, entityType: 'STUDENT', studentId, primarySchoolId: SCHOOL, version: 1,
      guardians: [{ guardianId: G1, relationship: 'mother', firstName: 'Pat', lastName: 'Rai', email: 'pat@example.test', isPrimary: true, canPickup: true, hasPortalAccess: false, portalIntent: true }],
    },
  }));
  const item = (studentId: string) => newOutboxItem(T1, PROVISION_GUARDIAN_PORTAL, {
    studentId, guardianId: G1, schoolId: SCHOOL,
    job: signJobContext({ tenantId: T1, actorUserId: 'admin-1', scopes: ['guardian:provision'] }, KEY),
  });
  const provisioner = (result: IdentityJobResult) => new GuardianPortalProvisioner(ddb, jobs, { provisionGuardianPortal: jest.fn().mockResolvedValue(result) });

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClientForJob').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);
    jobs = new JobRunner(ddb, {
      env: { JOB_CONTEXT_KEY: KEY },
      readIdentity: async (_t, key) => (key === 'USER#admin-1' ? { globalRole: 'TenantAdmin', status: 'active' } : undefined),
    });
  }, 60000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw?.destroy();
  });

  it('a new account: linked as invited, with its link row', async () => {
    await seed('s1');
    await expect(provisioner({ ok: true, userId: 'parent-1', reused: false, inviteSent: true }).handle(item('s1'))).resolves.toBe('invited');
    expect((await read('STUDENT#s1'))!.guardians[0]).toMatchObject({ userId: 'parent-1', hasPortalAccess: true, linkStatus: 'invited' });
    expect(await read('GUARDIAN_LINK#parent-1#s1')).toMatchObject({ guardianId: G1, schoolId: SCHOOL, linkedBy: 'admin-1' });
    expect((await read('STUDENT#s1'))!.version).toBe(2);
  });

  it('an existing account: linked', async () => {
    await seed('s2');
    await expect(provisioner({ ok: true, userId: 'parent-2', reused: true, inviteSent: false }).handle(item('s2'))).resolves.toBe('linked');
    expect((await read('STUDENT#s2'))!.guardians[0].linkStatus).toBe('linked');
    expect(await read('GUARDIAN_LINK#parent-2#s2')).toBeDefined();
  });

  it.each([
    ['403', 'JOB_ACTOR_REVOKED', 403],
    ['409', 'HTTP_409', 409],
  ])('identity %s → failed:<code>, no link row', async (_s, code, status) => {
    const id = `s-${status}`;
    await seed(id);
    await expect(provisioner({ ok: false, code, status, retryable: false }).handle(item(id))).resolves.toBe('failed');
    const g = (await read(`STUDENT#${id}`))!.guardians[0];
    expect(g).toMatchObject({ linkStatus: 'failed', linkFailureCode: code, hasPortalAccess: false });
    expect(g.userId).toBeUndefined();
  });

  it('a revoked actor is refused before identity is asked', async () => {
    await seed('s3');
    const revoked = new JobRunner(ddb, { env: { JOB_CONTEXT_KEY: KEY }, readIdentity: async () => undefined });
    const identity = { provisionGuardianPortal: jest.fn() };
    await expect(new GuardianPortalProvisioner(ddb, revoked, identity).handle(item('s3'))).resolves.toBe('failed');
    expect(identity.provisionGuardianPortal).not.toHaveBeenCalled();
    expect((await read('STUDENT#s3'))!.guardians[0].linkFailureCode).toBe('JOB_ACTOR_REVOKED');
  });
});
