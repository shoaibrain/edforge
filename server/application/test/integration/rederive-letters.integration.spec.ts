/**
 * ACAD-4.B06 (#1249.4): the queued re-derivation over DynamoDB Local with the
 * real grading-policy service, outbox and worker handler. A band change on the
 * default policy queues one item with the policy write; delivering it moves
 * every non-final grade of the school to the new bands across query pages,
 * keeps finalized grades and other schools as they are, and under warn writes
 * nothing.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { NEB_POLICY } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { GradingPolicyService } from '../../microservices/academics/src/grades/grading-policy.service';
import { GradeLetterRederiver, REDERIVE_GRADE_LETTERS } from '../../microservices/academics/src/grades/letter-rederive';
import { createGradeEntity } from '../../microservices/academics/src/common/entities/grade.entity';
import { createGradingPolicyEntity } from '../../microservices/academics/src/common/entities/grading-policy.entity';
import { EntityKeyBuilder, type RequestContext } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('re-derive letters after a policy change (DynamoDB Local, ACAD-4.B06)', () => {
  const table = uniqueTableName('rederive-letters');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const otherSchool = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const oldFlags = process.env.CORE_FLAGS_JSON;
  const ctx = { tenantId, userId: 'fixture-principal', email: '', jwtToken: 'jwt', role: 'User' } as RequestContext;
  const noop = new Proxy({}, { get: () => async () => undefined });
  const OPEN = 30;
  let ddb: DynamoDBClientService;
  let policyId: string;

  const legacyBands = [
    { letter: 'A', minPercentage: 90, maxPercentage: 100, gpaPoints: 4, isPassing: true },
    { letter: 'B', minPercentage: 80, maxPercentage: 89.99, gpaPoints: 3, isPassing: true },
    { letter: 'C', minPercentage: 70, maxPercentage: 79.99, gpaPoints: 2, isPassing: true },
    { letter: 'D', minPercentage: 60, maxPercentage: 69.99, gpaPoints: 1, isPassing: true },
    { letter: 'F', minPercentage: 0, maxPercentage: 59.99, gpaPoints: 0, isPassing: false },
  ];
  const grade = (school: string, isFinal: boolean, studentId = randomUUID()) => createGradeEntity(
    tenantId, randomUUID(), studentId, school, 'course-1', 'term-1', 'year-1', {
      numericGrade: 55, letterGrade: 'F', gpaPoints: 0, isPassing: false, isFinal, categoryGrades: [],
      assignments: [{ assignmentId: 'q', assignmentName: 'Quiz', assignmentType: 'quiz', possiblePoints: 100, earnedPoints: 55 }],
      createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1,
    } as never,
  );
  const open = Array.from({ length: OPEN }, () => grade(schoolId, false));
  const final = grade(schoolId, true);
  const elsewhere = grade(otherSchool, false);
  const read = async (row: { entityKey: string }) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: row.entityKey } }))).Item!;
  const outboxItems = async () => ((await client.send(new QueryCommand({
    TableName: table,
    KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
    ExpressionAttributeValues: { ':t': tenantId, ':p': 'OUTBOX#' },
  }))).Items ?? []).filter((i) => i.kind === REDERIVE_GRADE_LETTERS);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const policy = createGradingPolicyEntity(tenantId, randomUUID(), schoolId, {
      policyName: 'Standard', gpaScale: '4.0', letterGrades: legacyBands as never, categoryWeights: [{ categoryId: 'c', categoryName: 'C', weight: 100 }] as never,
      roundingRule: 'nearest', minimumPassingGrade: 60, isDefault: true, createdBy: 'op',
    });
    policyId = policy.policyId;
    await client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(policy)) }));
    const rows = [...open, final, elsewhere];
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    }
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    jest.spyOn(ddb, 'getClientForJob').mockResolvedValue(client);
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
    if (oldFlags === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = oldFlags;
  });

  const setMode = (mode: string) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadRederiveLetters: mode } }); };

  it('a band change on the default policy queues one item in the same write', async () => {
    setMode('enforce');
    await new GradingPolicyService(ddb, noop as never)
      .updateGradingPolicy(policyId, schoolId, { letterGrades: NEB_POLICY.letterGrades, minimumPassingGrade: 35 } as never, ctx);

    const policy = await read({ entityKey: EntityKeyBuilder.gradingPolicy(schoolId, policyId) });
    expect(policy).toMatchObject({ minimumPassingGrade: 35, version: 2 });
    const items = await outboxItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ status: 'pending', payload: { schoolId, policyId } });
  });

  it('warn: delivery counts the grades that would change and writes nothing', async () => {
    setMode('warn');
    const [item] = await outboxItems();
    const outcome = await new GradeLetterRederiver(ddb).handle(item as never);
    expect(outcome).toEqual({ mode: 'warn', checked: OPEN, changed: OPEN });
    expect(await read(open[0])).toMatchObject({ letterGrade: 'F', version: 1 });
  });

  it('enforce: every non-final grade of the school moves to the new bands across pages; final and other schools keep theirs', async () => {
    setMode('enforce');
    const [item] = await outboxItems();
    const real = ddb.queryGSI.bind(ddb);
    let pages = 0;
    jest.spyOn(ddb, 'queryGSI').mockImplementation(async (...args: Parameters<typeof real>) => {
      pages++;
      args[8] = 7;
      return real(...args);
    });

    const outcome = await new GradeLetterRederiver(ddb).handle(item as never);
    jest.mocked(ddb.queryGSI).mockRestore();

    expect(outcome).toEqual({ mode: 'enforce', checked: OPEN, changed: OPEN });
    expect(pages).toBeGreaterThan(1);
    for (const row of open) expect(await read(row)).toMatchObject({ numericGrade: 55, letterGrade: 'C+', gpaPoints: 2.4, isPassing: true, version: 2 });
    expect(await read(final)).toMatchObject({ letterGrade: 'F', gpaPoints: 0, isPassing: false, version: 1 });
    expect(await read(elsewhere)).toMatchObject({ letterGrade: 'F', version: 1 });

    expect(await new GradeLetterRederiver(ddb).handle(item as never)).toEqual({ mode: 'enforce', checked: OPEN, changed: 0 });
  });

  it('an item for a policy that is no longer the default is skipped', async () => {
    setMode('enforce');
    const stale = createGradingPolicyEntity(tenantId, randomUUID(), schoolId, {
      policyName: 'Old', gpaScale: '4.0', letterGrades: legacyBands as never, categoryWeights: [] as never,
      roundingRule: 'nearest', minimumPassingGrade: 60, isDefault: false, createdBy: 'op',
    });
    await client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(stale)) }));
    const outcome = await new GradeLetterRederiver(ddb).handle({ tenantId, entityKey: 'OUTBOX#x', payload: { schoolId, policyId: stale.policyId } } as never);
    expect(outcome).toEqual({ mode: 'enforce', checked: 0, changed: 0, skipped: 'policy-not-default' });
    expect(await read(open[1])).toMatchObject({ letterGrade: 'C+' });
  });

  it('a legacy school with two defaults: only the effective one (first by name) re-letters its grades (ACAD-REVIEW-36)', async () => {
    setMode('enforce');
    const legacySchool = randomUUID();
    const [effective, shadowed] = ['Alpha', 'Zeta'].map((policyName) => createGradingPolicyEntity(tenantId, randomUUID(), legacySchool, {
      policyName, gpaScale: '4.0', letterGrades: NEB_POLICY.letterGrades as never, categoryWeights: [] as never,
      roundingRule: 'nearest', minimumPassingGrade: 35, isDefault: true, createdBy: 'op',
    }));
    const row = grade(legacySchool, false);
    for (const Item of [effective, shadowed, row]) await client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(Item)) }));
    const deliver = (id: string) => new GradeLetterRederiver(ddb).handle({ tenantId, entityKey: 'OUTBOX#y', payload: { schoolId: legacySchool, policyId: id } } as never);

    expect(await deliver(shadowed.policyId)).toEqual({ mode: 'enforce', checked: 0, changed: 0, skipped: 'policy-not-default' });
    expect(await read(row)).toMatchObject({ letterGrade: 'F', version: 1 });
    expect(await deliver(effective.policyId)).toEqual({ mode: 'enforce', checked: 1, changed: 1 });
    expect(await read(row)).toMatchObject({ letterGrade: 'C+', version: 2 });
  });
});
