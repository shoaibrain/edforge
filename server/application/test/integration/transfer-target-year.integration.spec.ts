/**
 * #1530, over DynamoDB Local: a transfer's new StudentSchoolAssociation
 * records the destination school's own academic year for the transfer date.
 * A date in none of the destination's years, or in one that is not active, is
 * refused with nothing written: the source association stays open and the
 * student stays at the source school.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { BadRequestException, Logger } from '@nestjs/common';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('a transfer writes the destination school\'s academic year (DynamoDB Local, #1530)', () => {
  const table = uniqueTableName('transfer-year');
  const tenantId = randomUUID();
  const [fromSchool, toSchool] = [randomUUID(), randomUUID()];
  const [fromYear, toYear, toNextYear] = [randomUUID(), randomUUID(), randomUUID()];
  const yearsBySchool: Record<string, unknown[]> = {
    [fromSchool]: [{ yearId: fromYear, schoolId: fromSchool, startDate: '2026-04-01', endDate: '2027-03-31', status: 'active' }],
    [toSchool]: [
      { yearId: toYear, schoolId: toSchool, startDate: '2026-04-14', endDate: '2027-04-13', status: 'active' },
      { yearId: toNextYear, schoolId: toSchool, startDate: '2027-04-14', endDate: '2028-04-12', status: 'planned' },
    ],
  };
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME };
  const ctx = { tenantId, userId: 'fixture-principal', email: 'principal', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1 };
  let svc: EnrollmentService;

  const put = (Item: unknown) => client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(Item)) }));
  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } }))).Item;
  const audits = async () => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#' },
  }))).Items ?? []);
  const enrolled = async () => {
    const s = createStudentEntity(tenantId, randomUUID(), fromSchool, {
      schoolId: fromSchool, primarySchoolId: fromSchool, firstName: 'Asha', lastName: 'Rai', studentNumber: 'SN', status: 'active', currentGradeLevel: '5', dateOfBirth: '2015-01-01', gender: 'F', ...meta,
    } as any);
    await put(s);
    await put(createEnrollmentEntity(tenantId, randomUUID(), s.studentId, fromSchool, fromYear, { gradeLevel: '5', status: 'enrolled', entryDate: '2026-04-01', studentName: 'Asha Rai', primarySchool: true, ...meta } as any));
    return { id: s.studentId, key: EntityKeyBuilder.enrollment(fromSchool, fromYear, s.studentId) };
  };
  const transfer = (id: string, effectiveDate: string) =>
    svc.transferStudent(fromSchool, fromYear, id, { newSchoolId: toSchool, effectiveDate, transferReason: 'Moved', sendRecords: true } as never, ctx);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const identity: any = { getAcademicYears: async (schoolId: string) => yearsBySchool[schoolId] ?? [] };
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
    ['in none of the destination\'s years', '2026-04-05', 'TRANSFER_DATE_OUTSIDE_TARGET_YEARS'],
    ['in a destination year that is not active', '2027-05-01', 'TRANSFER_TARGET_YEAR_NOT_ACTIVE'],
  ])('a transfer dated %s is refused with 400 and nothing is written', async (_label, date, code) => {
    const { id, key } = await enrolled();
    const before = await audits();
    const err = await transfer(id, date).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({ code });
    expect(await get(key)).toMatchObject({ status: 'enrolled' });
    for (const y of [fromYear, toYear, toNextYear]) expect(await get(EntityKeyBuilder.enrollment(toSchool, y, id))).toBeUndefined();
    expect(await get(EntityKeyBuilder.student(id))).toMatchObject({ primarySchoolId: fromSchool });
    expect(await audits()).toHaveLength(before.length);
  });

  it('a valid transfer writes the destination school\'s year id, with the transfer date as the entry date', async () => {
    const { id, key } = await enrolled();
    const res = await transfer(id, '2026-09-01');
    expect(res).toMatchObject({ schoolId: toSchool, academicYearId: toYear });
    expect(await get(key)).toMatchObject({ status: 'transferred', exitWithdrawDate: '2026-09-01' });
    expect(await get(EntityKeyBuilder.enrollment(toSchool, toYear, id))).toMatchObject({
      status: 'enrolled', academicYearId: toYear, schoolId: toSchool, entryDate: '2026-09-01', enrollmentType: 'transfer', entrySource: 'transfer', previousSchoolId: fromSchool,
    });
    expect(await get(EntityKeyBuilder.enrollment(toSchool, fromYear, id))).toBeUndefined();
    expect(await get(EntityKeyBuilder.student(id))).toMatchObject({ primarySchoolId: toSchool });
  });
});
