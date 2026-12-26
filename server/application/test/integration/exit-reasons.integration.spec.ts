/**
 * ACAD-5.B11 (#1262.1): withdraw, transfer and no-show over DynamoDB Local.
 * Each writes the association's exit type, the student and the audit row in
 * one transaction; under enforce a value outside the catalog is refused with
 * nothing written and a catalog value is stored as its URI; a withdrawal of
 * an association changed meanwhile is refused; the no-show takes a reason.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('exit reasons on withdraw, transfer and no-show (DynamoDB Local, ACAD-5.B11)', () => {
  const table = uniqueTableName('exit-reasons');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const otherSchool = randomUUID();
  const year = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'fixture-principal', email: 'principal', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1 };
  let ddb: DynamoDBClientService;
  let svc: EnrollmentService;

  const put = (Item: unknown) => client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(Item)) }));
  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } }))).Item;
  const audits = async (key: string) => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#ACAD#' },
  }))).Items ?? []).filter((a) => a.target.id === key);
  const setMode = (mode: string) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadExitReasonCatalog: mode } }); };
  const enrolled = async () => {
    const s = createStudentEntity(tenantId, randomUUID(), schoolId, {
      schoolId, primarySchoolId: schoolId, firstName: 'Asha', lastName: 'Rai', studentNumber: 'SN', status: 'active', currentGradeLevel: '5', dateOfBirth: '2015-01-01', gender: 'F', ...meta,
    } as any);
    await put(s);
    await put(createEnrollmentEntity(tenantId, randomUUID(), s.studentId, schoolId, year, { gradeLevel: '5', status: 'enrolled', entryDate: '2026-04-14', ...meta } as any));
    return { id: s.studentId, key: EntityKeyBuilder.enrollment(schoolId, year, s.studentId) };
  };
  const withdraw = (exitWithdrawTypeDescriptor: string) => ({ withdrawalDate: '2026-09-01', reason: 'Family moved', exitWithdrawTypeDescriptor });

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const dataScope: any = { resolveScope: async () => ({ type: 'school' }), isStudentInScope: () => true };
    const events: any = new Proxy({}, { get: () => async () => undefined });
    const identity: any = { getTenantTimezone: async () => 'Asia/Kathmandu', getAcademicYears: async () => [{ yearId: year, status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' }] };
    svc = new EnrollmentService(ddb, identity, dataScope, events, {} as never, new AcademicAuditService(ddb));
    svc.financeWebhooks = { send: jest.fn() } as never;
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

  it('enforce: a withdraw stores the canonical exit type, the student and one audit row together', async () => {
    setMode('enforce');
    const { id, key } = await enrolled();
    const res = await svc.withdrawStudent(schoolId, year, id, withdraw('left country') as never, ctx);
    expect(res).toMatchObject({ status: 'withdrawn', exitWithdrawTypeDescriptor: 'uri://ed-fi.org/ExitWithdrawTypeDescriptor#Migrated' });
    expect(await get(key)).toMatchObject({ status: 'withdrawn', exitWithdrawDate: '2026-09-01', exitWithdrawTypeDescriptor: 'uri://ed-fi.org/ExitWithdrawTypeDescriptor#Migrated' });
    expect(await get(EntityKeyBuilder.student(id))).toMatchObject({ status: 'withdrawn', withdrawalDate: '2026-09-01' });
    const rows = await audits(key);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'STUDENT_WITHDRAWN', reason: 'Family moved', after: { status: 'withdrawn' }, before: { status: 'enrolled' } });
  });

  it('enforce: a value outside the catalog is refused and nothing is written', async () => {
    setMode('enforce');
    const { id, key } = await enrolled();
    await expect(svc.withdrawStudent(schoolId, year, id, withdraw('Something odd') as never, ctx)).rejects.toMatchObject({ response: { code: 'EXIT_REASON_UNKNOWN' } });
    expect(await get(key)).toMatchObject({ status: 'enrolled' });
    expect(await audits(key)).toHaveLength(0);
  });

  it('off: the value is stored as given (today\'s behaviour), now with its audit row', async () => {
    setMode('off');
    const { id, key } = await enrolled();
    await svc.withdrawStudent(schoolId, year, id, withdraw('Something odd') as never, ctx);
    expect(await get(key)).toMatchObject({ exitWithdrawTypeDescriptor: 'Something odd' });
    expect(await audits(key)).toHaveLength(1);
  });

  it('a withdrawal of an association changed meanwhile is ENROLLMENT_CHANGED and writes nothing', async () => {
    setMode('enforce');
    const { id, key } = await enrolled();
    const getItem = ddb.getItem.bind(ddb);
    const spy = jest.spyOn(ddb, 'getItem').mockImplementation(async (c: any, t: string, k: string) => {
      const item = await getItem(c, t, k);
      if (k === key) await put({ ...item, status: 'suspended' });
      return item;
    });
    await expect(svc.withdrawStudent(schoolId, year, id, withdraw('Migrated') as never, ctx)).rejects.toMatchObject({ response: { code: 'ENROLLMENT_CHANGED' } });
    spy.mockRestore();
    expect(await get(EntityKeyBuilder.student(id))).toMatchObject({ status: 'active' });
    expect(await audits(key)).toHaveLength(0);
  });

  it('a transfer records the exit type given and its audit row in the CORE-11.B02 transaction', async () => {
    setMode('enforce');
    const { id, key } = await enrolled();
    await svc.transferStudent(schoolId, year, id, { newSchoolId: otherSchool, effectiveDate: '2026-09-01', transferReason: 'Moved abroad', exitWithdrawTypeDescriptor: 'Migrated', sendRecords: true } as never, ctx);
    expect(await get(key)).toMatchObject({ status: 'transferred', exitWithdrawTypeDescriptor: 'uri://ed-fi.org/ExitWithdrawTypeDescriptor#Migrated' });
    expect(await get(EntityKeyBuilder.enrollment(otherSchool, year, id))).toMatchObject({ status: 'enrolled', enrollmentType: 'transfer' });
    expect((await audits(key)).map((a) => [a.action, a.reason])).toEqual([['STUDENT_TRANSFERRED_OUT', 'Moved abroad']]);
  });

  it('a no-show takes a reason and a note; without a body it keeps the existing marker', async () => {
    setMode('enforce');
    const first = await enrolled();
    await svc.markNoShow(schoolId, year, first.id, ctx, { exitWithdrawTypeDescriptor: 'DroppedOut', notes: 'Never came after admission' });
    expect(await get(first.key)).toMatchObject({
      status: 'withdrawn', exitWithdrawTypeDescriptor: 'uri://ed-fi.org/ExitWithdrawTypeDescriptor#DroppedOut', version: 2,
      notes: 'Marked as no-show — student never attended. Never came after admission',
    });
    expect((await audits(first.key)).map((a) => a.action)).toEqual(['STUDENT_NO_SHOW']);
    const second = await enrolled();
    await svc.markNoShow(schoolId, year, second.id, ctx);
    expect(await get(second.key)).toMatchObject({ exitWithdrawTypeDescriptor: 'No show' });
  });
});
