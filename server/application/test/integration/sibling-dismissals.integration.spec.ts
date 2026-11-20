/**
 * ACAD-6.B05 (#1261.5): dismissed sibling suggestions over DynamoDB Local.
 * A dismissal is stored once under the Families tab's key with who and when;
 * a second dismissal of the same suggestion keeps the first; the list is the
 * school's only, newest first.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { SiblingDismissalsService } from '../../microservices/academics/src/families/sibling-dismissals';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('sibling dismissals (DynamoDB Local, ACAD-6.B05)', () => {
  const table = uniqueTableName('sibling-dismissals');
  const tenantId = randomUUID();
  const [schoolId, otherSchool] = [randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME };
  const ctx = (userId: string) => ({ tenantId, userId, jwtToken: 'jwt', role: 'User' }) as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1 };
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  const [x, y] = [randomUUID(), randomUUID()];
  let svc: SiblingDismissalsService;

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const student = (id: string, school: string) => createStudentEntity(tenantId, id, school, {
      schoolId: school, primarySchoolId: school, firstName: 'K', lastName: 'Rai', studentNumber: id.slice(0, 6), status: 'active', currentGradeLevel: '2', dateOfBirth: '2016-01-01', gender: 'F', ...meta,
    } as any);
    const rows = [student(a, schoolId), student(b, schoolId), student(c, schoolId), student(x, otherSchool), student(y, otherSchool)];
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    svc = new SiblingDismissalsService(ddb);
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

  it('stores a dismissal once; a repeat by someone else keeps the first; the list is the school\'s, newest first', async () => {
    const first = await svc.dismiss(schoolId, { studentIds: [b, a] }, ctx('office-1'));
    expect(first.key).toBe([a, b].sort().join(','));
    const again = await svc.dismiss(schoolId, { studentIds: [a, b] }, ctx('office-2'));
    expect(again).toEqual(first);
    await new Promise((r) => setTimeout(r, 5));
    const second = await svc.dismiss(schoolId, { studentIds: [a, b, c] }, ctx('office-2'));
    await svc.dismiss(otherSchool, { studentIds: [x, y] }, ctx('office-9'));
    const list = await svc.list(schoolId, ctx('office-1'));
    expect(list.total).toBe(2);
    expect(list.items.map((i) => [i.key, i.dismissedBy])).toEqual([[second.key, 'office-2'], [first.key, 'office-1']]);
  });

  it('a student of another school is refused and nothing is stored', async () => {
    await expect(svc.dismiss(schoolId, { studentIds: [a, x] }, ctx('office-1'))).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_FOUND', meta: { studentIds: [x] } } });
    expect((await svc.list(schoolId, ctx('office-1'))).total).toBe(2);
  });
});
