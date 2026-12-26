/**
 * ACAD-6.B06 (#1263.1, ADR-08): the generic import over DynamoDB Local. The
 * dry run writes nothing and reports exactly the outcomes the import then
 * has; the synchronous import creates only the `new` rows; the background
 * job does the same, enrolls each created student into the year, and records
 * every row's outcome on the job row, which only its school can read.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { StudentsService } from '../../microservices/academics/src/students/students.service';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { IemisImportJobsService } from '../../microservices/academics/src/students/iemis-import-jobs.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { AcademicsOutbox } from '../../microservices/academics/src/common/services/academics-outbox';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('generic import (DynamoDB Local, ACAD-6.B06)', () => {
  const table = uniqueTableName('generic-import');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const year = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, JOB_CONTEXT_KEY: process.env.JOB_CONTEXT_KEY, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const setRepeated = (mode: string) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadImportRepeatedRows: mode } }); };
  const ctx = { tenantId, userId: 'fixture-office', email: 'office', jwtToken: 'jwt', role: 'User', schoolId } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1 };
  let students: StudentsService;
  let jobs: IemisImportJobsService;
  let numbers = 0;

  const rowsOf = async (prefix: string) => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': prefix },
  }))).Items ?? []);
  const studentCount = async () => (await rowsOf('STUDENT#')).filter((s) => s.entityType === 'STUDENT').length;
  const file = (tag: string) => [
    { firstName: `Asha${tag}`, lastName: 'Rai', birthDate: '2016-03-04', gender: 'F', gradeLevel: '3', guardianName: 'Sita Rai', guardianPhone: '9801234567' },
    { firstName: 'Bina', lastName: 'Thapa', birthDate: '2015-01-01', gender: 'Female', gradeLevel: '4' },
    { firstName: `Asha${tag}`, lastName: 'Rai', birthDate: '2016-03-04', gender: 'F', gradeLevel: '3' },
    { firstName: `Kiran${tag}`, lastName: '', birthDate: '2016-03-04', gender: 'M', gradeLevel: '3' },
    {},
  ];

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.JOB_CONTEXT_KEY = 'integration-job-context-key';
    for (const level of ['log', 'debug', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    await client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(createStudentEntity(tenantId, randomUUID(), schoolId, {
      schoolId, primarySchoolId: schoolId, firstName: 'Bina', lastName: 'Thapa', studentNumber: 'TST-0', status: 'active', currentGradeLevel: '4', dateOfBirth: '2015-01-01', gender: 'female', ...meta,
    } as any))) }));
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const identity: any = {
      validateSchoolExists: async () => true,
      getTenantTimezone: async () => 'Asia/Kathmandu', 
      getSchool: async () => ({ schoolId, schoolCode: 'TST' }),
      getAcademicYears: async () => [{ yearId: year, name: '2083', status: 'active', startDate: '2026-04-14', endDate: '2099-04-13' }],
      createParentAccount: async () => null,
      createStudentAccount: async () => null,
    };
    const dataScope: any = { resolveScope: async () => ({ type: 'school' }), isStudentInScope: () => true, checkStudentInScope: async () => true, invalidateScope: () => undefined };
    const events: any = new Proxy({}, { get: () => async () => undefined });
    const ids = { generateStudentUniqueId: async () => `TST-2026-${String(++numbers).padStart(5, '0')}` };
    const enrollments = new EnrollmentService(ddb, identity, dataScope, events, {} as never, new AcademicAuditService(ddb));
    enrollments.financeWebhooks = { send: jest.fn() } as never;
    jobs = new IemisImportJobsService(ddb);
    students = new (StudentsService as any)(ddb, events, identity, ids, dataScope, enrollments, {}, {}, jobs) as StudentsService;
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

  const outcomes = (r: { rows: Array<{ outcome: string; reasons: Array<{ code: string }> }> }) => r.rows.map((x) => [x.outcome, x.reasons[0]?.code ?? null]);
  const expected = [['new', null], ['skip', 'already_here'], ['fix', 'repeated_in_file'], ['fix', 'last_name_required'], ['skip', 'empty_row']];

  it('with acadImportRepeatedRows off, the dry run reports a repeated row as new with its reason', async () => {
    setRepeated('off');
    const dry = await students.importStudents(file('A'), schoolId, ctx, { dryRun: true });
    expect(dry.rows[2]).toMatchObject({ outcome: 'new', reasons: [{ code: 'repeated_in_file', otherRow: 1 }] });
  });

  it('the dry run writes nothing and the import then does exactly what it said', async () => {
    setRepeated('enforce');
    const dry = await students.importStudents(file('A'), schoolId, ctx, { dryRun: true });
    expect(outcomes(dry)).toEqual(expected);
    expect(dry).toMatchObject({ dryRun: true, imported: 0, counts: { new: 1, update: 0, fix: 2, skip: 2 } });
    expect(await studentCount()).toBe(1);

    const applied = await students.importStudents(file('A'), schoolId, ctx);
    expect(outcomes(applied)).toEqual(expected);
    expect(applied).toMatchObject({ dryRun: false, imported: 1, skipped: 2 });
    expect(applied.rows[0].studentId).toBeDefined();
    expect(await studentCount()).toBe(2);

    const again = await students.importStudents(file('A'), schoolId, ctx, { dryRun: true });
    expect(again.rows[0]).toMatchObject({ outcome: 'skip', studentId: applied.rows[0].studentId });
  });

  it('the background job imports, enrolls, and records every row on the job, readable by its school only', async () => {
    const rows = file('B');
    const job = await students.startGenericImportJob(rows, schoolId, ctx, year);
    expect(job).toMatchObject({ status: 'queued', importSource: 'generic', totalRows: 5 });
    await students.executeGenericImportAsync(job.jobId, rows, schoolId, ctx, year);
    const done = await jobs.getGeneric(job.jobId, schoolId, ctx);
    expect(done).toMatchObject({ status: 'succeeded', studentsCreated: 1, studentsEnrolled: 1, failed: 2, skipped: 2 });
    expect(done.rowOutcomes!.map((r) => r.outcome)).toEqual(['new', 'skip', 'fix', 'fix', 'skip']);
    expect(done.findings.filter((f) => f.level === 'error').map((f) => f.row)).toEqual([3, 4]);
    const enrolled = (await rowsOf('ENROLLMENT#')).filter((e) => e.studentId === done.rowOutcomes![0].studentId);
    expect(enrolled).toHaveLength(1);
    await expect(jobs.getGeneric(job.jobId, randomUUID(), ctx)).rejects.toMatchObject({ response: { code: 'IMPORT_JOB_NOT_FOUND' } });
    expect((await jobs.list(schoolId, {}, ctx)).items).toEqual([]);
  });

  it('a job whose row outcomes echo long cells still completes, its outcomes capped under the item limit (ACAD-REVIEW-53)', async () => {
    const job = await students.startGenericImportJob(file('C'), schoolId, ctx);
    const long = 'x'.repeat(2000);
    const rowOutcomes = Array.from({ length: 1000 }, (_, i) => ({
      row: i + 1, outcome: 'fix' as const,
      reasons: (['gender_unknown', 'last_name_required', 'create_failed'] as const).map((code) => ({ code, field: code, message: `Unknown value: "${long}"` })),
    }));
    const findings = rowOutcomes.slice(0, 500).map((r) => ({ row: r.row, field: 'gender', level: 'error' as const, message: r.reasons[0].message }));
    await jobs.markCompleted(job.jobId, { studentsCreated: 0, studentsEnrolled: 0, failed: 1000, skipped: 0, findings, duplicates: [], durationMs: 1, rowOutcomes }, ctx);
    const done = await jobs.getGeneric(job.jobId, schoolId, ctx);
    expect(done).toMatchObject({ status: 'succeeded', failed: 1000, rowOutcomesTruncated: true });
    expect(done.rowOutcomes!.length).toBeGreaterThan(0);
    expect(done.rowOutcomes![0].reasons.map((x) => x.code)).toEqual(['gender_unknown', 'last_name_required', 'create_failed']);
    expect(Math.max(...done.findings.map((f) => f.message.length))).toBeLessThanOrEqual(200);
    expect(Buffer.byteLength(JSON.stringify(done))).toBeLessThan(400_000);
  });

  it('a job whose failure write is refused with its row outcomes is still marked failed without them (ACAD-REVIEW-53)', async () => {
    const rows = file('D');
    const job = await students.startGenericImportJob(rows, schoolId, ctx);
    const markFailed = jobs.markFailed.bind(jobs);
    const completed = jest.spyOn(jobs, 'markCompleted').mockRejectedValueOnce(new Error('Item size has exceeded the maximum allowed size'));
    const failed = jest.spyOn(jobs, 'markFailed')
      .mockRejectedValueOnce(new Error('Item size has exceeded the maximum allowed size'))
      .mockImplementation(markFailed);
    await students.executeGenericImportAsync(job.jobId, rows, schoolId, ctx);
    expect(failed).toHaveBeenCalledTimes(2);
    expect(failed.mock.calls[0][2].rowOutcomes).toHaveLength(5);
    expect(failed.mock.calls[1][2].rowOutcomes).toBeUndefined();
    const done = await jobs.getGeneric(job.jobId, schoolId, ctx);
    expect(done).toMatchObject({ status: 'failed', studentsCreated: 1 });
    expect(done.rowOutcomes).toBeUndefined();
    completed.mockRestore();
    failed.mockRestore();
  });

  it('a second delivery that loses the job claim leaves the running job alone (ACAD-REVIEW-60)', async () => {
    const rows = file('E');
    const job = await students.startGenericImportJob(rows, schoolId, ctx);
    await jobs.markRunning(job.jobId, ctx);
    const failed = jest.spyOn(jobs, 'markFailed');
    await students.executeGenericImportAsync(job.jobId, rows, schoolId, ctx);
    expect(failed).not.toHaveBeenCalled();
    expect(await jobs.getGeneric(job.jobId, schoolId, ctx)).toMatchObject({ status: 'running', studentsCreated: 0 });
    failed.mockRestore();
  });
});
