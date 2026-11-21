/**
 * ACAD-5.B04 / ACAD-5.B11 (ACAD-REVIEW-43): the STUDENT row writes of
 * re-enroll, withdraw and transfer carry the CORE-13.B02 version guard and
 * bump `version`, over DynamoDB Local. With `versionCheck` on, a student
 * edited between the read and the write is refused with nothing written;
 * with it off the write goes through as before; either way the version moves.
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

describe('student row version on re-enroll, withdraw and transfer (DynamoDB Local, ACAD-REVIEW-43)', () => {
  const table = uniqueTableName('student-version');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const otherSchool = randomUUID();
  const lastYear = randomUUID();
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
  const audits = async (id: string) => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#ACAD#' },
  }))).Items ?? []).filter((a) => a.target.id === id || String(a.target.id).endsWith(id));
  const versionCheck = (mode: 'on' | 'off') => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { versionCheck: mode } }); };

  const student = async (status: string, enrollment: { yearId: string; status: string }) => {
    const s = createStudentEntity(tenantId, randomUUID(), schoolId, {
      schoolId, primarySchoolId: schoolId, firstName: 'Asha', lastName: 'Rai', studentNumber: 'SN', status, currentGradeLevel: '5',
      dateOfBirth: '2015-01-01', gender: 'F', ...meta,
    } as any);
    await put(s);
    await put(createEnrollmentEntity(tenantId, randomUUID(), s.studentId, schoolId, enrollment.yearId, {
      gradeLevel: '5', status: enrollment.status, entryDate: '2025-04-14', ...(enrollment.status === 'withdrawn' && { exitWithdrawDate: '2026-02-01' }), ...meta,
    } as any));
    return s.studentId;
  };
  const active = () => student('active', { yearId: year, status: 'enrolled' });
  const left = () => student('withdrawn', { yearId: lastYear, status: 'withdrawn' });

  /** Another writer edits the student (bumping its version) right after this request read it. */
  const editedAfterRead = (id: string) => {
    const getItem = ddb.getItem.bind(ddb);
    return jest.spyOn(ddb, 'getItem').mockImplementation(async (c: any, t: string, key: string, ...rest: any[]) => {
      const item: any = await (getItem as any)(c, t, key, ...rest);
      if (key === EntityKeyBuilder.student(id) && item) await put({ ...item, firstName: 'Edited', version: item.version + 1 });
      return item;
    });
  };

  const writes = {
    reEnroll: (id: string) => svc.reEnrollStudent(schoolId, year, id, { gradeLevel: '6', entryDate: '2026-05-01', enrollmentType: 'returning' }, ctx),
    withdraw: (id: string) => svc.withdrawStudent(schoolId, year, id, { withdrawalDate: '2026-09-01', reason: 'Family moved', exitWithdrawTypeDescriptor: 'Migrated' } as never, ctx),
    transfer: (id: string) => svc.transferStudent(schoolId, year, id, { newSchoolId: otherSchool, effectiveDate: '2026-09-01', transferReason: 'Moved', exitWithdrawTypeDescriptor: 'Migrated', sendRecords: true } as never, ctx),
  };
  const CASES = [
    ['re-enroll', left, writes.reEnroll, 'STUDENT_CHANGED', 'active'],
    ['withdraw', active, writes.withdraw, 'VERSION_CONFLICT', 'withdrawn'],
    ['transfer', active, writes.transfer, 'VERSION_CONFLICT', 'active'],
  ] as const;

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const identity: any = { getAcademicYears: async () => [{ yearId: year, status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' }] };
    const dataScope: any = { resolveScope: async () => ({ type: 'school' }), isStudentInScope: () => true, checkStudentInScope: async () => true };
    const events: any = new Proxy({}, { get: () => async () => undefined });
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

  describe.each(CASES)('%s', (_name, seed, write, conflict, statusAfter) => {
    it('versionCheck on: bumps the student version', async () => {
      versionCheck('on');
      const id = await seed();
      await write(id);
      expect(await get(EntityKeyBuilder.student(id))).toMatchObject({ status: statusAfter, version: 2, updatedBy: 'fixture-principal' });
    });

    it('versionCheck on: a student edited after the read is refused, and nothing is written', async () => {
      versionCheck('on');
      const id = await seed();
      const before = await get(EntityKeyBuilder.student(id));
      const spy = editedAfterRead(id);
      await expect(write(id)).rejects.toMatchObject({ status: 409, response: { code: conflict } });
      spy.mockRestore();
      expect(await get(EntityKeyBuilder.student(id))).toMatchObject({ status: before!.status, firstName: 'Edited', version: 2 });
      expect(await audits(id)).toHaveLength(0);
    });

    it('versionCheck off: the write goes through over a concurrent edit (today), and still bumps the version', async () => {
      versionCheck('off');
      const id = await seed();
      const spy = editedAfterRead(id);
      await write(id);
      spy.mockRestore();
      expect(await get(EntityKeyBuilder.student(id))).toMatchObject({ status: statusAfter, firstName: 'Edited', version: 3 });
    });
  });
});
