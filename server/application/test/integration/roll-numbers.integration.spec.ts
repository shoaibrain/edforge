/**
 * ACAD-5.B09 (#1260.1, POL-A1 recommended default): roll numbers over
 * DynamoDB Local. Rolls are set in bulk on the classroom's current
 * associations in one transaction with one audit row, shown on the roster
 * and on the student's classrooms, unique among current students (an ended
 * association keeps its roll and does not hold it), cleared with null, and
 * refused for a student not in the classroom or while the flag is off. Two
 * PUTs that each see a free roll cannot both commit it.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { SectionEnrollmentService } from '../../microservices/academics/src/sections/section-enrollment.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createSectionEnrollmentEntity, sectionEnrollmentKey } from '../../microservices/academics/src/common/entities/section-enrollment.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { SECTION_ROLL_NUMBERS_MAX_ITEMS, sectionRollNumbersSchema } from '@aibrains/shared-types';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('roll numbers (DynamoDB Local, ACAD-5.B09)', () => {
  const table = uniqueTableName('roll-numbers');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const sectionId = randomUUID();
  const year = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'fixture-principal', email: 'principal', jwtToken: 'jwt', role: 'User' } as any;
  const [a, b, c, gone] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  let svc: SectionEnrollmentService;

  const get = async (studentId: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: sectionEnrollmentKey(schoolId, sectionId, studentId) } }))).Item;
  const audits = async () => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#ACAD#' },
  }))).Items ?? []);
  const setMode = (mode: string) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadRollNumbers: mode } }); };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const member = (studentId: string, name: string) => createSectionEnrollmentEntity(tenantId, schoolId, sectionId, studentId, { courseId: 'c', academicYearId: year, studentName: name, enrolledBy: 's' });
    const rows: any[] = [
      { tenantId, entityKey: EntityKeyBuilder.section(schoolId, sectionId), entityType: 'SECTION', sectionId, schoolId, isActive: true, status: 'active', currentEnrollment: 3, maxEnrollment: 40 },
      member(a, 'Asha Rai'), member(b, 'Bina Rai'), member(c, 'Chandra Rai'),
      { ...member(gone, 'Dev Rai'), isActive: false, endDate: '2026-06-01', dropReason: 'moved', rollNumber: '7' },
    ];
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const dataScope: any = { resolveScope: async () => ({ type: 'school' }), isSectionInScope: () => true, checkSectionWrite: async () => undefined };
    svc = new SectionEnrollmentService(ddb, {} as never, dataScope, {} as never, new AcademicAuditService(ddb));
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

  it('off: refused, nothing written', async () => {
    setMode('off');
    await expect(svc.setRollNumbers(sectionId, schoolId, { items: [{ studentId: a, rollNumber: '1' }] }, ctx)).rejects.toMatchObject({ response: { code: 'ROLL_NUMBERS_DISABLED' } });
    expect((await get(a))!.rollNumber).toBeUndefined();
  });

  it('on: sets rolls in bulk with one audit row; the ended association keeps its roll and does not hold it', async () => {
    setMode('enforce');
    const res = await svc.setRollNumbers(sectionId, schoolId, { items: [{ studentId: a, rollNumber: '1' }, { studentId: b, rollNumber: '2' }, { studentId: c, rollNumber: '7' }] }, ctx);
    expect(res).toMatchObject({ updated: 3 });
    expect([(await get(a))!.rollNumber, (await get(b))!.rollNumber, (await get(c))!.rollNumber, (await get(gone))!.rollNumber]).toEqual(['1', '2', '7', '7']);
    const rows = (await audits()).filter((r) => r.action === 'SECTION_ROLL_NUMBERS_SET');
    expect(rows).toHaveLength(1);
    expect(rows[0].after.rollNumbers).toEqual({ [a]: '1', [b]: '2', [c]: '7' });

    const roster = await svc.getSectionRoster(sectionId, schoolId, ctx);
    expect(Object.fromEntries((roster as any).students.map((s: any) => [s.studentId, s.rollNumber]))).toEqual({ [a]: '1', [b]: '2', [c]: '7' });
    const mine = await svc.getStudentSections(a, year, { ...ctx, role: 'TenantAdmin' });
    expect(mine.map((s) => s.rollNumber)).toEqual(['1']);
  });

  it('a roll held by another current student is ROLL_NUMBER_TAKEN, and nothing changes', async () => {
    setMode('enforce');
    await expect(svc.setRollNumbers(sectionId, schoolId, { items: [{ studentId: a, rollNumber: '2' }] }, ctx))
      .rejects.toMatchObject({ response: { code: 'ROLL_NUMBER_TAKEN', meta: { taken: [{ rollNumber: '2', studentIds: [a, b].sort() }] } } });
    expect((await get(a))!.rollNumber).toBe('1');
  });

  it('a swap in one request is fine; null clears; a student not in the classroom is refused', async () => {
    setMode('enforce');
    await svc.setRollNumbers(sectionId, schoolId, { items: [{ studentId: a, rollNumber: '2' }, { studentId: b, rollNumber: '1' }, { studentId: c, rollNumber: null }] }, ctx);
    expect([(await get(a))!.rollNumber, (await get(b))!.rollNumber, (await get(c))!.rollNumber]).toEqual(['2', '1', undefined]);
    await expect(svc.setRollNumbers(sectionId, schoolId, { items: [{ studentId: gone, rollNumber: '9' }] }, ctx))
      .rejects.toMatchObject({ response: { code: 'SECTION_STUDENT_NOT_ENROLLED', meta: { studentIds: [gone] } } });
  });

  it('a student who left between the read and the write fails the whole request', async () => {
    setMode('enforce');
    const ddb = (svc as any).dynamoDBClient as DynamoDBClientService;
    const realTransact = ddb.transactWrite.bind(ddb);
    const spy = jest.spyOn(ddb, 'transactWrite').mockImplementation(async (cl: any, items: any) => {
      const row = await get(a);
      await client.send(new PutCommand({ TableName: table, Item: { ...row, isActive: false } }));
      return realTransact(cl, items);
    });
    await expect(svc.setRollNumbers(sectionId, schoolId, { items: [{ studentId: a, rollNumber: '5' }, { studentId: b, rollNumber: '6' }] }, ctx))
      .rejects.toMatchObject({ response: { code: 'SECTION_ENROLLMENT_CHANGED' } });
    spy.mockRestore();
    expect((await get(b))!.rollNumber).toBe('1');
  });

  it('a PUT that commits after another read the rolls cancels it: no roll is held twice (ACAD-REVIEW-50)', async () => {
    setMode('enforce');
    const ddb = (svc as any).dynamoDBClient as DynamoDBClientService;
    await svc.setRollNumbers(sectionId, schoolId, { items: [{ studentId: b, rollNumber: null }, { studentId: c, rollNumber: null }] }, ctx);
    const realQuery = ddb.query.bind(ddb);
    let raced = false;
    const spy = jest.spyOn(ddb, 'query').mockImplementation(async (...args: any[]) => {
      const seen = await (realQuery as any)(...args);
      if (!raced) {
        raced = true;
        await svc.setRollNumbers(sectionId, schoolId, { items: [{ studentId: b, rollNumber: '12' }] }, ctx);
      }
      return seen;
    });
    await expect(svc.setRollNumbers(sectionId, schoolId, { items: [{ studentId: c, rollNumber: '12' }] }, ctx))
      .rejects.toMatchObject({ response: { code: 'ROLL_NUMBERS_CHANGED' } });
    spy.mockRestore();
    expect((await get(b))!.rollNumber).toBe('12');
    expect((await get(c))!.rollNumber).toBeUndefined();
    await expect(svc.setRollNumbers(sectionId, schoolId, { items: [{ studentId: c, rollNumber: '12' }] }, ctx))
      .rejects.toMatchObject({ response: { code: 'ROLL_NUMBER_TAKEN' } });
  });

  it('the most rolls one request accepts commit in one transaction with their audit row (ACAD-REVIEW-90)', async () => {
    setMode('enforce');
    const big = randomUUID();
    const students = Array.from({ length: SECTION_ROLL_NUMBERS_MAX_ITEMS }, () => randomUUID());
    const rows: any[] = [
      { tenantId, entityKey: EntityKeyBuilder.section(schoolId, big), entityType: 'SECTION', sectionId: big, schoolId, isActive: true, status: 'active', currentEnrollment: students.length, maxEnrollment: 120 },
      ...students.map((studentId) => createSectionEnrollmentEntity(tenantId, schoolId, big, studentId, { courseId: 'c', academicYearId: year, studentName: 'Student', enrolledBy: 's' })),
    ];
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    }
    const ddb = (svc as any).dynamoDBClient as DynamoDBClientService;
    const transact = jest.spyOn(ddb, 'transactWrite');
    const res = await svc.setRollNumbers(big, schoolId, { items: students.map((studentId, i) => ({ studentId, rollNumber: String(i + 1) })) }, ctx);
    expect(res.updated).toBe(SECTION_ROLL_NUMBERS_MAX_ITEMS);
    expect(transact.mock.calls[0][1]).toHaveLength(100);
    transact.mockRestore();
    const last = (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: sectionEnrollmentKey(schoolId, big, students[97]) } }))).Item;
    expect(last!.rollNumber).toBe('98');
    expect(sectionRollNumbersSchema.safeParse({ items: [...res.items, { studentId: randomUUID(), rollNumber: '99' }] }).success).toBe(false);
  });
});
