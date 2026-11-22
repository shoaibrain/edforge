/**
 * ACAD-7.B09 (#1285–#1291, #1296, deriveSchoolAttendance): the academics reads
 * found by the S0 discovery audit, over DynamoDB Local. Each case puts the row
 * that matters after the page the old read stopped at.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { ExamScoresService } from '../../microservices/academics/src/exams/exam-scores.service';
import { PromotionBatchService } from '../../microservices/academics/src/promotion/promotion-batch.service';
import { PromotionRulesService } from '../../microservices/academics/src/promotion-rules/promotion-rules.service';
import { BoardExamsService } from '../../microservices/academics/src/board-exams/board-exams.service';
import { SchoolAttendancDerivationService } from '../../microservices/academics/src/common/services/school-attendance-derivation.service';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { createSectionAttendanceEntity } from '../../microservices/academics/src/common/entities/section-attendance.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

const id = (n: number, prefix = '00000000') => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('S0 discovery gaps (DynamoDB Local, ACAD-7.B09)', () => {
  const table = uniqueTableName('discovery-gaps');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const yearId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'op', jwtToken: 'jwt' } as any;
  const events = new Proxy({}, { get: () => () => Promise.resolve() }) as any;
  let ddb: DynamoDBClientService;

  async function putAll(items: Record<string, unknown>[]) {
    for (let i = 0; i < items.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) } }));
    }
  }

  const enrollment = (n: number, gradeLevel: string) =>
    createEnrollmentEntity(tenantId, id(n, 'eeeeeeee'), id(n, 'aaaaaaaa'), schoolId, yearId, {
      gradeLevel, status: 'enrolled', entryDate: '2026-04-14', enrollmentDate: '2026-04-14', startDate: '2026-04-14',
      studentName: `Student ${n}`, createdAt: 'x', updatedAt: 'x', createdBy: 's', updatedBy: 's', version: 1,
    } as any);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    // 600 enrollments: grades 10, 11, 12 sort before 9; the last ones are grade 1 and 9.
    const grades = (n: number) => (n < 150 ? '10' : n < 300 ? '11' : n < 450 ? '12' : n < 590 ? '9' : '1');
    await putAll(Array.from({ length: 600 }, (_, n) => enrollment(n, grades(n)) as unknown as Record<string, unknown>));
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

  describe('exam scores (#1285, #1286, #1287)', () => {
    const examId = randomUUID();
    const lastCourse = id(119, 'cccccccc');
    beforeAll(async () => {
      await client.send(new PutCommand({ TableName: table, Item: {
        tenantId, entityKey: EntityKeyBuilder.exam(schoolId, examId), entityType: 'EXAM', examId, schoolId,
        status: 'scheduled', academicYearId: yearId, termId: randomUUID(), isActive: true,
      } }));
      await putAll(Array.from({ length: 120 }, (_, n) => ({
        tenantId, entityKey: EntityKeyBuilder.examCourse(examId, id(n, 'cccccccc')), entityType: 'EXAM_COURSE',
        examCourseId: id(n, 'cccccccc'), examId, schoolId, maxMarks: 100,
        gsi2pk: `exam#${examId}`, gsi2sk: `course#C${String(n).padStart(3, '0')}`,
      })));
      // 1,100 scores of another submission that sort before the retried one.
      await putAll(Array.from({ length: 1100 }, (_, n) => ({
        tenantId, entityKey: `EXAM_SCORE#${examId}#${id(n, '11111111')}`, entityType: 'EXAM_SCORE', examId, schoolId,
        examCourseId: id(0, 'cccccccc'), enrollmentId: id(n, '22222222'), correlationId: randomUUID(),
        gsi1pk: `tenant#${tenantId}#school#${schoolId}`, gsi1sk: `exam-score#${examId}#${id(0, 'cccccccc')}#${id(n, '22222222')}`,
      })));
    });

    it('a single score carries the enrollment\'s student, resolved from a later page; an unknown one is refused under enforce', async () => {
      const svc = new ExamScoresService(ddb, events);
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadExamScoreEnrollment: 'enforce' } });
      const score = await svc.recordScore(examId, { examCourseId: lastCourse, enrollmentId: id(599, 'eeeeeeee'), rawScore: 40 }, ctx);
      expect(score.studentId).toBe(id(599, 'aaaaaaaa'));
      await expect(svc.recordScore(examId, { examCourseId: lastCourse, enrollmentId: randomUUID(), rawScore: 40 }, ctx))
        .rejects.toMatchObject({ response: { code: 'EXAM_SCORE_ENROLLMENT_NOT_FOUND' } });
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadExamScoreEnrollment: 'off' } });
      const legacy = await svc.recordScore(examId, { examCourseId: lastCourse, enrollmentId: randomUUID(), rawScore: 40 }, ctx);
      expect(legacy.studentId).toBe('unknown');
    });

    it('bulk validates a course past the first 100, stamps each student, and a retry past 1,000 rows is recognised', async () => {
      const svc = new ExamScoresService(ddb, events);
      const correlationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      const scores = [
        { examCourseId: lastCourse, enrollmentId: id(598, 'eeeeeeee'), rawScore: 50 },
        { examCourseId: lastCourse, enrollmentId: id(597, 'eeeeeeee'), rawScore: 60 },
      ];
      const first = await svc.recordBulk(examId, schoolId, { correlationId, scores }, ctx);
      expect(first).toMatchObject({ totalCreated: 2, totalFailed: 0, alreadyProcessed: false });
      const written = await client.send(new QueryCommand({
        TableName: table, IndexName: 'GSI1', KeyConditionExpression: 'gsi1pk = :p AND begins_with(gsi1sk, :s)',
        ExpressionAttributeValues: { ':p': `tenant#${tenantId}#school#${schoolId}`, ':s': `exam-score#${examId}#${lastCourse}#${id(598, 'eeeeeeee')}` },
      }));
      expect(written.Items?.[0]?.studentId).toBe(id(598, 'aaaaaaaa'));

      const again = await svc.recordBulk(examId, schoolId, { correlationId, scores }, ctx);
      expect(again).toMatchObject({ alreadyProcessed: true, totalSkipped: 2, totalCreated: 0 });
      await expect(svc.recordBulk(examId, schoolId, { correlationId, scores: [scores[0], { ...scores[1], enrollmentId: id(596, 'eeeeeeee') }] }, ctx))
        .rejects.toMatchObject({ response: { errorCode: 'BULK_PARTIAL_RETRY_NOT_SUPPORTED' } });
      await expect(svc.recordBulk(examId, schoolId, { correlationId: randomUUID(), scores: [{ ...scores[0], examCourseId: randomUUID() }] }, ctx))
        .rejects.toMatchObject({ response: { errorCode: 'EXAM_COURSE_NOT_FOUND' } });
    });
  });

  describe('promotion (#1288, #1289, #1291)', () => {
    const batch = () => new PromotionBatchService(ddb, events, {} as any, {} as any, {} as any, {} as any) as any;

    it('the grade 1 cohort is exactly grade 1 across pages, and requested ids outside it are reported', async () => {
      const { cohort, missingEnrollmentIds } = await batch().fetchCohort(client, tenantId, schoolId, yearId, '1', undefined);
      expect(cohort).toHaveLength(10);
      expect(new Set(cohort.map((e: any) => e.gradeLevel))).toEqual(new Set(['1']));
      expect(missingEnrollmentIds).toEqual([]);
      const picked = await batch().fetchCohort(client, tenantId, schoolId, yearId, '1', [id(595, 'eeeeeeee'), id(5, 'eeeeeeee'), randomUUID()]);
      expect(picked.cohort.map((e: any) => e.enrollmentId)).toEqual([id(595, 'eeeeeeee')]);
      expect(picked.missingEnrollmentIds).toHaveLength(2);
    });

    it('a terminal card after 60 non-terminal cards reaches the evaluator', async () => {
      const enrollmentId = id(599, 'eeeeeeee');
      await putAll([
        ...Array.from({ length: 60 }, (_, n) => ({
          tenantId, entityKey: `RESULT_CARD#${n}`, entityType: 'RESULT_CARD', enrollmentId, cardId: `c${n}`, isTerminalExam: false,
          gsi2pk: `enrollment#${enrollmentId}`, gsi2sk: `result-card#a${String(n).padStart(3, '0')}`,
        })),
        { tenantId, entityKey: 'RESULT_CARD#terminal', entityType: 'RESULT_CARD', enrollmentId, cardId: 'terminal', isTerminalExam: true, isActive: true,
          gsi2pk: `enrollment#${enrollmentId}`, gsi2sk: 'result-card#z' },
      ]);
      const cards = await batch().fetchTerminalResultCards(client, tenantId, enrollmentId);
      expect(cards.map((c: any) => c.cardId)).toEqual(['terminal']);
    });

    it('an active rule after 120 inactive ones is found and nothing is seeded', async () => {
      const gsi1pk = `tenant#${tenantId}#school#${schoolId}`;
      const rule = (n: number, isActive: boolean) => ({
        tenantId, entityKey: `PROMOTION_RULE#${schoolId}#${n}`, entityType: 'PROMOTION_RULE', ruleId: id(n, '33333333'), schoolId,
        gradeLevel: '7', isActive, passingThresholdPct: 35, minAttendancePct: 80, subjectsRequired: [], archetypeDefaulted: false,
        version: 1, createdAt: 'x', updatedAt: 'x', gsi1pk, gsi1sk: `promotion-rule#7#${id(n, '33333333')}`,
      });
      await putAll([...Array.from({ length: 120 }, (_, n) => rule(n, false)), rule(500, true)]);
      const rules = new PromotionRulesService(ddb, events);
      const seed = jest.spyOn(rules, 'ensureDefaultRule');
      const listed = await rules.listPromotionRules({ schoolId, gradeLevel: '7' }, ctx);
      expect(listed.map((r) => r.ruleId)).toEqual([id(500, '33333333')]);
      expect(seed).not.toHaveBeenCalled();
    });
  });

  it('board exams past the first 1 MB page are listed and not reseeded (#1296)', async () => {
    const pad = 'x'.repeat(3000);
    await putAll(Array.from({ length: 400 }, (_, n) => ({
      tenantId, entityKey: `BOARD_EXAM#${schoolId}#${String(n).padStart(4, '0')}`, entityType: 'BOARD_EXAM', schoolId, examType: `T${n}`, pad,
    })));
    const svc = new BoardExamsService(ddb, {} as any);
    const seed = jest.spyOn(svc, 'getOrSeedBoardExams');
    expect(await svc.listBoardExams(schoolId, ctx)).toHaveLength(400);
    expect(seed).not.toHaveBeenCalled();
  });

  it('a student\'s school day is derived from their own section record when the school has 150 others first', async () => {
    const date = '2026-11-18';
    const sectionId = randomUUID();
    const row = (studentId: string) => createSectionAttendanceEntity(tenantId, randomUUID(), studentId, schoolId, sectionId, date, {
      status: 'present', academicYearId: yearId, studentName: 'S', courseName: 'C', createdAt: 'x', updatedAt: 'x', createdBy: 's', updatedBy: 's', version: 1,
    } as any);
    const target = 'ffffffff-0000-4000-8000-000000000001';
    await putAll([...Array.from({ length: 150 }, (_, n) => row(id(n, '44444444'))), row(target)] as unknown as Record<string, unknown>[]);
    const svc = new SchoolAttendancDerivationService(ddb, { resolveEffectivePolicy: jest.fn().mockRejectedValue(new Error('none')) } as any);
    const derived = await svc.deriveSchoolAttendance(tenantId, target, schoolId, date, 'jwt', 'op');
    expect(derived?.status).toBe('present');
    expect(derived?.studentId).toBe(target);
  });
});
