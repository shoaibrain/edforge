/**
 * ACAD-5.B07 (#1258.5, POL-A6 recommended default): test records over
 * DynamoDB Local. Marking writes the marker on the student and on each of
 * their associations with one audit row; the school's enrolled counts
 * (CORE-12.B01) then leave the student out; a new association for a marked
 * student carries the marker; unmarking restores the count and works with
 * the flag off; marking with the flag off is refused.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand, PutCommand, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { StudentsService } from '../../microservices/academics/src/students/students.service';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { readYearEnrollments, summariseEnrollments } from '../../microservices/academics/src/enrollment/enrollment-counts';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('test records (DynamoDB Local, ACAD-5.B07)', () => {
  const table = uniqueTableName('test-record');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const [lastYear, thisYear, nextYear] = [randomUUID(), randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'fixture-principal', email: 'principal', jwtToken: 'jwt', role: 'User' } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1 };
  const testId = randomUUID();
  const realId = randomUUID();
  let ddb: DynamoDBClientService;
  let students: StudentsService;
  let enrollments: EnrollmentService;

  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } }))).Item;
  const enrolledThisYear = async () => summariseEnrollments(await readYearEnrollments(ddb, client, tenantId, schoolId, thisYear)).totalEnrolled;
  const setMode = (mode: string) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTestRecords: mode } }); };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const student = (id: string, first: string) => createStudentEntity(tenantId, id, schoolId, {
      schoolId, primarySchoolId: schoolId, firstName: first, lastName: 'Acceptance', studentNumber: id.slice(0, 6), status: 'active', currentGradeLevel: '5', dateOfBirth: '2015-01-01', gender: 'F', ...meta,
    } as any);
    const rows = [
      student(testId, 'Zz Costredesign'), student(realId, 'Asha'),
      createEnrollmentEntity(tenantId, randomUUID(), testId, schoolId, lastYear, { gradeLevel: '4', status: 'graduated', entryDate: '2025-04-14', ...meta } as any),
      createEnrollmentEntity(tenantId, randomUUID(), testId, schoolId, thisYear, { gradeLevel: '5', status: 'enrolled', entryDate: '2026-04-14', ...meta } as any),
      createEnrollmentEntity(tenantId, randomUUID(), realId, schoolId, thisYear, { gradeLevel: '5', status: 'enrolled', entryDate: '2026-04-14', ...meta } as any),
    ];
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const dataScope: any = { resolveScope: async () => ({ type: 'school' }), isStudentInScope: () => true };
    const audit = new AcademicAuditService(ddb);
    const identity: any = { getAcademicYears: async () => [{ yearId: nextYear, status: 'active', startDate: '2027-04-14', endDate: '2028-04-13' }] };
    const events: any = new Proxy({}, { get: () => async () => undefined });
    enrollments = new EnrollmentService(ddb, identity, dataScope, events, {} as never, audit);
    enrollments.financeWebhooks = { send: jest.fn() } as never;
    students = new (StudentsService as any)(ddb, events, {}, {}, dataScope, enrollments, {}, {}, {}, audit);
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

  it('off: marking is refused and the count is unchanged', async () => {
    setMode('off');
    expect(await enrolledThisYear()).toBe(2);
    await expect(students.setTestRecord(testId, { schoolId, isTestRecord: true }, ctx)).rejects.toMatchObject({ response: { code: 'TEST_RECORDS_DISABLED' } });
  });

  it('on: the student and both associations are marked with one audit row, and the count leaves them out', async () => {
    setMode('enforce');
    const res = await students.setTestRecord(testId, { schoolId, isTestRecord: true, reason: 'Acceptance-test record' }, ctx);
    expect(res.isTestRecord).toBe(true);
    expect(await get(EntityKeyBuilder.student(testId))).toMatchObject({ isTestRecord: true, version: 2 });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, lastYear, testId))).toMatchObject({ isTestRecord: true });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, thisYear, testId))).toMatchObject({ isTestRecord: true });
    expect((await get(EntityKeyBuilder.enrollment(schoolId, thisYear, realId)))!.isTestRecord).toBeUndefined();
    expect(await enrolledThisYear()).toBe(1);
    const audits = ((await client.send(new QueryCommand({
      TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#ACAD#' },
    }))).Items ?? []).filter((a) => a.target.id === testId);
    expect(audits.map((a) => [a.action, a.reason, a.after.associations])).toEqual([['STUDENT_TEST_RECORD_MARKED', 'Acceptance-test record', 2]]);
  });

  it('a new association for a marked student carries the marker', async () => {
    setMode('enforce');
    await enrollments.createEnrollment({ studentId: testId, schoolId, academicYearId: nextYear, gradeLevel: '6', enrollmentType: 'new', enrollmentDate: '2027-04-14' } as never, ctx);
    expect(await get(EntityKeyBuilder.enrollment(schoolId, nextYear, testId))).toMatchObject({ isTestRecord: true });
  });

  it('unmarking works with the flag off and restores the count', async () => {
    setMode('off');
    const res = await students.setTestRecord(testId, { schoolId, isTestRecord: false }, ctx);
    expect(res.isTestRecord).toBeUndefined();
    expect(await get(EntityKeyBuilder.student(testId))).toMatchObject({ version: 4 });
    expect((await get(EntityKeyBuilder.enrollment(schoolId, thisYear, testId)))!.isTestRecord).toBeUndefined();
    expect(await enrolledThisYear()).toBe(2);
  });

  it('versionCheck on: a student edited after the read is VERSION_CONFLICT and nothing is marked (ACAD-REVIEW-49)', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTestRecords: 'enforce', versionCheck: 'on' } });
    const getItem = ddb.getItem.bind(ddb);
    const spy = jest.spyOn(ddb, 'getItem').mockImplementation(async (c: any, t: string, key: string, ...rest: any[]) => {
      const item: any = await (getItem as any)(c, t, key, ...rest);
      if (key === EntityKeyBuilder.student(realId) && item) {
        await client.send(new PutCommand({ TableName: table, Item: { ...item, firstName: 'Edited', version: item.version + 1 } }));
      }
      return item;
    });
    await expect(students.setTestRecord(realId, { schoolId, isTestRecord: true }, ctx)).rejects.toMatchObject({ response: { code: 'VERSION_CONFLICT' } });
    spy.mockRestore();
    expect(await get(EntityKeyBuilder.student(realId))).toMatchObject({ firstName: 'Edited', version: 2 });
    expect((await get(EntityKeyBuilder.student(realId)))!.isTestRecord).toBeUndefined();
    expect((await get(EntityKeyBuilder.enrollment(schoolId, thisYear, realId)))!.isTestRecord).toBeUndefined();
  });

  it('versionCheck on: a mark against the current version commits and bumps it (ACAD-REVIEW-49)', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTestRecords: 'enforce', versionCheck: 'on' } });
    const res = await students.setTestRecord(realId, { schoolId, isTestRecord: true }, ctx);
    expect(res).toMatchObject({ isTestRecord: true });
    expect(await get(EntityKeyBuilder.student(realId))).toMatchObject({ isTestRecord: true, version: 3 });
    await students.setTestRecord(realId, { schoolId, isTestRecord: false }, ctx);
  });
});
