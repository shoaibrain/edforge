/**
 * ACAD-5.B08 (#1259): one-call admission over DynamoDB Local with the real
 * students, enrollment and audit services and the academics outbox. A new
 * student, their enrollment, a new family and its membership, the guardian's
 * queued portal provisioning and the audit row land together; a retry with
 * the same request id returns the same admission and writes nothing more; a
 * family removed between the read and the write leaves no row at all; a
 * likely duplicate is refused until confirmed; a returning student is
 * re-enrolled into their family without a second membership.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { AdmissionsService, stableId } from '../../microservices/academics/src/students/admissions.service';
import { StudentsService } from '../../microservices/academics/src/students/students.service';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { AcademicsOutbox } from '../../microservices/academics/src/common/services/academics-outbox';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { createFamilyEntity, createFamilyMemberEntity } from '../../microservices/academics/src/common/entities/family.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('one-call admission (DynamoDB Local, ACAD-5.B08)', () => {
  const table = uniqueTableName('admission');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const year = randomUUID();
  const lastYear = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, JOB_CONTEXT_KEY: process.env.JOB_CONTEXT_KEY };
  const ctx = { tenantId, userId: 'fixture-principal', email: 'principal', jwtToken: 'jwt', role: 'User', schoolId } as any;
  let ddb: DynamoDBClientService;
  let admissions: AdmissionsService;
  let numbers = 0;

  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } }))).Item;
  const rows = async (prefix: string) => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': prefix },
  }))).Items ?? []);
  const put = (Item: unknown) => client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(Item)) }));

  const student = (first: string, over: Record<string, unknown> = {}) => ({
    schoolId, firstName: first, lastName: 'Adhikari', dateOfBirth: '2016-03-04', gender: 'female' as const, currentGradeLevel: '1',
    guardians: [{ relationship: 'mother' as const, firstName: 'Kamala', lastName: 'Adhikari', phone: '9801234567', email: 'guardian@example.test', isPrimary: true, canPickup: true, hasPortalAccess: true }],
    ...over,
  });
  const enrollment = { gradeLevel: '1', enrollmentType: 'new' as const, enrollmentDate: '2026-05-01', primarySchool: true, fullTimeEquivalency: 1, repeatGradeIndicator: false };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.JOB_CONTEXT_KEY = 'integration-job-context-key';
    for (const level of ['log', 'debug', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(client);
    const identity: any = {
      getSchool: async () => ({ schoolId, schoolCode: 'TST' }),
      getAcademicYears: async () => [{ yearId: year, status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' }],
      createParentAccount: async () => null,
      createStudentAccount: async () => null,
    };
    const dataScope: any = { resolveScope: async () => ({ type: 'school' }), isStudentInScope: () => true, checkStudentInScope: async () => true, invalidateScope: () => undefined };
    const events: any = new Proxy({}, { get: () => async () => undefined });
    const ids = { generateStudentUniqueId: async () => `TST-2026-${String(++numbers).padStart(5, '0')}` };
    const enrollments = new EnrollmentService(ddb, identity, dataScope, events, {} as never, new AcademicAuditService(ddb));
    enrollments.financeWebhooks = { send: jest.fn() } as never;
    const students = new (StudentsService as any)(ddb, events, identity, ids, dataScope, enrollments, {}, {}, {}) as StudentsService;
    const outbox = new AcademicsOutbox(ddb);
    jest.spyOn(outbox, 'dispatch').mockResolvedValue(undefined as never);
    (students as any).outbox = outbox;
    admissions = new AdmissionsService(ddb, dataScope, new AcademicAuditService(ddb), students, enrollments);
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

  it('writes the student, enrollment, family, membership, queued provisioning and audit row together; a retry returns the same admission', async () => {
    const requestId = randomUUID();
    const body = { requestId, student: student('Asha'), enrollment, family: { create: { name: 'Adhikari family', primaryContact: { name: 'Kamala Adhikari', phone: '9801234567' } as never } } };
    const res = await admissions.admit(schoolId, year, body, ctx);
    expect(res).toEqual({ studentId: stableId(tenantId, requestId, 'student'), studentNumber: 'TST-2026-00001', enrollmentId: stableId(tenantId, requestId, 'enrollment'), familyId: stableId(tenantId, requestId, 'family'), outcome: 'admitted' });

    expect(await get(EntityKeyBuilder.student(res.studentId))).toMatchObject({ status: 'active', currentGradeLevel: '1', enrollmentDate: '2026-05-01' });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, year, res.studentId))).toMatchObject({ enrollmentId: res.enrollmentId, status: 'enrolled' });
    expect(await get(EntityKeyBuilder.family(res.familyId!))).toMatchObject({ isActive: true, schoolId });
    expect(await get(EntityKeyBuilder.familyMember(res.familyId!, res.studentId))).toMatchObject({ studentId: res.studentId });
    expect((await rows('OUTBOX#')).filter((o) => o.payload?.studentId === res.studentId)).toHaveLength(1);
    const audits = (await rows('AUDIT#ACAD#')).filter((a) => a.target.id === res.studentId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'STUDENT_ADMITTED', after: { familyId: res.familyId, enrollmentId: res.enrollmentId } });

    expect(await admissions.admit(schoolId, year, body, ctx)).toEqual(res);
    expect(numbers).toBe(1);
    expect((await rows('AUDIT#ACAD#')).filter((a) => a.target.id === res.studentId)).toHaveLength(1);
  });

  it('a family removed between the read and the write leaves nothing behind', async () => {
    const familyId = randomUUID();
    await put(createFamilyEntity(tenantId, familyId, schoolId, { name: 'Rai family', primaryContact: { name: 'Hari Rai' } as never, createdBy: 's' }));
    const getItem = ddb.getItem.bind(ddb);
    const spy = jest.spyOn(ddb, 'getItem').mockImplementation(async (c: any, t: string, key: string) => {
      const item = await getItem(c, t, key);
      if (key === EntityKeyBuilder.family(familyId)) {
        await client.send(new UpdateCommand({ TableName: table, Key: { tenantId, entityKey: key }, UpdateExpression: 'SET isActive = :f', ExpressionAttributeValues: { ':f': false } }));
      }
      return item;
    });
    const requestId = randomUUID();
    await expect(admissions.admit(schoolId, year, { requestId, student: student('Bina', { lastName: 'Rai', guardians: [] }), enrollment, family: { familyId } }, ctx))
      .rejects.toMatchObject({ response: { code: 'FAMILY_CHANGED' } });
    spy.mockRestore();
    const studentId = stableId(tenantId, requestId, 'student');
    expect(await get(EntityKeyBuilder.student(studentId))).toBeUndefined();
    expect(await get(EntityKeyBuilder.enrollment(schoolId, year, studentId))).toBeUndefined();
    expect(await get(EntityKeyBuilder.familyMember(familyId, studentId))).toBeUndefined();
    expect((await rows('AUDIT#ACAD#')).filter((a) => a.target.id === studentId)).toHaveLength(0);
  });

  it('an entry date outside the year is refused before anything is written', async () => {
    const requestId = randomUUID();
    await expect(admissions.admit(schoolId, year, { requestId, student: student('Chandra', { lastName: 'Gurung', guardians: [] }), enrollment: { ...enrollment, enrollmentDate: '2025-01-01' } }, ctx))
      .rejects.toThrow('outside the academic year');
    expect(await get(EntityKeyBuilder.student(stableId(tenantId, requestId, 'student')))).toBeUndefined();
  });

  it('a likely duplicate (the child admitted above) is refused until confirmed', async () => {
    await expect(admissions.admit(schoolId, year, { student: student('Asha'), enrollment }, ctx))
      .rejects.toMatchObject({ response: { code: 'ADMISSION_POSSIBLE_DUPLICATE', meta: { matches: [expect.objectContaining({ confidence: 'high', status: 'active' })] } } });
    const res = await admissions.admit(schoolId, year, { student: student('Asha'), enrollment, confirmNewStudent: true }, ctx);
    expect(res.outcome).toBe('admitted');
  });

  it('a returning student is re-enrolled on the same record, staying in their family without a second membership', async () => {
    const returning = createStudentEntity(tenantId, randomUUID(), schoolId, {
      schoolId, firstName: 'Dipa', lastName: 'Thapa', studentNumber: 'TST-2025-00009', status: 'withdrawn', currentGradeLevel: '3', dateOfBirth: '2015-01-02',
      gender: 'F', createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1,
    } as any);
    await put(returning);
    await put(createEnrollmentEntity(tenantId, randomUUID(), returning.studentId, schoolId, lastYear, {
      gradeLevel: '3', status: 'withdrawn', entryDate: '2025-04-14', exitWithdrawDate: '2025-12-01', createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1,
    } as any));
    const familyId = randomUUID();
    await put(createFamilyEntity(tenantId, familyId, schoolId, { name: 'Thapa family', primaryContact: { name: 'Ram Thapa' } as never, createdBy: 's' }));
    await put(createFamilyMemberEntity(tenantId, familyId, returning.studentId, { studentName: 'Dipa Thapa', addedBy: 's' }));

    const res = await admissions.admit(schoolId, year, { reEnrollStudentId: returning.studentId, enrollment: { ...enrollment, gradeLevel: '4', enrollmentType: 'returning' }, family: { familyId } }, ctx);
    expect(res).toMatchObject({ studentId: returning.studentId, studentNumber: 'TST-2025-00009', familyId, outcome: 're-enrolled' });
    expect(await get(EntityKeyBuilder.student(returning.studentId))).toMatchObject({ status: 'active', currentGradeLevel: '4' });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, lastYear, returning.studentId))).toMatchObject({ status: 'withdrawn' });
    expect((await rows('AUDIT#ACAD#')).filter((a) => a.target.id === returning.studentId).map((a) => a.action)).toEqual(['STUDENT_REENROLLED']);
  });
});
