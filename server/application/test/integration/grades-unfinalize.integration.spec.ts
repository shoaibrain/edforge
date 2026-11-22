/**
 * ACAD-4.B04 (#1252.4): bulk unfinalize over DynamoDB Local with the real
 * grades and audit services. Every finalized grade of the classroom in the
 * term reopens with its audit row in the same transaction, across query pages;
 * other terms and classrooms stay final; a grade changed after it was read is
 * reported and left as it is.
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

describe('bulk unfinalize (DynamoDB Local, ACAD-4.B04)', () => {
  const table = uniqueTableName('grades-unfinalize');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const sectionId = randomUUID();
  const otherSection = randomUUID();
  const courseId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const ctx = { tenantId, userId: 'fixture-teacher', email: 'teacher@school.test', jwtToken: 'jwt', role: 'User' } as RequestContext;
  const noop = new Proxy({}, { get: () => async () => undefined });
  const scope = { resolveScope: async () => ({ type: 'school', schoolId }), isSectionInScope: () => true, isStudentInScope: () => true };
  const FINAL = 30;
  const students = Array.from({ length: FINAL }, () => randomUUID());
  const open = randomUUID();
  const legacy = randomUUID();
  let ddb: DynamoDBClientService;

  const grade = (studentId: string, fields: Record<string, unknown> = {}, termId = 'term-1', section = sectionId) => {
    const row = createGradeEntity(tenantId, randomUUID(), studentId, schoolId, courseId, termId, 'year-1', {
      sectionId: section, numericGrade: 70, assignments: [], categoryGrades: [], isFinal: true, isPassing: true,
      publishedAt: '2026-11-10T00:00:00.000Z', createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 2, ...fields,
    } as never);
    return row;
  };
  const get = async (studentId: string, termId = 'term-1') =>
    (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: EntityKeyBuilder.grade(studentId, courseId, termId) } }))).Item;
  const audits = async () => ((await client.send(new QueryCommand({
    TableName: table,
    KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
    ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#' },
  }))).Items ?? []);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const legacyRow: Record<string, unknown> = { ...grade(legacy) };
    delete legacyRow.version;
    const rows = [
      ...students.map((s) => grade(s)),
      grade(open, { isFinal: false, publishedAt: undefined }),
      legacyRow,
      grade(students[0], {}, 'term-2'),
      grade(randomUUID(), {}, 'term-1', otherSection),
    ];
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    }
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
  });

  const service = (audit = new AcademicAuditService(ddb)) =>
    new GradesService(ddb, noop as never, noop as never, scope as never, audit);

  it('reopens every finalized grade of the classroom term across pages, each with an audit row; others stay final', async () => {
    const realQuery = ddb.queryGSI.bind(ddb);
    const pageLimits: number[] = [];
    jest.spyOn(ddb, 'queryGSI').mockImplementation(async (...args: Parameters<typeof realQuery>) => {
      args[8] = 7;
      pageLimits.push(7);
      return realQuery(...args);
    });
    const before = (await audits()).length;

    const result = await service().bulkUnfinalizeGrades(sectionId, 'term-1', schoolId, ctx, 'Wrong marks entered');
    jest.mocked(ddb.queryGSI).mockRestore();

    expect(result).toEqual({ unfinalized: FINAL + 1, notFinal: 1, errors: [] });
    expect(pageLimits.length).toBeGreaterThan(1);
    for (const s of [...students, legacy]) {
      const row = await get(s);
      expect(row).toMatchObject({ isFinal: false, updatedBy: 'fixture-teacher' });
      expect(row?.publishedAt).toBeUndefined();
    }
    expect(await get(legacy)).toMatchObject({ version: 1 });
    expect(await get(students[1])).toMatchObject({ version: 3 });
    expect(await get(students[0], 'term-2')).toMatchObject({ isFinal: true });

    const written = (await audits()).slice(before);
    expect(written).toHaveLength(FINAL + 1);
    expect(written[0]).toMatchObject({
      action: 'GRADE_UNFINALIZED', schoolId, changedBy: 'fixture-teacher', reason: 'Wrong marks entered',
      target: { type: 'Grade' }, before: { isFinal: true }, after: { isFinal: false },
    });
  });

  it('a grade changed after it was read is reported, left final, and not audited; the rest reopen', async () => {
    const victim = randomUUID();
    const bystander = randomUUID();
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: [grade(victim, {}, 'term-3'), grade(bystander, {}, 'term-3')]
      .map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    const audit = new AcademicAuditService(ddb);
    const commit = audit.commit.bind(audit);
    jest.spyOn(audit, 'commit').mockImplementation(async (...args: Parameters<typeof commit>) => {
      const key = (args[2][0] as { Update: { Key: { entityKey: string } } }).Update.Key.entityKey;
      if (key === EntityKeyBuilder.grade(victim, courseId, 'term-3')) {
        await client.send(new UpdateCommand({
          TableName: table, Key: { tenantId, entityKey: key },
          UpdateExpression: 'SET version = version + :one', ExpressionAttributeValues: { ':one': 1 },
        }));
      }
      return commit(...args);
    });
    const before = (await audits()).length;

    const result = await service(audit).bulkUnfinalizeGrades(sectionId, 'term-3', schoolId, ctx);

    expect(result.unfinalized).toBe(1);
    expect(result.errors).toEqual([{ studentId: victim, courseId, error: 'The grade changed since it was read; retry.' }]);
    expect(await get(victim, 'term-3')).toMatchObject({ isFinal: true, version: 3 });
    expect(await get(bystander, 'term-3')).toMatchObject({ isFinal: false });
    expect(await audits()).toHaveLength(before + 1);
  });
});
