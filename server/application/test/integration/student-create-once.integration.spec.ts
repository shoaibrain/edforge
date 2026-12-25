/** The same "add student" request twice (a double tap, a resend) makes one student. DynamoDB Local. */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { StudentsService } from '../../microservices/academics/src/students/students.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('POST /students sent twice', () => {
  const table = uniqueTableName('student-create-once');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const ctx = { tenantId, userId: 'office-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
  let svc: StudentsService;
  let numbers = 0;
  const dto = (firstName: string) => ({ schoolId, firstName, lastName: 'Sample', dateOfBirth: '2015-02-03', gender: 'female', currentGradeLevel: '5', enrollmentDate: '2026-04-14' }) as any;
  const students = async () => (await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'STUDENT#' }, ConsistentRead: true,
  }))).Items!;

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    svc = new (StudentsService as any)(
      ddb, { publishStudentCreated: jest.fn().mockResolvedValue(undefined) }, { getSchool: async () => ({ schoolCode: 'ALD' }) },
      { generateStudentUniqueId: async () => `ALD-${++numbers}` }, { resolveScope: async () => ({ type: 'school', role: 'TenantAdmin' }) }, {}, {}, {}, {},
    );
  }, 60_000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
  });

  it('answers a resend with the first student', async () => {
    const first = await svc.createStudentOnce(dto('Asha'), ctx);
    const second = await svc.createStudentOnce(dto('Asha'), ctx);
    expect(second.studentId).toBe(first.studentId);
    expect(await students()).toHaveLength(1);
  });

  it('makes one student from two taps that arrive together', async () => {
    const results = await Promise.allSettled([svc.createStudentOnce(dto('Bina'), ctx), svc.createStudentOnce(dto('Bina'), ctx)]);
    const made = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value.studentId] : []));
    expect(made.length).toBeGreaterThan(0);
    expect(new Set(made).size).toBe(1);
    expect(await students()).toHaveLength(2);
  });

  it('still adds a twin, and the same details from another person', async () => {
    await svc.createStudentOnce(dto('Chandra'), ctx);
    await svc.createStudentOnce(dto('Chandani'), ctx);
    await svc.createStudentOnce(dto('Chandani'), { ...ctx, userId: 'office-2' });
    expect(await students()).toHaveLength(5);
  });

  it('adds the student again when the first one has been removed', async () => {
    const first = await svc.createStudentOnce(dto('Dipa'), ctx);
    const row = (await students()).find((s) => s.studentId === first.studentId)!;
    await client.send(new (require('@aws-sdk/lib-dynamodb').PutCommand)({ TableName: table, Item: { ...row, status: 'inactive' } }));
    const again = await svc.createStudentOnce(dto('Dipa'), ctx);
    expect(again.studentId).not.toBe(first.studentId);
    expect((await svc.createStudentOnce(dto('Dipa'), ctx)).studentId).toBe(again.studentId);
  });
});
