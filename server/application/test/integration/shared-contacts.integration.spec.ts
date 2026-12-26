/**
 * ACAD-6.B02 (#1261.2, ADR-09): shared guardians over DynamoDB Local.
 * Linking two siblings' guardian rows writes one contact id on both with one
 * audit row; a third sibling joins the same contact; one edit then reaches
 * every linked row (and only the person's own fields), and the guardian
 * directory lists the person once. A row that moved meanwhile fails the
 * whole transaction.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { SharedContactsService } from '../../microservices/academics/src/students/shared-contacts';
import { GuardianDirectoryService } from '../../microservices/academics/src/students/guardian-directory';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('shared guardians (DynamoDB Local, ACAD-6.B02)', () => {
  const table = uniqueTableName('shared-contacts');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'fixture-principal', email: 'principal', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1 };
  const kids = [randomUUID(), randomUUID(), randomUUID()];
  const mother = kids.map(() => randomUUID());
  const father = kids.map(() => randomUUID());
  let contacts: SharedContactsService;
  let directory: GuardianDirectoryService;

  const get = async (studentId: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: EntityKeyBuilder.student(studentId) } }))).Item!;
  const audits = async () => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#ACAD#' },
  }))).Items ?? []).map((a) => a.action).sort();

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSharedContacts: 'on' } });
    for (const level of ['log', 'debug'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const rows = kids.map((id, i) => createStudentEntity(tenantId, id, schoolId, {
      schoolId, primarySchoolId: schoolId, firstName: ['Asha', 'Bina', 'Chandra'][i], lastName: 'Rai', studentNumber: id.slice(0, 6), status: 'active', currentGradeLevel: String(3 + i),
      dateOfBirth: '2015-01-01', gender: 'F', ...meta,
      guardians: [
        { guardianId: father[i], relationship: 'father', firstName: 'Hari', lastName: 'Rai', isPrimary: false, hasPortalAccess: false, canPickup: true },
        { guardianId: mother[i], relationship: 'mother', firstName: 'Sita', lastName: 'Rai', phone: `98000000${i}0`, isPrimary: true, hasPortalAccess: false, canPickup: i !== 1 },
      ],
    } as any));
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(client);
    const dataScope: any = { resolveScope: async () => ({ type: 'school', role: 'Principal' }) };
    directory = new GuardianDirectoryService(ddb, dataScope);
    contacts = new SharedContactsService(ddb, new (require('../../microservices/academics/src/students/contacts/contacts.service').ContactsService)(ddb, dataScope, new AcademicAuditService(ddb), directory));
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.restoreAllMocks();
  });

  let contactUniqueId: string;

  it('links two siblings\' mothers as one person with one audit row', async () => {
    const res = await contacts.link(schoolId, { members: [{ studentId: kids[0], guardianId: mother[0] }, { studentId: kids[1], guardianId: mother[1] }] }, ctx);
    contactUniqueId = res.contactUniqueId;
    expect(res).toMatchObject({ updated: 2, firstName: 'Sita', members: [{ studentId: kids[0] }, { studentId: kids[1] }] });
    expect((await get(kids[0])).guardians[1]).toMatchObject({ guardianId: mother[0], contactUniqueId });
    expect((await get(kids[1])).guardians[1]).toMatchObject({ contactUniqueId });
    expect((await get(kids[0])).guardians[0].contactUniqueId).toBeUndefined();
    expect((await get(kids[0])).version).toBe(2);
    expect(await audits()).toEqual(['CONTACT_LINKED']);
  });

  it('a third sibling joins the same contact; relinking the linked rows writes nothing', async () => {
    const res = await contacts.link(schoolId, { members: [{ studentId: kids[0], guardianId: mother[0] }, { studentId: kids[2], guardianId: mother[2] }] }, ctx);
    expect(res).toMatchObject({ contactUniqueId, updated: 1 });
    expect(res.members.map((m) => m.studentId).sort()).toEqual([...kids].sort());
    const again = await contacts.link(schoolId, { members: [{ studentId: kids[1], guardianId: mother[1] }, { studentId: kids[2], guardianId: mother[2] }] }, ctx);
    expect(again.updated).toBe(0);
    expect(await audits()).toEqual(['CONTACT_LINKED', 'CONTACT_LINKED']);
  });

  it('one edit reaches every linked row and leaves per-child fields alone', async () => {
    const res = await contacts.update(schoolId, contactUniqueId, { phone: '9811111111', alternatePhone: '014222333', lastName: 'Rai Thapa' }, ctx);
    expect(res).toMatchObject({ updated: 3, lastName: 'Rai Thapa' });
    for (const [i, id] of kids.entries()) {
      const g = (await get(id)).guardians[1];
      expect(g).toMatchObject({ phone: '9811111111', alternatePhone: '014222333', lastName: 'Rai Thapa', relationship: 'mother', isPrimary: true, canPickup: i !== 1 });
      expect((await get(id)).guardians[0]).toMatchObject({ firstName: 'Hari', lastName: 'Rai' });
    }
    await contacts.update(schoolId, contactUniqueId, { alternatePhone: null }, ctx);
    expect((await get(kids[2])).guardians[1].alternatePhone).toBeUndefined();
    expect(await audits()).toEqual(['CONTACT_LINKED', 'CONTACT_LINKED', 'CONTACT_UPDATED', 'CONTACT_UPDATED']);
  });

  it('the guardian directory lists the shared mother once, with her three children', async () => {
    const page = await directory.list(schoolId, { search: 'Thapa' } as any, ctx);
    expect(page.items).toHaveLength(1);
    expect(page.items[0].students.map((s) => s.studentId).sort()).toEqual([...kids].sort());
  });

  it('a row that moved meanwhile fails the whole edit and nothing changes', async () => {
    const svc = (contacts as any).contacts;
    const realRows = svc.linkedRows.bind(svc);
    jest.spyOn(svc, 'linkedRows').mockImplementationOnce((...a: unknown[]) => realRows(...a)).mockImplementationOnce(async (...args: unknown[]) => {
      const rows = await realRows(...args);
      await client.send(new UpdateCommand({
        TableName: table, Key: { tenantId, entityKey: EntityKeyBuilder.student(kids[1]) },
        UpdateExpression: 'SET #v = #v + :one', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':one': 1 },
      }));
      return rows;
    });
    await expect(contacts.update(schoolId, contactUniqueId, { phone: '9822222222' }, ctx)).rejects.toMatchObject({ response: { code: 'STUDENT_CHANGED' } });
    for (const id of kids) expect((await get(id)).guardians[1].phone).toBe('9811111111');
  });
});
