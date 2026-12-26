/**
 * ACAD-3.B10 (#1265.1): a closed classroom refuses attendance, over DynamoDB
 * Local with the real section-attendance and enrollment services; and the
 * enroll transaction rechecks the classroom, so a close that lands between
 * the read and the write is refused with SECTION_CLOSED.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { SectionAttendanceService } from '../../microservices/academics/src/section-attendance/section-attendance.service';
import { SectionEnrollmentService } from '../../microservices/academics/src/sections/section-enrollment.service';
import { createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { createSectionEnrollmentEntity, sectionEnrollmentKey } from '../../microservices/academics/src/common/entities/section-enrollment.entity';
import { EntityKeyBuilder, type RequestContext } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('closed classroom write lock (DynamoDB Local, ACAD-3.B10)', () => {
  const table = uniqueTableName('section-lock');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const year = randomUUID();
  const student = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const oldFlags = process.env.CORE_FLAGS_JSON;
  const ctx = { tenantId, userId: 'fixture-operator', email: 'operator@school.test', jwtToken: 'jwt' } as RequestContext;
  const meta = { createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1 };
  const section = (status?: string) => createSectionEntity(tenantId, randomUUID(), schoolId, {
    courseId: randomUUID(), academicYearId: year, sectionNumber: 'A', primaryTeacherId: 't', maxEnrollment: 30,
    currentEnrollment: 0, isActive: true, ...(status && { status, endDate: '2026-11-10' }), ...meta,
  } as never);
  const closed = section('closed');
  const racing = section();
  const noop = new Proxy({}, { get: (_t, k) => k === 'getAcademicYear' ? async () => ({ startDate: '2026-01-01', endDate: '2027-12-31' }) : async () => undefined });
  const scope = { resolveScope: async () => ({ type: 'school', schoolId }), isStudentInScope: () => true, isSectionInScope: () => true, checkSectionWrite: async () => undefined };
  let ddb: DynamoDBClientService;

  const attendanceRows = async () => ((await client.send(new QueryCommand({
    TableName: table,
    KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
    ExpressionAttributeValues: { ':t': tenantId, ':p': 'SEC_ATTEND' },
  }))).Items ?? []);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: [
      closed, racing,
      { tenantId, entityKey: EntityKeyBuilder.student(student), entityType: 'STUDENT', status: 'active', firstName: 'A', lastName: 'B' },
      { tenantId, entityKey: EntityKeyBuilder.enrollment(schoolId, year, student), entityType: 'ENROLLMENT', status: 'enrolled' },
    ].map(Item => ({ PutRequest: { Item } })) } }));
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

  const attendance = () => new SectionAttendanceService(ddb, noop as never, noop as never, scope as never, noop as never, new AcademicAuditService(ddb));
  const bulk = () => attendance().recordBulkSectionAttendance({
    sectionId: closed.sectionId, schoolId, date: '2026-11-19', records: [{ studentId: student, status: 'present' }],
  } as never, ctx);

  it('flag off: attendance on a closed classroom is written as today', async () => {
    process.env.CORE_FLAGS_JSON = '{}';
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: [{ PutRequest: { Item: { tenantId, entityKey: `SEC_ENROLL#${schoolId}#${closed.sectionId}#${student}`, sectionId: closed.sectionId, schoolId, studentId: student, isActive: true, gsi1pk: require('../../microservices/academics/src/common/entities/base.entity').GSIKeyBuilder.schoolScope(tenantId, schoolId), gsi1sk: `SEC_ENROLL#${closed.sectionId}#${student}` } } }] } }));
    await bulk();
    expect(await attendanceRows()).not.toHaveLength(0);
  });

  it('enforce: a closed classroom refuses attendance with SECTION_CLOSED and writes nothing more', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSectionClosedLock: 'enforce' } });
    const before = (await attendanceRows()).length;
    await expect(bulk()).rejects.toMatchObject({ status: 409, response: { code: 'SECTION_CLOSED', meta: { sectionId: closed.sectionId, endDate: '2026-11-10' } } });
    await expect(attendance().recordSectionAttendance({
      sectionId: closed.sectionId, schoolId, date: '2026-11-20', studentId: student, status: 'absent',
    } as never, ctx)).rejects.toMatchObject({ response: { code: 'SECTION_CLOSED' } });
    expect(await attendanceRows()).toHaveLength(before);
  });

  it('enforce: a close that lands between the enroll read and its write is refused inside the transaction', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSectionClosedLock: 'enforce' } });
    const enrollment = new SectionEnrollmentService(ddb, noop as never, scope as never, noop as never, new AcademicAuditService(ddb));
    const read = ddb.getItem.bind(ddb);
    jest.spyOn(ddb, 'getItem').mockImplementation(async (c, t, key) => {
      const row = await read(c, t, key);
      if (key === racing.entityKey) {
        await client.send(new UpdateCommand({
          TableName: table, Key: { tenantId, entityKey: racing.entityKey },
          UpdateExpression: 'SET #s = :c', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':c': 'closed' },
        }));
      }
      return row as never;
    });
    await expect(enrollment.enrollStudent(racing.sectionId, schoolId, student, ctx))
      .rejects.toMatchObject({ status: 409, response: { code: 'SECTION_CLOSED', meta: { sectionId: racing.sectionId } } });
    jest.restoreAllMocks();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const row = await ddb.getItem(client, tenantId, racing.entityKey);
    expect(row).toMatchObject({ currentEnrollment: 0 });
  });

  it('enforce: a close that lands after the drop\'s open check is refused inside the drop transaction (ACAD-REVIEW-28)', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSectionClosedLock: 'enforce' } });
    const room = section();
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: [{ ...room, currentEnrollment: 1 }, createSectionEnrollmentEntity(tenantId, schoolId, room.sectionId, student, {
      courseId: room.courseId, academicYearId: year, enrolledBy: 'op',
    })].map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    const enrollment = new SectionEnrollmentService(ddb, noop as never, scope as never, noop as never, new AcademicAuditService(ddb));
    const read = ddb.getItem.bind(ddb);
    jest.spyOn(ddb, 'getItem').mockImplementation(async (c, t, key) => {
      const row = await read(c, t, key);
      if (key === room.entityKey) {
        await client.send(new UpdateCommand({
          TableName: table, Key: { tenantId, entityKey: room.entityKey },
          UpdateExpression: 'SET #s = :c', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':c': 'closed' },
        }));
      }
      return row as never;
    });
    await expect(enrollment.dropStudent(room.sectionId, schoolId, student, ctx))
      .rejects.toMatchObject({ status: 409, response: { code: 'SECTION_CLOSED', meta: { sectionId: room.sectionId } } });
    jest.restoreAllMocks();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    expect(await ddb.getItem(client, tenantId, room.entityKey)).toMatchObject({ currentEnrollment: 1 });
    expect(await ddb.getItem(client, tenantId, sectionEnrollmentKey(schoolId, room.sectionId, student))).toMatchObject({ isActive: true });
  });
});
