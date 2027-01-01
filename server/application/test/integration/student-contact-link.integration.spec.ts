/**
 * #1625 — a guardian's portal facts are written to their
 * StudentContactAssociation row in the same transaction as the student row,
 * over DynamoDB Local: both move together, and neither moves when the student
 * row changed after it was read.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { newOutboxItem } from '@app/common-utils';
import { GuardianPortalProvisioner } from '../../microservices/academics/src/students/guardian-portal-worker';
import { PROVISION_GUARDIAN_PORTAL } from '../../microservices/academics/src/students/guardian-portal-provisioning';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createContactEntity, createStudentContactEntity } from '../../microservices/academics/src/common/entities/contact.entity';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('guardian link and the student-contact association (DynamoDB Local)', () => {
  const table = uniqueTableName('student-contact-link');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = process.env.TABLE_NAME;
  let ddb: DynamoDBClientService;

  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey }, ConsistentRead: true }))).Item;
  const put = (item: unknown) => client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(item)) }));

  async function seed() {
    const guardianId = randomUUID();
    const contactId = randomUUID();
    const student = createStudentEntity(tenantId, randomUUID(), schoolId, {
      schoolId, primarySchoolId: schoolId, firstName: 'Priya', lastName: 'Adhikari', studentNumber: 'SN-1', status: 'active', version: 3,
      guardians: [{ guardianId, contactId, firstName: 'Kamala', lastName: 'Adhikari', relationship: 'mother', email: 'kamala@example.test', isPrimary: true, canPickup: true, hasPortalAccess: false, portalIntent: true }],
    } as any);
    const association = createStudentContactEntity(tenantId, student.studentId, schoolId, contactId,
      { relationship: 'mother', isPrimary: true, canPickup: true, hasPortalAccess: false, portalIntent: true } as any, { createdBy: 'seed', now: new Date().toISOString() });
    await put(student);
    await put(association);
    await put(createContactEntity(tenantId, contactId, { firstName: 'Kamala', lastName: 'Adhikari' } as any, { createdBy: 'seed', now: new Date().toISOString() }));
    return { student, guardianId, associationKey: EntityKeyBuilder.studentContact(student.studentId, contactId) };
  }

  const provisioner = (beforeAnswer: () => Promise<unknown> = async () => undefined) => new GuardianPortalProvisioner(
    ddb,
    { authorise: async () => ({ ctx: { tenantId }, client }) } as never,
    { provisionGuardianPortal: async () => { await beforeAnswer(); return { ok: true, userId: 'parent-1', reused: false, inviteSent: true }; } },
  );
  const item = (studentId: string, guardianId: string) =>
    newOutboxItem(tenantId, PROVISION_GUARDIAN_PORTAL, { studentId, guardianId, schoolId, job: { actorUserId: 'admin-1' } });

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(client as never);
    for (const level of ['log', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    process.env.TABLE_NAME = env;
    jest.restoreAllMocks();
  });

  it('links the guardian on the student and the association together', async () => {
    const { student, guardianId, associationKey } = await seed();
    await expect(provisioner().handle(item(student.studentId, guardianId))).resolves.toBe('invited');
    const row = await get(student.entityKey);
    expect(row!.guardians[0]).toMatchObject({ userId: 'parent-1', hasPortalAccess: true, linkStatus: 'invited' });
    await expect(get(associationKey)).resolves.toMatchObject({ hasPortalAccess: true, linkStatus: 'invited', portalIntent: true, updatedBy: 'admin-1' });
    await expect(get(EntityKeyBuilder.contact(row!.guardians[0].contactId))).resolves.toMatchObject({ loginUserId: 'parent-1' });
  });

  it('writes neither when the student row changed after it was read', async () => {
    const { student, guardianId, associationKey } = await seed();
    const edit = () => put({ ...student, version: 4 });
    await expect(provisioner(edit).handle(item(student.studentId, guardianId))).rejects.toThrow();
    expect((await get(student.entityKey))!.guardians[0].hasPortalAccess).toBe(false);
    await expect(get(associationKey)).resolves.toMatchObject({ hasPortalAccess: false });
  });
});
