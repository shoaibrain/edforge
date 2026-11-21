/**
 * ACAD-5.B04 (#1258.1): re-enroll over DynamoDB Local. A withdrawn student
 * gets a new association for the next year on the same record, with the
 * earlier year kept, the student back to active and one audit row. A second
 * re-enroll, a same-year re-enroll, a student changed between read and
 * write and a merged duplicate (read or written meanwhile) are refused with
 * nothing written. Coming back at another school moves portal access there.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { AccessExpiryHandler, accessExpiryItem } from '../../microservices/academics/src/students/portal-access-lifecycle';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('re-enroll a returning student (DynamoDB Local, ACAD-5.B04)', () => {
  const table = uniqueTableName('re-enroll');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const lastYear = randomUUID();
  const thisYear = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const ctx = { tenantId, userId: 'fixture-principal', email: 'principal', jwtToken: 'jwt', role: 'User' } as any;
  let ddb: DynamoDBClientService;
  let svc: EnrollmentService;

  const put = (Item: unknown) => client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(Item)) }));
  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } }))).Item;
  const audits = async () => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#ACAD#' },
  }))).Items ?? []);
  const student = async (status: string) => {
    const s = createStudentEntity(tenantId, randomUUID(), schoolId, {
      schoolId, firstName: 'Priya', lastName: 'Adhikari', studentNumber: 'SN-1', status, currentGradeLevel: '5', dateOfBirth: '2015-02-03',
      gender: 'F', withdrawalDate: '2026-02-01', createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1,
    } as any);
    await put(s);
    await put(createEnrollmentEntity(tenantId, randomUUID(), s.studentId, schoolId, lastYear, {
      gradeLevel: '5', status: 'withdrawn', entryDate: '2025-04-14', exitWithdrawDate: '2026-02-01', createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1,
    } as any));
    return s.studentId;
  };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const identity: any = { getAcademicYears: async () => [{ yearId: thisYear, status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' }] };
    const dataScope: any = { resolveScope: async () => ({ type: 'school' }), isStudentInScope: () => true, checkStudentInScope: async () => true };
    const events: any = { publishEnrollmentCompleted: async () => undefined };
    svc = new EnrollmentService(ddb, identity, dataScope, events, {} as never, new AcademicAuditService(ddb));
    svc.financeWebhooks = { send: jest.fn() } as never;
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
  });

  it('re-enrolls on the same record, keeps last year, and writes one audit row', async () => {
    const id = await student('withdrawn');
    const res = await svc.reEnrollStudent(schoolId, thisYear, id, { gradeLevel: '6', entryDate: '2026-05-01', enrollmentType: 'returning' }, ctx);
    expect(res).toMatchObject({ studentId: id, academicYearId: thisYear, status: 'enrolled', enrollmentType: 'returning' });
    expect(await get(EntityKeyBuilder.student(id))).toMatchObject({ status: 'active', currentGradeLevel: '6', enrollmentDate: '2026-05-01' });
    expect((await get(EntityKeyBuilder.student(id)))!.withdrawalDate).toBeUndefined();
    expect(await get(EntityKeyBuilder.enrollment(schoolId, lastYear, id))).toMatchObject({ status: 'withdrawn', exitWithdrawDate: '2026-02-01' });
    const rows = (await audits()).filter((a) => a.target.id === id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'STUDENT_REENROLLED', changedBy: 'fixture-principal', before: { status: 'withdrawn' } });

    await expect(svc.reEnrollStudent(schoolId, thisYear, id, { gradeLevel: '6', entryDate: '2026-05-01', enrollmentType: 'returning' }, ctx))
      .rejects.toMatchObject({ response: { code: 'STUDENT_NOT_LEFT' } });
  });

  it('refuses a second association in a year that already has one', async () => {
    const id = await student('withdrawn');
    await expect(svc.reEnrollStudent(schoolId, lastYear, id, { gradeLevel: '5', entryDate: '2026-05-01', enrollmentType: 'returning' }, ctx))
      .rejects.toMatchObject({ response: { code: 'REENROLL_SAME_YEAR' } });
  });

  it('a student changed between the read and the write is refused and nothing is written', async () => {
    const id = await student('withdrawn');
    const getItem = ddb.getItem.bind(ddb);
    jest.spyOn(ddb, 'getItem').mockImplementation(async (c: any, t: string, key: string) => {
      const item = await getItem(c, t, key);
      if (key === EntityKeyBuilder.student(id)) await client.send(new PutCommand({ TableName: table, Item: { ...item, status: 'graduated' } }));
      return item;
    });
    await expect(svc.reEnrollStudent(schoolId, thisYear, id, { gradeLevel: '6', entryDate: '2026-05-01', enrollmentType: 'returning' }, ctx))
      .rejects.toMatchObject({ response: { code: 'STUDENT_CHANGED' } });
    jest.restoreAllMocks();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    expect(await get(EntityKeyBuilder.enrollment(schoolId, thisYear, id))).toBeUndefined();
    expect((await audits()).filter((a) => a.target.id === id)).toHaveLength(0);
  });

  it('a merged duplicate is refused STUDENT_ALREADY_MERGED and stays merged (ACAD-REVIEW-45)', async () => {
    const id = await student('withdrawn');
    await client.send(new PutCommand({ TableName: table, Item: { ...(await get(EntityKeyBuilder.student(id))), status: 'inactive', mergedIntoStudentId: 'survivor' } }));
    await expect(svc.reEnrollStudent(schoolId, thisYear, id, { gradeLevel: '6', entryDate: '2026-05-01', enrollmentType: 'returning' }, ctx))
      .rejects.toMatchObject({ response: { code: 'STUDENT_ALREADY_MERGED', meta: { mergedIntoStudentId: 'survivor' } } });
    expect(await get(EntityKeyBuilder.student(id))).toMatchObject({ status: 'inactive', mergedIntoStudentId: 'survivor' });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, thisYear, id))).toBeUndefined();
  });

  it('a merge that lands between the read and the write cancels the re-enroll (ACAD-REVIEW-45)', async () => {
    const id = await student('inactive');
    const getItem = ddb.getItem.bind(ddb);
    jest.spyOn(ddb, 'getItem').mockImplementation(async (c: any, t: string, key: string) => {
      const item = await getItem(c, t, key);
      if (key === EntityKeyBuilder.student(id)) await client.send(new PutCommand({ TableName: table, Item: { ...item, mergedIntoStudentId: 'survivor' } }));
      return item;
    });
    await expect(svc.reEnrollStudent(schoolId, thisYear, id, { gradeLevel: '6', entryDate: '2026-05-01', enrollmentType: 'returning' }, ctx))
      .rejects.toMatchObject({ response: { code: 'STUDENT_CHANGED' } });
    jest.restoreAllMocks();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    expect(await get(EntityKeyBuilder.student(id))).toMatchObject({ status: 'inactive', mergedIntoStudentId: 'survivor' });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, thisYear, id))).toBeUndefined();
  });

  it('guardianAccessLifecycle on: back at another school, portal access moves and the old expiry keeps it (ACAD-REVIEW-52)', async () => {
    const env = process.env.CORE_FLAGS_JSON;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { guardianAccessLifecycle: 'on' } });
    try {
      const oldSchool = randomUUID();
      const id = await student('withdrawn');
      const guardian = { guardianId: randomUUID(), firstName: 'Kamala', lastName: 'Adhikari', relationship: 'mother', userId: 'portal-parent', linkStatus: 'linked', hasPortalAccess: true };
      await put({ ...(await get(EntityKeyBuilder.student(id))), primarySchoolId: oldSchool, guardians: [guardian] });
      await put({ tenantId, entityKey: EntityKeyBuilder.guardianLink('portal-parent', id), userId: 'portal-parent', studentId: id, schoolId: oldSchool });

      await svc.reEnrollStudent(schoolId, thisYear, id, { gradeLevel: '6', entryDate: '2026-05-01', enrollmentType: 'returning' }, ctx);

      expect(await get(EntityKeyBuilder.student(id))).toMatchObject({ status: 'active', primarySchoolId: schoolId });
      expect(await get(EntityKeyBuilder.guardianLink('portal-parent', id))).toMatchObject({ schoolId });
      const changes = ((await client.send(new QueryCommand({
        TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'OUTBOX#' },
      }))).Items ?? []).filter((i) => i.payload?.studentId === id);
      expect(changes.map((i) => i.payload)).toEqual([expect.objectContaining({ userId: 'portal-parent', role: 'Parent', fromSchoolId: oldSchool, toSchoolId: schoolId })]);

      jest.spyOn(ddb, 'getSystemClient').mockReturnValue(client);
      const expiry = accessExpiryItem(tenantId, { studentId: id, schoolId: oldSchool, reason: 'withdrawn' }, '2026-02-01');
      expect(await new AccessExpiryHandler(ddb).handle(expiry)).toBe('moved');
      expect(await get(EntityKeyBuilder.guardianLink('portal-parent', id))).toMatchObject({ schoolId });
      expect((await get(EntityKeyBuilder.student(id)))!.guardians[0]).toMatchObject({ userId: 'portal-parent' });
    } finally {
      if (env === undefined) delete process.env.CORE_FLAGS_JSON;
      else process.env.CORE_FLAGS_JSON = env;
    }
  });
});
