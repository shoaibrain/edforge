/**
 * ACAD-4.B07 (#1265.2): a finalized classroom term refuses new marks with
 * TERM_FINALIZED, and 4.B04 bulk unfinalize lifts it, over DynamoDB Local with
 * the real grades and audit services. The one finalized grade sits behind
 * many open ones in other classrooms of the same course and term, so a lock
 * read that stops at the first page would miss it.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { GradesService } from '../../microservices/academics/src/grades/grades.service';
import { termFinalized } from '../../microservices/academics/src/common/section-state';
import { createGradeEntity } from '../../microservices/academics/src/common/entities/grade.entity';
import { createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { createSectionEnrollmentEntity } from '../../microservices/academics/src/common/entities/section-enrollment.entity';
import type { RequestContext } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('finalized term lock (DynamoDB Local, ACAD-4.B07)', () => {
  const table = uniqueTableName('term-lock');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const sectionId = randomUUID();
  const courseId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const oldFlags = process.env.CORE_FLAGS_JSON;
  const ctx = { tenantId, userId: 'fixture-teacher', email: 'teacher@school.test', jwtToken: 'jwt', role: 'User' } as RequestContext;
  const noop = new Proxy({}, { get: () => async () => undefined });
  const scope = { resolveScope: async () => ({ type: 'school', schoolId }), isSectionInScope: () => true, isStudentInScope: () => true, checkStudentInScope: async () => true };
  const finalStudent = randomUUID();
  const lateStudent = randomUUID();
  let ddb: DynamoDBClientService;

  const grade = (section: string, isFinal: boolean, termId = 'term-1', studentId = randomUUID()) => createGradeEntity(
    tenantId, randomUUID(), studentId, schoolId, courseId, termId, 'year-1', {
      sectionId: section, numericGrade: 60, assignments: [], categoryGrades: [], isFinal, isPassing: true,
      createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1,
    } as never,
  );

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const rows = [
      ...Array.from({ length: 40 }, () => grade(randomUUID(), true)),
      ...Array.from({ length: 40 }, () => grade(sectionId, true, 'term-10')),
      grade(sectionId, true, 'term-1', finalStudent),
      // #1532 — a mark names a real classroom of its course, with the student on the roster.
      createSectionEntity(tenantId, sectionId, schoolId, {
        courseId, academicYearId: 'year-1', sectionNumber: 'A', primaryTeacherId: 't', maxEnrollment: 30, currentEnrollment: 1,
        isActive: true, createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1,
      } as never),
      createSectionEnrollmentEntity(tenantId, schoolId, sectionId, lateStudent, { courseId, academicYearId: 'year-1', enrolledBy: 'op' }),
    ];
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    }
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTermCourseLock: 'enforce' } });
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
    if (oldFlags === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = oldFlags;
  });

  const grades = () => new GradesService(ddb, noop as never, { getDefaultPolicyEntity: async () => null } as never, scope as never, new AcademicAuditService(ddb));
  const record = () => grades().recordBulkGrades({
    schoolId, sectionId, courseId, courseName: 'Maths', termId: 'term-1', academicYearId: 'year-1', teacherId: 't',
    assignment: { assignmentName: 'Late quiz', assignmentType: 'quiz', possiblePoints: 10 },
    grades: [{ studentId: lateStudent, earnedPoints: 4 }],
  } as never, ctx);

  it('reads every page for the classroom\'s finalized grade, and not another term or classroom', async () => {
    const realQuery = ddb.queryGSI.bind(ddb);
    let pages = 0;
    jest.spyOn(ddb, 'queryGSI').mockImplementation(async (...args: Parameters<typeof realQuery>) => {
      pages++;
      args[8] = 10;
      return realQuery(...args);
    });
    expect(await termFinalized(ddb, ctx, schoolId, sectionId, courseId, 'term-1')).toBe(true);
    // Rows sharing a sort key come back in no set order, so paging is measured
    // on a read that must walk every page: a classroom with no final grade.
    pages = 0;
    expect(await termFinalized(ddb, ctx, schoolId, randomUUID(), courseId, 'term-1')).toBe(false);
    expect(pages).toBeGreaterThan(1);
    expect(await termFinalized(ddb, ctx, schoolId, sectionId, courseId, 'term-2')).toBe(false);
    jest.mocked(ddb.queryGSI).mockRestore();
  });

  it('enforce: a new mark in the finalized term is refused; after bulk unfinalize it is recorded', async () => {
    await expect(record()).rejects.toMatchObject({ status: 409, response: { code: 'TERM_FINALIZED', meta: { sectionId, courseId, termId: 'term-1' } } });

    expect(await grades().bulkUnfinalizeGrades(sectionId, 'term-1', schoolId, ctx, 'Late quiz to add')).toMatchObject({ unfinalized: 1, errors: [] });

    expect(await record()).toEqual({ recorded: 1, errors: [] });
  });
});
