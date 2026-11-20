/**
 * ACAD-4.B03 (#1252.3): edit or delete an assessment after marks exist, over
 * DynamoDB Local with the real grades and audit services. Every grade of the
 * classroom term holding the assessment changes and is recalculated, each with
 * its audit row in the same transaction; other courses and classrooms are left
 * alone; a finalized grade or term, and points below a saved mark, refuse the
 * whole change before anything is written.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { GradesService } from '../../microservices/academics/src/grades/grades.service';
import { createGradeEntity } from '../../microservices/academics/src/common/entities/grade.entity';
import { EntityKeyBuilder, type RequestContext } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('edit or delete an assessment (DynamoDB Local, ACAD-4.B03)', () => {
  const table = uniqueTableName('assessment-edit');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const oldFlags = process.env.CORE_FLAGS_JSON;
  const ctx = { tenantId, userId: 'fixture-teacher', email: 'teacher@school.test', jwtToken: 'jwt', role: 'User' } as RequestContext;
  const noop = new Proxy({}, { get: () => async () => undefined });
  const scope = { resolveScope: async () => ({ type: 'school', schoolId }), isSectionInScope: () => true, isStudentInScope: () => true };
  let ddb: DynamoDBClientService;

  const quiz = (id: string, earnedPoints?: number, extra: object = {}) => ({
    assignmentId: id, assignmentName: 'Quiz 1', assignmentType: 'quiz', possiblePoints: 10, dueDate: '2026-11-10',
    ...(earnedPoints !== undefined && { earnedPoints, percentage: earnedPoints * 10 }), ...extra,
  });
  const test = { assignmentId: 'test-1', assignmentName: 'Test', assignmentType: 'test', possiblePoints: 50, earnedPoints: 40, percentage: 80 };

  /** A classroom term: students holding the quiz with these marks, plus the test; and decoys elsewhere. */
  async function classroom(marks: Array<number | undefined>, fields: object = {}) {
    const sectionId = randomUUID();
    const courseId = randomUUID();
    const assessment = randomUUID();
    const students = marks.map(() => randomUUID());
    const grade = (studentId: string, assignments: object[], course = courseId, section = sectionId) => createGradeEntity(
      tenantId, randomUUID(), studentId, schoolId, course, 'term-1', 'year-1', {
        sectionId: section, numericGrade: 0, assignments, categoryGrades: [], isFinal: false, isPassing: true,
        createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1, ...fields,
      } as never,
    );
    const rows = [
      ...students.map((s, i) => grade(s, [quiz(assessment, marks[i]), test])),
      grade(randomUUID(), [quiz(assessment, 9)], randomUUID()),
      grade(randomUUID(), [quiz(assessment, 9)], courseId, randomUUID()),
    ];
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    const ref = { schoolId, sectionId, courseId, termId: 'term-1' };
    const get = async (studentId: string) =>
      (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: EntityKeyBuilder.grade(studentId, courseId, 'term-1') } }))).Item!;
    return { ref, assessment, students, rows, get };
  }

  const audits = async (assessment?: string) => ((await client.send(new QueryCommand({
    TableName: table,
    KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
    ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#' },
  }))).Items ?? []).filter((a) => !assessment || String(a.target?.id).endsWith(`#${assessment}`));
  const untouched = async (rows: Array<{ entityKey: string }>) => {
    for (const row of rows.slice(-2)) {
      const item = (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: row.entityKey } }))).Item!;
      expect(item.assignments[0]).toMatchObject({ assignmentName: 'Quiz 1', possiblePoints: 10 });
      expect(item.version).toBe(1);
    }
  };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
    if (oldFlags === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = oldFlags;
  });

  beforeEach(() => { process.env.CORE_FLAGS_JSON = '{}'; });

  const grades = () => new GradesService(ddb, noop as never, { getDefaultPolicyEntity: async () => null } as never, scope as never, new AcademicAuditService(ddb));

  it('rename, new points and due date reach every grade holding it, recalculated and audited; others untouched', async () => {
    const c = await classroom([8, undefined, 5]);

    const result = await grades().updateAssessment(c.assessment, { ...c.ref, assignmentName: 'Quiz 1 (fixed)', possiblePoints: 20, dueDate: null }, ctx);

    expect(result).toEqual({ assignmentId: c.assessment, changed: 3, errors: [] });
    const first = await c.get(c.students[0]);
    expect(first.assignments[0]).toEqual(expect.objectContaining({ assignmentId: c.assessment, assignmentName: 'Quiz 1 (fixed)', possiblePoints: 20, earnedPoints: 8, percentage: 40 }));
    expect(first.assignments[0].dueDate).toBeUndefined();
    expect(first.assignments[1]).toMatchObject({ assignmentId: 'test-1', possiblePoints: 50 });
    expect(first).toMatchObject({ numericGrade: 68.57, version: 2, updatedBy: 'fixture-teacher' });
    expect((await c.get(c.students[1])).numericGrade).toBe(80);
    await untouched(c.rows);

    const written = await audits(c.assessment);
    expect(written).toHaveLength(3);
    expect(written[0]).toMatchObject({
      action: 'ASSESSMENT_UPDATED', schoolId, target: { type: 'GradebookEntry' },
      before: { assignmentName: 'Quiz 1', possiblePoints: 10, dueDate: '2026-11-10' },
      after: { assignmentName: 'Quiz 1 (fixed)', possiblePoints: 20, dueDate: null },
    });
  });

  it('points below a saved mark refuse the whole change; nothing is written', async () => {
    const c = await classroom([8, 3]);
    const before = (await audits()).length;
    await expect(grades().updateAssessment(c.assessment, { ...c.ref, possiblePoints: 5 }, ctx)).rejects.toMatchObject({
      status: 400, response: { code: 'ASSESSMENT_POINTS_BELOW_MARK', meta: { studentIds: [c.students[0]] } },
    });
    expect((await c.get(c.students[1])).version).toBe(1);
    expect(await audits()).toHaveLength(before);
  });

  it('delete removes the assessment and its marks from every grade holding it, recalculated and audited', async () => {
    const c = await classroom([2, 10]);

    expect(await grades().deleteAssessment(c.assessment, c.ref, ctx)).toEqual({ assignmentId: c.assessment, changed: 2, errors: [] });

    const first = await c.get(c.students[0]);
    expect(first.assignments.map((a: { assignmentId: string }) => a.assignmentId)).toEqual(['test-1']);
    expect(first.numericGrade).toBe(80);
    await untouched(c.rows);
    const written = await audits(c.assessment);
    expect(written.map((a) => a.action)).toEqual(['ASSESSMENT_DELETED', 'ASSESSMENT_DELETED']);
    expect(written.map((a) => a.before.earnedPoints).sort()).toEqual([10, 2]);
    expect(written[0]).toMatchObject({ before: { possiblePoints: 10 }, after: { numericGrade: 80 } });
  });

  it('a finalized grade refuses with GRADE_FINALIZED before anything is written', async () => {
    const c = await classroom([4, 6]);
    await client.send(new UpdateCommand({
      TableName: table, Key: { tenantId, entityKey: EntityKeyBuilder.grade(c.students[1], c.ref.courseId, 'term-1') },
      UpdateExpression: 'SET isFinal = :t', ExpressionAttributeValues: { ':t': true },
    }));
    await expect(grades().deleteAssessment(c.assessment, c.ref, ctx)).rejects.toMatchObject({
      status: 409, response: { code: 'GRADE_FINALIZED', meta: { studentIds: [c.students[1]] } },
    });
    expect((await c.get(c.students[0])).assignments).toHaveLength(2);
  });

  it('enforce: a finalized term refuses with TERM_FINALIZED', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTermCourseLock: 'enforce' } });
    const c = await classroom([4], { isFinal: true });
    await expect(grades().updateAssessment(c.assessment, { ...c.ref, assignmentName: 'X' }, ctx))
      .rejects.toMatchObject({ status: 409, response: { code: 'TERM_FINALIZED' } });
  });

  it('an assessment no grade holds is 404 ASSESSMENT_NOT_FOUND', async () => {
    const c = await classroom([4]);
    await expect(grades().deleteAssessment(randomUUID(), c.ref, ctx)).rejects.toMatchObject({ status: 404, response: { code: 'ASSESSMENT_NOT_FOUND' } });
  });

  it('a grade changed after it was read is reported and left as it is; the rest change', async () => {
    const c = await classroom([4, 6]);
    const audit = new AcademicAuditService(ddb);
    const commit = audit.commit.bind(audit);
    const victim = EntityKeyBuilder.grade(c.students[0], c.ref.courseId, 'term-1');
    jest.spyOn(audit, 'commit').mockImplementation(async (...args: Parameters<typeof commit>) => {
      if ((args[2][0] as { Update: { Key: { entityKey: string } } }).Update.Key.entityKey === victim) {
        await client.send(new UpdateCommand({
          TableName: table, Key: { tenantId, entityKey: victim }, UpdateExpression: 'SET version = version + :one', ExpressionAttributeValues: { ':one': 1 },
        }));
      }
      return commit(...args);
    });
    const service = new GradesService(ddb, noop as never, { getDefaultPolicyEntity: async () => null } as never, scope as never, audit);

    const result = await service.updateAssessment(c.assessment, { ...c.ref, assignmentName: 'Renamed' }, ctx);

    expect(result).toEqual({ assignmentId: c.assessment, changed: 1, errors: [{ studentId: c.students[0], error: 'The grade changed since it was read; retry.' }] });
    expect((await c.get(c.students[0])).assignments[0].assignmentName).toBe('Quiz 1');
    expect((await c.get(c.students[1])).assignments[0].assignmentName).toBe('Renamed');
  });
});
