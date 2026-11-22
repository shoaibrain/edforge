/**
 * ACAD-4.B05 (#1252.6): clearing a saved section-attendance mark deletes the
 * record and writes its academic audit row in one transaction (ADR-07), over
 * DynamoDB Local with the real section-attendance and audit services. A record
 * changed since it was read, or a classroom closed after the open check (under
 * the 3.B10 lock), refuses the delete inside the transaction.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { SectionAttendanceService } from '../../microservices/academics/src/section-attendance/section-attendance.service';
import { createSectionAttendanceEntity } from '../../microservices/academics/src/common/entities/section-attendance.entity';
import { createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { EntityKeyBuilder, type RequestContext } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('clear a saved section-attendance mark (DynamoDB Local, ACAD-4.B05)', () => {
  const table = uniqueTableName('section-att-clear');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const oldFlags = process.env.CORE_FLAGS_JSON;
  const ctx = { tenantId, userId: 'fixture-teacher', email: 'teacher@school.test', jwtToken: 'jwt', role: 'User' } as RequestContext;
  const noop = new Proxy({}, { get: () => async () => undefined });
  const scope = { resolveScope: async () => ({ type: 'school', schoolId }), isStudentInScope: () => true, checkSectionWrite: async () => undefined };
  const date = '2026-11-18';
  let ddb: DynamoDBClientService;
  let derive: jest.Mock;

  const section = () => createSectionEntity(tenantId, randomUUID(), schoolId, {
    courseId: randomUUID(), academicYearId: randomUUID(), sectionNumber: 'A', primaryTeacherId: 't', maxEnrollment: 30,
    currentEnrollment: 0, isActive: true, createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1,
  } as never);

  async function mark(sectionId: string, studentId = randomUUID()) {
    const row = createSectionAttendanceEntity(tenantId, randomUUID(), studentId, schoolId, sectionId, date, {
      status: 'absent', reason: 'sick', note: 'called in', parentNotified: false,
      createdAt: 'now', updatedAt: 'now', createdBy: 'op', updatedBy: 'op', version: 2,
    } as never);
    await client.send(new PutCommand({ TableName: table, Item: row }));
    return row;
  }

  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } }))).Item;
  const audits = async () => ((await client.send(new QueryCommand({
    TableName: table,
    KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
    ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#' },
  }))).Items ?? []);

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

  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = '{}';
    derive = jest.fn().mockResolvedValue(undefined);
  });

  const service = () => new SectionAttendanceService(ddb, noop as never, noop as never, scope as never, { deriveSchoolAttendance: derive } as never, new AcademicAuditService(ddb));

  it('deletes the record and writes one audit row with the cleared mark, then re-derives the school day', async () => {
    const s = section();
    await client.send(new PutCommand({ TableName: table, Item: s }));
    const row = await mark(s.sectionId);
    const before = (await audits()).length;

    await service().clearSectionAttendance(date, s.sectionId, row.studentId, schoolId, ctx);

    expect(await get(row.entityKey)).toBeUndefined();
    const written = (await audits()).slice(before);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      entityType: 'ACADEMIC_AUDIT', schoolId, action: 'SECTION_ATTENDANCE_CLEARED', changedBy: 'fixture-teacher',
      target: { type: 'StudentSectionAttendanceEvent', id: row.entityKey },
      before: { sectionId: s.sectionId, studentId: row.studentId, date, status: 'absent', excuseReason: 'sick', notes: 'called in' },
    });
    const isKey = (k: string) => k === 'tenantId' || k === 'entityKey' || /^gsi\d+(pk|sk)$/.test(k);
    expect(written[0].before).toMatchObject(Object.fromEntries(Object.entries(row).filter(([k]) => !isKey(k))));
    expect(Object.keys(written[0].before).filter(isKey)).toEqual([]);
    expect(derive).toHaveBeenCalledWith(tenantId, row.studentId, schoolId, date, 'jwt', 'fixture-teacher');
  });

  it('a record that is missing, or at another school, is 404 SECTION_ATTENDANCE_NOT_FOUND', async () => {
    const s = section();
    const row = await mark(s.sectionId);
    await expect(service().clearSectionAttendance(date, s.sectionId, randomUUID(), schoolId, ctx))
      .rejects.toMatchObject({ status: 404, response: { code: 'SECTION_ATTENDANCE_NOT_FOUND' } });
    await expect(service().clearSectionAttendance(date, s.sectionId, row.studentId, randomUUID(), ctx))
      .rejects.toMatchObject({ status: 404 });
    expect(await get(row.entityKey)).toBeDefined();
  });

  it('a record changed after it was read is refused with 409, keeping the record and writing no audit row', async () => {
    const s = section();
    const row = await mark(s.sectionId);
    const before = (await audits()).length;
    const real = ddb.getItem.bind(ddb);
    jest.spyOn(ddb, 'getItem').mockImplementationOnce(async (...args: Parameters<typeof real>) => {
      const read = await real(...args);
      await client.send(new UpdateCommand({
        TableName: table, Key: { tenantId, entityKey: row.entityKey },
        UpdateExpression: 'SET #s = :s, #v = #v + :one', ExpressionAttributeNames: { '#s': 'status', '#v': 'version' },
        ExpressionAttributeValues: { ':s': 'present', ':one': 1 },
      }));
      return read;
    });

    await expect(service().clearSectionAttendance(date, s.sectionId, row.studentId, schoolId, ctx)).rejects.toMatchObject({ status: 409 });
    expect(await get(row.entityKey)).toMatchObject({ status: 'present', version: 3 });
    expect(await audits()).toHaveLength(before);
  });

  it('enforce: a classroom closed after the open check refuses the delete inside the transaction with SECTION_CLOSED', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSectionClosedLock: 'enforce' } });
    const s = section();
    await client.send(new PutCommand({ TableName: table, Item: s }));
    const row = await mark(s.sectionId);
    const before = (await audits()).length;
    const audit = new AcademicAuditService(ddb);
    const commit = audit.commit.bind(audit);
    jest.spyOn(audit, 'commit').mockImplementationOnce(async (...args: Parameters<typeof commit>) => {
      await client.send(new UpdateCommand({
        TableName: table, Key: { tenantId, entityKey: EntityKeyBuilder.section(schoolId, s.sectionId) },
        UpdateExpression: 'SET #s = :c', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':c': 'closed' },
      }));
      return commit(...args);
    });
    const racing = new SectionAttendanceService(ddb, noop as never, noop as never, scope as never, { deriveSchoolAttendance: derive } as never, audit);

    await expect(racing.clearSectionAttendance(date, s.sectionId, row.studentId, schoolId, ctx))
      .rejects.toMatchObject({ status: 409, response: { code: 'SECTION_CLOSED' } });
    expect(await get(row.entityKey)).toBeDefined();
    expect(await audits()).toHaveLength(before);
  });

  it('enforce: a closed classroom refuses before reading further', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSectionClosedLock: 'enforce' } });
    const s = { ...section(), status: 'closed', endDate: '2026-11-10' };
    await client.send(new PutCommand({ TableName: table, Item: s }));
    const row = await mark(s.sectionId);
    await expect(service().clearSectionAttendance(date, s.sectionId, row.studentId, schoolId, ctx))
      .rejects.toMatchObject({ status: 409, response: { code: 'SECTION_CLOSED', meta: { sectionId: s.sectionId } } });
    expect(await get(row.entityKey)).toBeDefined();
  });
});
