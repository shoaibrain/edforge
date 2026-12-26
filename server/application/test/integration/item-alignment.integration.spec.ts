/**
 * ACAD-8.B05 (#1255.5): classwork items and exam papers aligned to learning
 * standards over DynamoDB Local, through the real alignment check: catalogue
 * ids are stored and read back, an unknown id writes nothing, null clears.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { ClassworkService } from '../../microservices/academics/src/classwork/classwork.service';
import { ExamCoursesService } from '../../microservices/academics/src/exams/exam-courses.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { StandardAlignmentService } from '../../microservices/academics/src/standards/standard-alignment.service';
import { ContentStandardsService } from '../../microservices/academics/src/standards/content-standards.service';
import { LearningStandardsService } from '../../microservices/academics/src/standards/learning-standards.service';
import { createExamCourseEntity } from '../../microservices/academics/src/common/entities/exam-course.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('classwork and exam alignment (DynamoDB Local, ACAD-8.B05)', () => {
  const table = uniqueTableName('item-alignment');
  const tenantId = randomUUID();
  const [schoolId, sectionId, examId] = [randomUUID(), randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'teacher-1', jwtToken: 'jwt', role: 'User' } as any;
  let classwork: ClassworkService;
  let examCourses: ExamCoursesService;
  let outcome: string;
  const noop = new Proxy({}, { get: () => async () => undefined });

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'on' } });
    for (const level of ['log', 'debug', 'error', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const audit = new AcademicAuditService(ddb);
    const frameworks = new ContentStandardsService(ddb, audit);
    const standards = new LearningStandardsService(ddb, audit, frameworks);
    const ncf = await frameworks.create(schoolId, { title: 'NCF', version: '2076' }, ctx);
    outcome = (await standards.create(schoolId, { contentStandardId: ncf.contentStandardId, learningStandardItemCode: 'SCI.4.1', description: 'Plants' }, ctx)).learningStandardId;
    const alignment = new StandardAlignmentService(ddb);
    classwork = new ClassworkService(ddb, noop as never, { checkSectionWrite: async () => undefined, resolveScope: async () => ({ type: 'school', schoolId }), isSectionInScope: () => true } as never, alignment);
    examCourses = new ExamCoursesService(ddb, noop as never, alignment);
    const now = new Date().toISOString();
    await client.send(new PutCommand({ TableName: table, Item: { tenantId, entityKey: EntityKeyBuilder.exam(schoolId, examId), entityType: 'EXAM', examId, schoolId, status: 'draft', version: 1 } }));
    await client.send(new PutCommand({ TableName: table, Item: createExamCourseEntity(tenantId, 'paper-1', examId, schoolId, {
      courseId: randomUUID(), maxMarks: 100, passingMarks: 32, createdAt: now, createdBy: 'x', updatedAt: now, updatedBy: 'x', version: 1,
    } as never) }));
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

  it('a classwork item stores catalogue ids, refuses an unknown one, and clears on null', async () => {
    const item = await classwork.createItem({ sectionId, schoolId, type: 'assignment', title: 'Parts of a plant', learningStandardIds: [outcome] }, ctx);
    expect(item.learningStandardIds).toEqual([outcome]);
    await expect(classwork.createItem({ sectionId, schoolId, type: 'quiz', title: 'x', learningStandardIds: [randomUUID()] }, ctx)).rejects.toMatchObject({ response: { code: 'LEARNING_STANDARD_UNKNOWN' } });
    expect((await classwork.getSectionClasswork(sectionId, schoolId, ctx)).items.map((i) => i.title)).toEqual(['Parts of a plant']);
    const cleared = await classwork.updateItem(item.itemId, schoolId, sectionId, { learningStandardIds: null }, ctx);
    expect(cleared.learningStandardIds).toBeUndefined();
  });

  it('an exam paper stores catalogue ids', async () => {
    const paper = await examCourses.updateExamCourse(examId, 'paper-1', { learningStandardIds: [outcome] }, ctx, schoolId);
    expect(paper.learningStandardIds).toEqual([outcome]);
    await expect(examCourses.updateExamCourse(examId, 'paper-1', { learningStandardIds: [randomUUID()] }, ctx, schoolId)).rejects.toMatchObject({ response: { code: 'LEARNING_STANDARD_UNKNOWN' } });
  });
});
