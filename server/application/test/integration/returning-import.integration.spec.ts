/**
 * ACAD-6.B07 (#1263.2, ADR-08): both imports match a returning student over
 * DynamoDB Local. With `acadImportReturningMatch` off nothing changes (the
 * leaver is skipped). On: the generic dry run says `update`, the import
 * re-enrolls the same record (a new association, the student active again,
 * the STUDENT_REENROLLED audit row) and creates no second record; without a
 * year the row asks for one. The register import reports the leaver its EMIS
 * id matches as `returning`, and its background job re-enrolls that record.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { StudentsService } from '../../microservices/academics/src/students/students.service';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { IemisImportJobsService } from '../../microservices/academics/src/students/iemis-import-jobs.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { AcademicsOutbox } from '../../microservices/academics/src/common/services/academics-outbox';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { transformIemisRow, type IemisRow } from '../../microservices/academics/src/students/iemis-transform';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('returning students on import (DynamoDB Local, ACAD-6.B07)', () => {
  const table = uniqueTableName('returning-import');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const [lastYear, year] = [randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, JOB_CONTEXT_KEY: process.env.JOB_CONTEXT_KEY, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'fixture-office', email: 'office', jwtToken: 'jwt', role: 'User', schoolId } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1 };
  const leaverId = randomUUID();
  const registerLeaverId = randomUUID();
  const emisId = '9876543218200020';
  const iemisRow: IemisRow = {
    'S.N': 1, 'IEMIS Code': '170840012', 'Student Id': emisId, FullName: 'Arjun Kumar Gurung', Gender: 'Male', 'Father Name': 'Gopal Prasad Gurung',
    'Mother Name': 'Kamala Devi Gurung', CurrentClass: '2', Year: '2082', DOB: '2076-01-01', 'Is Transferred': 'No', 'Mother Tongue': 'Nepali', 'Disability Type': 'No Disability',
  };
  let students: StudentsService;
  let jobs: IemisImportJobsService;
  let numbers = 0;

  const setMode = (mode: string) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadImportReturningMatch: mode } }); };
  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } }))).Item;
  const count = async (prefix: string, entityType: string) => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': prefix },
  }))).Items ?? []).filter((i) => i.entityType === entityType).length;
  const auditActions = async () => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#ACAD#' },
  }))).Items ?? []).map((a) => a.action);
  const genericRow = { firstName: 'Asha', lastName: 'Rai', birthDate: '2015-02-03', gender: 'F', gradeLevel: '5', guardianName: 'Sita Rai', guardianPhone: '9801234567' };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.JOB_CONTEXT_KEY = 'integration-job-context-key';
    for (const level of ['log', 'debug', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const registerDob = transformIemisRow(iemisRow, 1, { archetype: 'PABSON', schoolId }).dto!.dateOfBirth;
    const leaver = (id: string, over: Record<string, unknown>) => createStudentEntity(tenantId, id, schoolId, {
      schoolId, primarySchoolId: schoolId, studentNumber: id.slice(0, 6), status: 'withdrawn', currentGradeLevel: '4', gender: 'female', ...meta, ...over,
    } as any);
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: [
      leaver(leaverId, { firstName: 'Asha', lastName: 'Rai', dateOfBirth: '2015-02-03', guardians: [{ guardianId: randomUUID(), relationship: 'mother', firstName: 'Sita', lastName: 'Rai', phone: '980-123-4567', isPrimary: true, hasPortalAccess: false, canPickup: true }] }),
      leaver(registerLeaverId, { firstName: 'Arjun Kumar', lastName: 'Gurung', dateOfBirth: registerDob, emisStudentId: emisId, gender: 'male' }),
      createEnrollmentEntity(tenantId, randomUUID(), leaverId, schoolId, lastYear, { gradeLevel: '4', status: 'withdrawn', entryDate: '2025-04-14', ...meta } as any),
    ].map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const identity: any = {
      validateSchoolExists: async () => true,
      getTenantTimezone: async () => 'Asia/Kathmandu', 
      getSchool: async () => ({ schoolId, schoolCode: 'TST', emisSchoolCode: '170840012' }),
      getAcademicYears: async () => [{ yearId: year, name: '2083', status: 'active', startDate: '2026-04-14', endDate: '2099-04-13' }],
      createParentAccount: async () => null,
      createStudentAccount: async () => null,
    };
    const dataScope: any = { resolveScope: async () => ({ type: 'school' }), isStudentInScope: () => true, checkStudentInScope: async () => true, invalidateScope: () => undefined };
    const events: any = new Proxy({}, { get: () => async () => undefined });
    const ids = { generateStudentUniqueId: async () => `TST-2026-${String(++numbers).padStart(5, '0')}` };
    const audit = new AcademicAuditService(ddb);
    const enrollments = new EnrollmentService(ddb, identity, dataScope, events, {} as never, audit);
    enrollments.financeWebhooks = { send: jest.fn() } as never;
    jobs = new IemisImportJobsService(ddb);
    students = new (StudentsService as any)(ddb, events, identity, ids, dataScope, enrollments, {}, {}, jobs, audit) as StudentsService;
    const outbox = new AcademicsOutbox(ddb);
    jest.spyOn(outbox, 'dispatch').mockResolvedValue(undefined as never);
    (students as any).outbox = outbox;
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

  it('off: the leaver is skipped on both imports, as today', async () => {
    setMode('off');
    expect((await students.importStudents([genericRow], schoolId, ctx, { dryRun: true, enrollInAcademicYearId: year })).rows[0]).toMatchObject({ outcome: 'skip', studentId: leaverId });
    const reg = await students.importStudentsIemis([iemisRow], schoolId, ctx, { dryRun: true });
    expect(reg).toMatchObject({ duplicates: [{ existingStudentId: registerLeaverId }], returning: [] });
  });

  it('on, generic: without a year the row asks for one; with a year the dry run says update and the import re-enrolls the same record', async () => {
    setMode('on');
    expect((await students.importStudents([genericRow], schoolId, ctx, { dryRun: true })).rows[0]).toMatchObject({ outcome: 'fix', reasons: [{ code: 'returning_needs_year' }] });
    const dry = await students.importStudents([genericRow], schoolId, ctx, { dryRun: true, enrollInAcademicYearId: year });
    expect(dry.rows[0]).toMatchObject({ outcome: 'update', studentId: leaverId, reasons: [{ code: 'returning_student' }] });
    expect(dry.counts).toMatchObject({ update: 1, new: 0 });

    const before = await count('STUDENT#', 'STUDENT');
    const job = await students.startGenericImportJob([genericRow], schoolId, ctx, year);
    await students.executeGenericImportAsync(job.jobId, [genericRow], schoolId, ctx, year);
    const done = await jobs.getGeneric(job.jobId, schoolId, ctx);
    expect(done).toMatchObject({ status: 'succeeded', studentsCreated: 0, studentsEnrolled: 1 });
    expect(done.rowOutcomes![0]).toMatchObject({ outcome: 'update', studentId: leaverId });
    expect(await count('STUDENT#', 'STUDENT')).toBe(before);
    expect(await get(EntityKeyBuilder.student(leaverId))).toMatchObject({ status: 'active', currentGradeLevel: '5' });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, year, leaverId))).toMatchObject({ enrollmentType: 'returning', gradeLevel: '5' });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, lastYear, leaverId))).toMatchObject({ status: 'withdrawn' });
    expect(await auditActions()).toContain('STUDENT_REENROLLED');
  });

  it('on, register: the leaver its EMIS id matches is returning, and the job re-enrolls that record', async () => {
    const reg = await students.importStudentsIemis([iemisRow], schoolId, ctx, { dryRun: true });
    expect(reg).toMatchObject({ duplicates: [], returning: [{ row: 1, emisStudentId: emisId, existingStudentId: registerLeaverId }], skipped: 1 });

    const job = await jobs.create(schoolId, 1, ctx, year);
    await students.executeIemisImportAsync(job.jobId, [iemisRow], schoolId, ctx, year);
    const done = await jobs.get(job.jobId, ctx);
    expect(done).toMatchObject({ status: 'succeeded', studentsCreated: 0, studentsEnrolled: 1, duplicates: [] });
    expect(done.findings.some((f) => f.field === 'reEnroll' && f.level === 'warn')).toBe(true);
    expect(await get(EntityKeyBuilder.student(registerLeaverId))).toMatchObject({ status: 'active' });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, year, registerLeaverId))).toMatchObject({ enrollmentType: 'returning' });
  });

  it('on, register: a name-and-birthday leaver takes the row\'s new EMIS id; one with another EMIS id is held (ACAD-REVIEW-54)', async () => {
    const rowNew: IemisRow = { ...iemisRow, 'S.N': 2, 'Student Id': '1111111111111112', FullName: 'Bikash Thapa', DOB: '2075-05-05' };
    const rowOther: IemisRow = { ...iemisRow, 'S.N': 3, 'Student Id': '3333333333333334', FullName: 'Chandra Gurung', DOB: '2075-06-06' };
    const [noEmisId, otherEmisId] = [randomUUID(), randomUUID()];
    const leaverOf = (row: IemisRow, id: string, emisStudentId?: string) => {
      const dto = transformIemisRow(row, 1, { archetype: 'PABSON', schoolId }).dto!;
      return createStudentEntity(tenantId, id, schoolId, {
        schoolId, primarySchoolId: schoolId, studentNumber: id.slice(0, 6), status: 'withdrawn', currentGradeLevel: '1', gender: 'male',
        firstName: dto.firstName, lastName: dto.lastName, dateOfBirth: dto.dateOfBirth, ...(emisStudentId && { emisStudentId }), ...meta,
      } as any);
    };
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: [leaverOf(rowNew, noEmisId), leaverOf(rowOther, otherEmisId, '2222222222222223')]
      .map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));

    const dry = await students.importStudentsIemis([rowNew, rowOther], schoolId, ctx, { dryRun: true });
    expect(dry.returning).toEqual([expect.objectContaining({ row: 1, emisStudentId: '1111111111111112', existingStudentId: noEmisId })]);

    const before = await count('STUDENT#', 'STUDENT');
    const job = await jobs.create(schoolId, 2, ctx, year);
    await students.executeIemisImportAsync(job.jobId, [rowNew, rowOther], schoolId, ctx, year);
    const done = await jobs.get(job.jobId, ctx);
    expect(done).toMatchObject({ status: 'succeeded', studentsCreated: 0, studentsEnrolled: 1 });
    expect(done.findings).toEqual(expect.arrayContaining([expect.objectContaining({ row: 2, field: 'match', level: 'warn' })]));
    expect(await count('STUDENT#', 'STUDENT')).toBe(before);
    expect(await get(EntityKeyBuilder.student(noEmisId))).toMatchObject({ status: 'active', emisStudentId: '1111111111111112', gsi7sk: `STUDENT#${noEmisId}` });
    expect(await get(EntityKeyBuilder.student(otherEmisId))).toMatchObject({ status: 'withdrawn', emisStudentId: '2222222222222223' });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, year, otherEmisId))).toBeUndefined();
  });
});
