/**
 * ACAD-5.B06 (#1258.4): merge two records of one child over DynamoDB Local.
 * The old record (left last year) survives; the new one (enrolled this year)
 * is merged in. Its association, section membership, grade, attendance and
 * family membership move to the survivor in one transaction with one audit
 * row; the survivor takes the current status; the duplicate is left
 * inactive, pointing to the survivor, and drops out of the duplicate reads.
 * A clash (both enrolled the same year) and the flag being off refuse with
 * nothing written; a dry run reports without writing. Moved rows are written
 * from the stored row, not the index copy, and a row edited meanwhile
 * cancels the merge. Its documents and TC-number claims, which carry no
 * student index, move too.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { StudentMergeService } from '../../microservices/academics/src/students/student-merge.service';
import { StudentsService } from '../../microservices/academics/src/students/students.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { createSectionEnrollmentEntity } from '../../microservices/academics/src/common/entities/section-enrollment.entity';
import { createSchoolAttendanceEntity } from '../../microservices/academics/src/common/entities/school-attendance.entity';
import { createGradeEntity } from '../../microservices/academics/src/common/entities/grade.entity';
import { createFamilyEntity, createFamilyMemberEntity } from '../../microservices/academics/src/common/entities/family.entity';
import { EntityKeyBuilder, GSIKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { transferCertificateClaimKey } from '../../microservices/academics/src/enrollment/transfer-certificate';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('merge two student records (DynamoDB Local, ACAD-5.B06)', () => {
  const table = uniqueTableName('student-merge');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const lastYear = randomUUID();
  const thisYear = randomUUID();
  const sectionId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'fixture-principal', email: 'principal', jwtToken: 'jwt', role: 'User' } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1 };
  let merge: StudentMergeService;
  let students: StudentsService;
  let ddb: DynamoDBClientService;

  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } }))).Item;
  const audits = async () => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#ACAD#' },
  }))).Items ?? []);
  const write = async (rows: unknown[]) => {
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map((r) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(r)) } })) } }));
    }
  };
  const setMode = (mode: string) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentMerge: mode } }); };

  /** The Priya case: left last year (old record), re-registered this year (new record). */
  async function pair(opts: { bothThisYear?: boolean } = {}) {
    const old = createStudentEntity(tenantId, randomUUID(), schoolId, {
      schoolId, primarySchoolId: schoolId, firstName: 'Priya', lastName: 'Adhikari', studentNumber: 'SN-257', status: 'withdrawn', currentGradeLevel: '5', dateOfBirth: '2015-02-03', gender: 'F',
      withdrawalDate: '2026-02-01', guardians: [{ guardianId: randomUUID(), firstName: 'Kamala', lastName: 'Adhikari', relationship: 'mother', phone: '9801234567', isPrimary: true, hasPortalAccess: false, canPickup: true }], ...meta,
    } as any);
    const fresh = createStudentEntity(tenantId, randomUUID(), schoolId, {
      schoolId, primarySchoolId: schoolId, firstName: 'Priya', lastName: 'Adhikari', studentNumber: 'SN-267', status: 'active', currentGradeLevel: '6', dateOfBirth: '2015-02-03', gender: 'F', enrollmentDate: '2026-05-01',
      guardians: [
        { guardianId: randomUUID(), firstName: 'Kamala', lastName: 'Adhikari', relationship: 'mother', phone: '980-123-4567', isPrimary: true, hasPortalAccess: false, canPickup: true },
        { guardianId: randomUUID(), firstName: 'Ramesh', lastName: 'Adhikari', relationship: 'father', phone: '9812222222', isPrimary: false, hasPortalAccess: true, userId: 'portal-user', linkStatus: 'linked', canPickup: true },
      ], ...meta,
    } as any);
    const familyId = randomUUID();
    const rows: unknown[] = [
      old, fresh,
      createEnrollmentEntity(tenantId, randomUUID(), old.studentId, schoolId, opts.bothThisYear ? thisYear : lastYear, { gradeLevel: '5', status: 'withdrawn', entryDate: '2025-04-14', exitWithdrawDate: '2026-02-01', ...meta } as any),
      createEnrollmentEntity(tenantId, randomUUID(), fresh.studentId, schoolId, thisYear, { gradeLevel: '6', status: 'enrolled', entryDate: '2026-05-01', studentName: 'Priya Adhikari', ...meta } as any),
      createSectionEnrollmentEntity(tenantId, schoolId, sectionId, fresh.studentId, { courseId: 'c', academicYearId: thisYear, studentName: 'Priya Adhikari', enrolledBy: 's' }),
      createGradeEntity(tenantId, randomUUID(), fresh.studentId, schoolId, 'c', 'term-1', thisYear, { numericGrade: 80, isFinal: false, assignments: [], categoryGrades: [], ...meta } as any),
      ...['2026-05-04', '2026-05-05'].map((d) => createSchoolAttendanceEntity(tenantId, randomUUID(), fresh.studentId, schoolId, d, { status: 'present', ...meta } as any)),
      createFamilyEntity(tenantId, familyId, schoolId, { name: 'Adhikari family', primaryContact: { name: 'Kamala Adhikari' } as never, createdBy: 's' }),
      createFamilyMemberEntity(tenantId, familyId, fresh.studentId, { studentName: 'Priya Adhikari', addedBy: 's' }),
    ];
    await write(rows);
    return { old, fresh, familyId };
  }

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const dataScope: any = { resolveScope: async () => ({ type: 'school' }) };
    merge = new StudentMergeService(ddb, dataScope, new AcademicAuditService(ddb));
    students = new (StudentsService as any)(ddb, {}, {}, {}, dataScope, {}, {}, {}, {});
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

  it('off: a dry run reports what would move and writes nothing; a real merge is refused', async () => {
    setMode('off');
    const { old, fresh } = await pair();
    const dry = await merge.merge(old.studentId, { schoolId, duplicateStudentId: fresh.studentId, dryRun: true }, ctx);
    expect(dry).toMatchObject({ dryRun: true, guardiansAdded: 1, survivorStatus: 'active', moved: { ENROLLMENT: 1, SEC_ENROLL: 1, GRADE: 1, SCHOOL_ATTENDANCE: 2, FAMILY_MEMBER: 1 } });
    await expect(merge.merge(old.studentId, { schoolId, duplicateStudentId: fresh.studentId }, ctx)).rejects.toMatchObject({ response: { code: 'STUDENT_MERGE_DISABLED' } });
    expect(await get(EntityKeyBuilder.student(fresh.studentId))).toMatchObject({ status: 'active' });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, thisYear, old.studentId))).toBeUndefined();
  });

  it('on: everything of the duplicate moves to the survivor in one audited transaction', async () => {
    setMode('enforce');
    const { old, fresh, familyId } = await pair();
    const res = await merge.merge(old.studentId, { schoolId, duplicateStudentId: fresh.studentId, reason: 'Registered twice' }, ctx);
    expect(res).toMatchObject({ dryRun: false, survivorStatus: 'active', guardiansAdded: 1 });

    const survivor = await get(EntityKeyBuilder.student(old.studentId));
    expect(survivor).toMatchObject({ status: 'active', currentGradeLevel: '6', studentNumber: 'SN-257', version: 2 });
    expect(survivor!.withdrawalDate).toBeUndefined();
    expect(survivor!.guardians.map((g: any) => [g.firstName, g.userId ?? null, g.hasPortalAccess])).toEqual([['Kamala', null, false], ['Ramesh', null, false]]);
    expect(await get(EntityKeyBuilder.student(fresh.studentId))).toMatchObject({ status: 'inactive', mergedIntoStudentId: old.studentId, version: 2 });

    expect(await get(EntityKeyBuilder.enrollment(schoolId, lastYear, old.studentId))).toMatchObject({ status: 'withdrawn' });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, thisYear, old.studentId))).toMatchObject({ status: 'enrolled', studentId: old.studentId, gsi2pk: old.studentId });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, thisYear, fresh.studentId))).toBeUndefined();
    expect(await get(EntityKeyBuilder.familyMember(familyId, old.studentId))).toBeDefined();
    expect(await get(EntityKeyBuilder.familyMember(familyId, fresh.studentId))).toBeUndefined();
    const attendance = (await client.send(new QueryCommand({
      TableName: table, IndexName: 'GSI2', KeyConditionExpression: 'gsi2pk = :pk', ExpressionAttributeValues: { ':pk': GSIKeyBuilder.attendanceStudent(tenantId, old.studentId) },
    }))).Items ?? [];
    expect(attendance.map((a) => a.date).sort()).toEqual(['2026-05-04', '2026-05-05']);
    const left = (await client.send(new QueryCommand({
      TableName: table, IndexName: 'GSI2', KeyConditionExpression: 'gsi2pk = :pk', ExpressionAttributeValues: { ':pk': fresh.studentId },
    }))).Items ?? [];
    expect(left).toEqual([]);

    const rows = (await audits()).filter((a) => a.target.id === old.studentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'STUDENT_MERGED', reason: 'Registered twice', after: { mergedStudentId: fresh.studentId, duplicateStatus: 'inactive', status: 'active' } });

    const candidates = await students.findDuplicateCandidates(schoolId, ctx);
    expect(JSON.stringify(candidates)).not.toContain(fresh.studentId);
    await expect(merge.merge(old.studentId, { schoolId, duplicateStudentId: fresh.studentId }, ctx)).rejects.toMatchObject({ response: { code: 'STUDENT_ALREADY_MERGED' } });
  });

  it('versionCheck on: a duplicate edited after the read is VERSION_CONFLICT and nothing changes (ACAD-REVIEW-43, ACAD-REVIEW-48)', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentMerge: 'enforce', versionCheck: 'on' } });
    const { old, fresh } = await pair();
    const getItem = ddb.getItem.bind(ddb);
    const spy = jest.spyOn(ddb, 'getItem').mockImplementation(async (c: any, t: string, key: string, ...rest: any[]) => {
      const item: any = await (getItem as any)(c, t, key, ...rest);
      if (key === EntityKeyBuilder.student(fresh.studentId) && item) await write([{ ...item, firstName: 'Edited', version: item.version + 1 }]);
      return item;
    });
    await expect(merge.merge(old.studentId, { schoolId, duplicateStudentId: fresh.studentId }, ctx)).rejects.toMatchObject({ response: { code: 'VERSION_CONFLICT' } });
    spy.mockRestore();
    expect(await get(EntityKeyBuilder.student(fresh.studentId))).toMatchObject({ firstName: 'Edited', version: 2 });
    expect((await get(EntityKeyBuilder.student(fresh.studentId)))!.mergedIntoStudentId).toBeUndefined();
    expect(await get(EntityKeyBuilder.student(old.studentId))).toMatchObject({ version: 1 });
  });

  it('versionCheck on: a survivor edited after the read is VERSION_CONFLICT and its edit stands (ACAD-REVIEW-48)', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentMerge: 'enforce', versionCheck: 'on' } });
    const { old, fresh } = await pair();
    const getItem = ddb.getItem.bind(ddb);
    const spy = jest.spyOn(ddb, 'getItem').mockImplementation(async (c: any, t: string, key: string, ...rest: any[]) => {
      const item: any = await (getItem as any)(c, t, key, ...rest);
      if (key === EntityKeyBuilder.student(old.studentId) && item) await write([{ ...item, firstName: 'Edited', version: item.version + 1 }]);
      return item;
    });
    await expect(merge.merge(old.studentId, { schoolId, duplicateStudentId: fresh.studentId }, ctx)).rejects.toMatchObject({ response: { code: 'VERSION_CONFLICT' } });
    spy.mockRestore();
    expect(await get(EntityKeyBuilder.student(old.studentId))).toMatchObject({ firstName: 'Edited', version: 2 });
    expect((await get(EntityKeyBuilder.student(fresh.studentId)))!.mergedIntoStudentId).toBeUndefined();
  });

  it('versionCheck on: a merge bumps both records\' version (ACAD-REVIEW-48)', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentMerge: 'enforce', versionCheck: 'on' } });
    const { old, fresh } = await pair();
    await merge.merge(old.studentId, { schoolId, duplicateStudentId: fresh.studentId }, ctx);
    expect(await get(EntityKeyBuilder.student(old.studentId))).toMatchObject({ version: 2 });
    expect(await get(EntityKeyBuilder.student(fresh.studentId))).toMatchObject({ version: 2, mergedIntoStudentId: old.studentId });
  });

  const gradesOf = async (studentId: string) => ((await client.send(new QueryCommand({
    TableName: table, IndexName: 'GSI2', KeyConditionExpression: 'gsi2pk = :pk', ExpressionAttributeValues: { ':pk': studentId },
  }))).Items ?? []).filter((r) => r.entityType === 'GRADE');

  it('a moved row is written as stored, not as the lagging index copy (ACAD-REVIEW-51)', async () => {
    setMode('enforce');
    const { old, fresh } = await pair();
    const queryGSI = ddb.queryGSI.bind(ddb);
    const spy = jest.spyOn(ddb, 'queryGSI').mockImplementation(async (...args: any[]) => {
      const page: any = await (queryGSI as any)(...args);
      return { ...page, items: page.items.map((r: any) => (r.entityType === 'GRADE' ? { ...r, numericGrade: 10 } : r)) };
    });
    await merge.merge(old.studentId, { schoolId, duplicateStudentId: fresh.studentId }, ctx);
    spy.mockRestore();
    expect((await gradesOf(old.studentId)).map((g) => g.numericGrade)).toEqual([80]);
  });

  it('a row edited between the read and the write cancels the merge and keeps the edit (ACAD-REVIEW-51)', async () => {
    setMode('enforce');
    const { old, fresh } = await pair();
    const [grade] = await gradesOf(fresh.studentId);
    const transact = ddb.transactWrite.bind(ddb);
    const spy = jest.spyOn(ddb, 'transactWrite').mockImplementation(async (c: any, items: any) => {
      await client.send(new PutCommand({ TableName: table, Item: { ...(await get(grade.entityKey)), numericGrade: 95, updatedAt: 'later' } }));
      return transact(c, items);
    });
    await expect(merge.merge(old.studentId, { schoolId, duplicateStudentId: fresh.studentId }, ctx)).rejects.toMatchObject({ response: { code: 'MERGE_CHANGED' } });
    spy.mockRestore();
    expect(await get(grade.entityKey)).toMatchObject({ numericGrade: 95, studentId: fresh.studentId });
    expect(await gradesOf(old.studentId)).toEqual([]);
    expect((await get(EntityKeyBuilder.student(fresh.studentId)))!.mergedIntoStudentId).toBeUndefined();
  });

  it('both enrolled in the same year is MERGE_CONFLICT and nothing changes', async () => {
    setMode('enforce');
    const { old, fresh } = await pair({ bothThisYear: true });
    await expect(merge.merge(old.studentId, { schoolId, duplicateStudentId: fresh.studentId }, ctx))
      .rejects.toMatchObject({ response: { code: 'MERGE_CONFLICT', meta: { conflicts: { ENROLLMENT: 1 } } } });
    expect(await get(EntityKeyBuilder.student(fresh.studentId))).toMatchObject({ status: 'active' });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, thisYear, fresh.studentId))).toMatchObject({ status: 'enrolled' });
    expect((await audits()).filter((a) => a.target.id === old.studentId)).toHaveLength(0);
  });

  it('the duplicate\'s documents and the TC number it holds move to the survivor (ACAD-REVIEW-91)', async () => {
    setMode('enforce');
    const { old, fresh } = await pair();
    const earlier = randomUUID();
    const documentId = randomUUID();
    const storageKey = `tenants/${tenantId}/academics/students/${schoolId}/${fresh.studentId}/${documentId}`;
    const claimKey = transferCertificateClaimKey(schoolId, 'TC-42');
    await write([
      createEnrollmentEntity(tenantId, randomUUID(), fresh.studentId, schoolId, earlier, { gradeLevel: '4', status: 'transferred', entryDate: '2024-04-14', exitWithdrawDate: '2025-03-01', transferCertificateNumber: 'TC-42', transferCertificateIssueDate: '2025-03-01', ...meta } as any),
      { tenantId, entityKey: claimKey, entityType: 'TRANSFER_CERTIFICATE_NUMBER', schoolId, studentId: fresh.studentId, transferCertificateNumber: 'TC-42', issueDate: '2025-03-01', createdAt: 'now' },
      { tenantId, entityKey: EntityKeyBuilder.studentDocument(fresh.studentId, documentId), entityType: 'STUDENT_DOCUMENT', documentId, studentId: fresh.studentId, schoolId, documentType: 'birth_certificate', fileName: 'bc.pdf', fileType: 'application/pdf', fileSize: 10, status: 'ready', storageKey, isActive: true, ...meta },
    ]);

    const dry = await merge.merge(old.studentId, { schoolId, duplicateStudentId: fresh.studentId, dryRun: true }, ctx);
    expect(dry.moved).toMatchObject({ ENROLLMENT: 2, STUDENT_DOCUMENT: 1, TRANSFER_CERTIFICATE_NUMBER: 1 });

    await merge.merge(old.studentId, { schoolId, duplicateStudentId: fresh.studentId }, ctx);
    expect(await get(EntityKeyBuilder.studentDocument(fresh.studentId, documentId))).toBeUndefined();
    expect(await get(EntityKeyBuilder.studentDocument(old.studentId, documentId))).toMatchObject({ studentId: old.studentId, storageKey, status: 'ready' });
    expect(await get(claimKey)).toMatchObject({ studentId: old.studentId, transferCertificateNumber: 'TC-42' });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, earlier, old.studentId))).toMatchObject({ transferCertificateNumber: 'TC-42' });
    await expect(client.send(new PutCommand({
      TableName: table, Item: { ...(await get(claimKey)), issueDate: '2025-03-02' }, ConditionExpression: 'attribute_not_exists(entityKey) OR studentId = :sid', ExpressionAttributeValues: { ':sid': old.studentId },
    }))).resolves.toBeDefined();
  });
});
