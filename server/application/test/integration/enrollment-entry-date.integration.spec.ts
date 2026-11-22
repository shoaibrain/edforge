/**
 * Wave 1 QA triage 3.AK3, over DynamoDB Local: an enrollment whose entry date
 * falls outside the academic year is refused on its own, for a student with
 * no enrollment, and nothing is written. A student who already has the year's
 * association meets the duplicate check first, which is what the A1 suite saw.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { createEnrollmentSchema } from '@aibrains/shared-types';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('enrollment entry date within the academic year (DynamoDB Local, triage 3.AK3)', () => {
  const table = uniqueTableName('entry-date');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const yearId = randomUUID();
  const year = { yearId, schoolId, startDate: '2026-04-14', endDate: '2027-03-31', status: 'active' };
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME };
  const ctx = { tenantId, userId: 'fixture-principal', email: 'principal', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1 };
  let svc: EnrollmentService;

  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } }))).Item;
  const audits = async () => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#' },
  }))).Items ?? []);
  const newStudent = async () => {
    const s = createStudentEntity(tenantId, randomUUID(), schoolId, {
      schoolId, primarySchoolId: schoolId, firstName: 'Noor', lastName: 'Haddad', studentNumber: 'SN', status: 'pending', currentGradeLevel: '5', dateOfBirth: '2015-01-01', gender: 'F', ...meta,
    } as any);
    await client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(s)) }));
    return s.studentId;
  };
  const body = (studentId: string, enrollmentDate: string) => createEnrollmentSchema.parse({
    studentId, schoolId, academicYearId: yearId, gradeLevel: '5', enrollmentDate, enrollmentType: 'new',
  });

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const identity: any = { getAcademicYears: async () => [year] };
    const dataScope: any = { resolveScope: async () => ({ type: 'school' }), isStudentInScope: () => true };
    const events: any = new Proxy({}, { get: () => async () => undefined });
    svc = new EnrollmentService(ddb, identity, dataScope, events, {} as never, new AcademicAuditService(ddb));
    svc.financeWebhooks = { send: jest.fn() } as never;
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (env.TABLE_NAME === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = env.TABLE_NAME;
    jest.restoreAllMocks();
  });

  it.each([
    ['before the year starts', '2000-01-01'],
    ['the day before the first day', '2026-04-13'],
    ['the day after the last day', '2027-04-01'],
  ])('a student with no enrollment, entry date %s: refused with the date-range error, nothing written', async (_label, date) => {
    const studentId = await newStudent();
    const before = await audits();
    const err = await svc.createEnrollment(body(studentId, date), ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).message).toBe(`Entry date ${date} is outside the academic year range (2026-04-14 to 2027-03-31)`);
    expect(await get(EntityKeyBuilder.enrollment(schoolId, yearId, studentId))).toBeUndefined();
    expect(await get(EntityKeyBuilder.student(studentId))).toMatchObject({ status: 'pending', currentGradeLevel: '5' });
    expect(await audits()).toHaveLength(before.length);
  });

  it.each([['the first day', '2026-04-14'], ['the last day', '2027-03-31']])('an entry date on %s is accepted (the bounds are inclusive)', async (_label, date) => {
    const studentId = await newStudent();
    await expect(svc.createEnrollment(body(studentId, date), ctx)).resolves.toMatchObject({ status: 'enrolled' });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, yearId, studentId))).toMatchObject({ status: 'enrolled', entryDate: date });
    expect(await get(EntityKeyBuilder.student(studentId))).toMatchObject({ status: 'active' });
  });

  it('a student already enrolled for the year meets the duplicate check before the date check (the A1 3.AK3 response)', async () => {
    const studentId = await newStudent();
    await svc.createEnrollment(body(studentId, '2026-05-01'), ctx);
    const err = await svc.createEnrollment(body(studentId, '2000-01-01'), ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).message).toBe('Student already enrolled in this school for this academic year');
    expect(await get(EntityKeyBuilder.enrollment(schoolId, yearId, studentId))).toMatchObject({ entryDate: '2026-05-01' });
  });
});
