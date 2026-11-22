/**
 * ACAD-8.B06 (#1255.6): standards coverage over DynamoDB Local. A course
 * aligned to a band; 1,200 classwork items in its section (three pages of 500) (only a few tagged,
 * across pages), a draft that does not count, an exam paper, and another
 * year's section that does not count.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { ContentStandardsService } from '../../microservices/academics/src/standards/content-standards.service';
import { LearningStandardsService } from '../../microservices/academics/src/standards/learning-standards.service';
import { StandardsImportService } from '../../microservices/academics/src/standards/standards-import.service';
import { StandardsCoverageService } from '../../microservices/academics/src/standards/standards-coverage.service';
import { createCourseEntity, createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { createClassworkItemEntity } from '../../microservices/academics/src/common/entities/classwork.entity';
import { createExamCourseEntity } from '../../microservices/academics/src/common/entities/exam-course.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('standards coverage (DynamoDB Local, ACAD-8.B06)', () => {
  const table = uniqueTableName('standards-coverage');
  const tenantId = randomUUID();
  const [schoolId, year, oldYear, examId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'head-1', jwtToken: 'jwt', role: 'User' } as any;
  let coverage: StandardsCoverageService;
  let ids: Record<string, string>;

  const put = async (items: object[]) => {
    for (let i = 0; i < items.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) } }));
    }
  };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'on' } });
    for (const level of ['log', 'debug', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const audit = new AcademicAuditService(ddb);
    const frameworks = new ContentStandardsService(ddb, audit);
    const standards = new LearningStandardsService(ddb, audit, frameworks);
    const ncf = await frameworks.create(schoolId, { title: 'NCF', version: '2076' }, ctx);
    const imported = await new StandardsImportService(ddb, audit, frameworks, standards).import(schoolId, ncf.contentStandardId, { format: 'json', standards: [
      { learningStandardItemCode: 'SCI.B2', description: 'Band' },
      ...[1, 2, 3].map((n) => ({ learningStandardItemCode: `SCI.4.${n}`, description: `Grade 4 outcome ${n}`, gradeLevels: ['4'], parentLearningStandardItemCode: 'SCI.B2' })),
      { learningStandardItemCode: 'SCI.5.1', description: 'Grade 5 outcome', gradeLevels: ['5'], parentLearningStandardItemCode: 'SCI.B2' },
    ] }, ctx);
    ids = Object.fromEntries(imported.items.map((i) => [i.learningStandardItemCode, i.learningStandardId]));
    coverage = new StandardsCoverageService(ddb, standards);

    const meta = { createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1 };
    const course = createCourseEntity(tenantId, randomUUID(), schoolId, { courseCode: 'SCI', courseName: 'Science', gradeLevels: ['4', '5'], credits: 1, subjectArea: 'science', courseType: 'required', typicalDuration: 'year', isActive: true, learningStandardIds: [ids['SCI.B2']], ...meta } as never);
    const section = (academicYearId: string) => createSectionEntity(tenantId, randomUUID(), schoolId, { courseId: course.courseId, academicYearId, sectionNumber: 'A', primaryTeacherId: 't', maxEnrollment: 30, currentEnrollment: 0, isActive: true, ...meta } as never);
    const [now, before] = [section(year), section(oldYear)];
    const item = (sectionId: string, n: number, status: 'published' | 'draft', learningStandardIds?: string[]) =>
      createClassworkItemEntity(tenantId, randomUUID(), schoolId, sectionId, { type: 'assignment', title: `Item ${n}`, sortOrder: n, status, learningStandardIds, createdBy: 'op' });
    const items = Array.from({ length: 1200 }, (_, n) => item(now.sectionId, n, 'published', n === 7 ? [ids['SCI.4.1']] : n === 1199 ? [ids['SCI.4.2']] : undefined));
    items.push(item(now.sectionId, 1200, 'draft', [ids['SCI.4.3']]), item(before.sectionId, 0, 'published', [ids['SCI.4.3']]));
    await put([course, now, before, ...items,
      { tenantId, entityKey: EntityKeyBuilder.exam(schoolId, examId), entityType: 'EXAM', examId, schoolId, academicYearId: year, status: 'published', version: 1 },
      createExamCourseEntity(tenantId, randomUUID(), examId, schoolId, { courseId: course.courseId, maxMarks: 100, passingMarks: 32, learningStandardIds: [ids['SCI.5.1']], ...meta } as never),
    ]);
  }, 60_000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.restoreAllMocks();
  });

  it('counts aligned and assessed outcomes per grade from every page of the year\'s evidence', async () => {
    const res = await coverage.coverage({ schoolId, academicYearId: year }, ctx);
    expect(res.courses.map((r) => [r.gradeLevel, r.aligned, r.assessed])).toEqual([['4', 3, 2], ['5', 1, 1]]);
    expect(res.courses[0].assessedOutcomeIds.sort()).toEqual([ids['SCI.4.1'], ids['SCI.4.2']].sort());
    expect(res.courses[0].evidence).toEqual({ classworkItems: 2, examPapers: 1 });
    expect((await coverage.coverage({ schoolId, academicYearId: oldYear, gradeLevel: '4' }, ctx)).courses[0]).toMatchObject({ aligned: 3, assessed: 1 });
  }, 30_000);
});
