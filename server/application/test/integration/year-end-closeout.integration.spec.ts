/**
 * W1C-2.5 (#1554), over DynamoDB Local: the year-end path for the school's
 * top grade. The evaluation suggests Graduate for an eligible student in the
 * last enabled grade, counts classroom-only attendance days, and reports a
 * student with no marked day as unmeasured (null) for review instead of an
 * attendance failure. A dry-run commit and a dry-run close-year list the
 * outcomes and write nothing; the real close then graduates the cohort.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { PromotionBatchService } from '../../microservices/academics/src/promotion/promotion-batch.service';
import { PromotionCommitService } from '../../microservices/academics/src/promotion/promotion-commit.service';
import { PromotionEvaluatorService } from '../../microservices/academics/src/promotion/promotion-evaluator.service';
import { AttendanceService } from '../../microservices/academics/src/attendance/attendance.service';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { createResultCardEntity } from '../../microservices/academics/src/common/entities/result-card.entity';
import { createSectionAttendanceEntity } from '../../microservices/academics/src/common/entities/section-attendance.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('year-end close-out for the top grade (DynamoDB Local, W1C-2.5)', () => {
  const table = uniqueTableName('year-end');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const [fromAy, targetAy] = [randomUUID(), randomUUID()];
  const [attended, unmeasured] = [randomUUID(), randomUUID()];
  const enrollmentIds = { [attended]: randomUUID(), [unmeasured]: randomUUID() };
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME };
  const ctx = { tenantId, userId: 'fixture-principal', email: 'principal', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1 };
  const years = [
    { yearId: fromAy, schoolId, startDate: '2026-04-14', endDate: '2027-04-13', status: 'active' },
    { yearId: targetAy, schoolId, startDate: '2027-04-14', endDate: '2028-04-12', status: 'planned' },
  ];
  let batch: PromotionBatchService;
  let commit: PromotionCommitService;
  let enrollments: EnrollmentService;

  const put = (Item: unknown) => client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(Item)) }));
  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } }))).Item;
  const everything = async () => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t', ExpressionAttributeValues: { ':t': tenantId },
  }))).Items ?? []);
  const key = (studentId: string) => EntityKeyBuilder.enrollment(schoolId, fromAy, studentId);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const identity: any = {
      getAcademicYears: async () => years,
      getSchool: async () => ({ schoolId, enabledGradeLevels: ['NUR', 'LKG', 'UKG', '1', '9', '10'] }),
      markAcademicYearEnrollmentsClosed: jest.fn().mockResolvedValue(undefined),
    };
    const dataScope: any = { resolveScope: async () => ({ type: 'school' }), isStudentInScope: () => true, checkStudentInScope: async () => true };
    const events: any = new Proxy({}, { get: () => async () => undefined });
    const rules: any = { listPromotionRules: async () => [{ ruleId: 'r-1', passingThresholdPct: 35, minAttendancePct: 75, subjectsRequired: [] }] };
    const audit = new AcademicAuditService(ddb);
    const attendance = new AttendanceService(ddb, events, identity, dataScope);
    batch = new PromotionBatchService(ddb, events, identity, rules, new PromotionEvaluatorService(), attendance);
    commit = new PromotionCommitService(ddb, events, audit);
    enrollments = new EnrollmentService(ddb, identity, dataScope, events, {} as never, audit);
    enrollments.financeWebhooks = { send: jest.fn() } as never;
    (enrollments as any).__identityMock = identity;

    for (const [studentId, name] of [[attended, 'Asha Rai'], [unmeasured, 'Bina Thapa']] as const) {
      await put(createEnrollmentEntity(tenantId, enrollmentIds[studentId], studentId, schoolId, fromAy, {
        gradeLevel: '10', studentName: name, status: 'enrolled', entryDate: '2026-04-14', primarySchool: true, ...meta,
      } as any));
      await put(createResultCardEntity(tenantId, randomUUID(), {
        enrollmentId: enrollmentIds[studentId], studentId, schoolId, academicYearId: fromAy, termId: 'term-final', examId: 'exam-final',
        isTerminalExam: true, isActive: true, totalScore: 80, totalMaxMarks: 100,
        courseScores: [{ courseId: 'c-math', academicSubject: 'Mathematics', isPassing: true }],
        status: 'published', ...meta,
      } as any));
    }
    // Classroom marks only, no school-day rows: four days, the student attended every one.
    for (const [i, date] of ['2026-05-04', '2026-05-05', '2026-05-06', '2026-05-07'].entries()) {
      await put(createSectionAttendanceEntity(tenantId, randomUUID(), attended, schoolId, `section-${i % 2}`, date, {
        academicYearId: fromAy, status: i === 2 ? 'late' : 'present', ...meta,
      } as any));
    }
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (env.TABLE_NAME === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = env.TABLE_NAME;
    jest.restoreAllMocks();
  });

  it('evaluate: the top grade graduates an eligible student on classroom-only attendance; no marked day is a review', async () => {
    const res = await batch.evaluate(schoolId, fromAy, targetAy, '10', {}, ctx);
    expect(res.isFinalGrade).toBe(true);
    const byStudent = new Map(res.results.map((r) => [r.studentId, r]));
    expect(byStudent.get(attended)).toMatchObject({ eligible: true, suggestedDecision: 'graduated', retainedReasons: [], details: { attendancePct: 100 } });
    expect(byStudent.get(unmeasured)).toMatchObject({ eligible: false, retainedReasons: ['attendance_unavailable'], details: { attendancePct: null } });
  });

  it('a dry-run commit lists the outcomes and writes nothing', async () => {
    const before = await everything();
    const res = await commit.commit(schoolId, fromAy, targetAy, {
      dryRun: true,
      decisions: [
        { enrollmentId: enrollmentIds[attended], decision: 'graduated' },
        { enrollmentId: enrollmentIds[unmeasured], decision: 'retained' },
      ],
    }, ctx);
    expect(res).toMatchObject({ dryRun: true, committedCount: 0 });
    expect(res.failures).toBeUndefined();
    expect(res.outcomes).toEqual([
      expect.objectContaining({ studentId: attended, decision: 'graduated', status: 'graduated', gradeLevel: '10' }),
      expect.objectContaining({ studentId: unmeasured, decision: 'retained', status: 'enrolled' }),
    ]);
    expect(await everything()).toEqual(before);
  });

  it('a dry-run close-year lists the year-end outcomes and writes nothing; the real close then graduates them and stamps enrollmentsClosedAt (CF-07)', async () => {
    const identityMock = (enrollments as any).__identityMock;
    const before = await everything();
    const dry = await enrollments.closeAcademicYearEnrollments(schoolId, fromAy, '2027-04-13', ctx, { dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, closed: 2, alreadyClosed: 0, errors: 0, undecided: 2 });
    expect(dry.outcomes!.map((o) => [o.studentId, o.status]).sort()).toEqual([[attended, 'graduated'], [unmeasured, 'graduated']].sort());
    expect(await everything()).toEqual(before);
    expect(identityMock.markAcademicYearEnrollmentsClosed).not.toHaveBeenCalled();

    await expect(enrollments.closeAcademicYearEnrollments(schoolId, fromAy, '2027-04-13', ctx)).resolves.toEqual({
      closed: 2,
      alreadyClosed: 0,
      errors: 0,
      yearCloseStamped: true,
    });
    expect(await get(key(attended))).toMatchObject({ status: 'graduated', exitWithdrawDate: '2027-04-13' });
    expect(await get(key(unmeasured))).toMatchObject({ status: 'graduated' });
    expect(identityMock.markAcademicYearEnrollmentsClosed).toHaveBeenCalledTimes(1);
    expect(identityMock.markAcademicYearEnrollmentsClosed).toHaveBeenCalledWith(
      schoolId,
      fromAy,
      expect.any(String),
      expect.objectContaining({ tenantId, jwtToken: 'jwt' }),
    );

    // B2: when the internal identity stamp fails, close-year surfaces yearCloseStamped=false + warning (never silently swallowed)
    identityMock.markAcademicYearEnrollmentsClosed.mockRejectedValueOnce(new Error('identity 503'));
    const warnRes = await enrollments.closeAcademicYearEnrollments(schoolId, fromAy, '2027-04-13', ctx);
    expect(warnRes).toMatchObject({
      closed: 0,
      alreadyClosed: 2,
      errors: 0,
      yearCloseStamped: false,
      yearCloseStampWarning: expect.stringContaining('could not record enrollmentsClosedAt'),
    });
  });
});
