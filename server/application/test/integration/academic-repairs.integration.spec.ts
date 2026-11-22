import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { AcademicRepairsService } from '../../microservices/academics/src/repairs/academic-repairs.service';
import { SectionEnrollmentService } from '../../microservices/academics/src/sections/section-enrollment.service';
import { StudentsService } from '../../microservices/academics/src/students/students.service';
import { StudentMergeService } from '../../microservices/academics/src/students/student-merge.service';
import { createCourseEntity, createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { createSectionEnrollmentEntity } from '../../microservices/academics/src/common/entities/section-enrollment.entity';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

/**
 * ACAD-10.B03 — the four repairs over DynamoDB Local: a dry run changes
 * nothing, an apply fixes each row with one audit row in the same
 * transaction, and a second apply finds nothing to do and changes nothing.
 * Grade-mismatch and duplicates run the real audited drop and merge.
 */
describe('academic repairs over DynamoDB Local (ACAD-10.B03)', () => {
  const table = uniqueTableName('academic-repairs');
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const pk = `TENANT#${tenantId}#SCHOOL#${schoolId}`;
  const admin = { tenantId, userId: 'admin-1', role: 'TenantAdmin', jwtToken: '' } as never;
  const oldTable = process.env.TABLE_NAME;
  let svc: AcademicRepairsService;

  const get = (entityKey: string) => client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } })).then((r) => r.Item);
  const audits = () => client.send(new QueryCommand({
    TableName: table, IndexName: 'GSI1',
    KeyConditionExpression: 'gsi1pk = :pk AND begins_with(gsi1sk, :sk)',
    ExpressionAttributeValues: { ':pk': pk, ':sk': 'AUDIT#ACAD#' },
  })).then((r) => r.Items ?? []);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const ddb = new DynamoDBClientService();
    const scoped = Object.assign(Object.create(ddb), { getClient: async () => client });
    svc = new AcademicRepairsService(
      scoped, { resolveScope: async () => ({ type: 'school' }) } as never, new AcademicAuditService(ddb),
      { getTenantMetadata: async () => ({ tenantId, tenantTag: 'internal-dev' }) } as never, {} as never, {} as never, {} as never,
    );
    const items: Array<Record<string, unknown>> = [
      { tenantId, entityKey: `SECTION#${schoolId}#sec-a`, entityType: 'SECTION', sectionId: 'sec-a', schoolId, isActive: true, currentEnrollment: 5, gsi1pk: pk, gsi1sk: 'SECTION#c-1#A' },
      { tenantId, entityKey: `SECTION#${schoolId}#sec-b`, entityType: 'SECTION', sectionId: 'sec-b', schoolId, isActive: true, currentEnrollment: 1, gsi1pk: pk, gsi1sk: 'SECTION#c-1#B' },
      ...['s1', 's2'].map((s) => ({ tenantId, entityKey: `SEC_ENROLL#${schoolId}#sec-a#${s}`, entityType: 'SEC_ENROLL', isActive: true, gsi1pk: pk, gsi1sk: `SEC_ENROLL#sec-a#${s}` })),
      { tenantId, entityKey: `SEC_ENROLL#${schoolId}#sec-a#s3`, entityType: 'SEC_ENROLL', isActive: false, gsi1pk: pk, gsi1sk: 'SEC_ENROLL#sec-a#s3' },
      { tenantId, entityKey: `SEC_ENROLL#${schoolId}#sec-b#s1`, entityType: 'SEC_ENROLL', isActive: true, gsi1pk: pk, gsi1sk: 'SEC_ENROLL#sec-b#s1' },
      { tenantId, entityKey: `ENROLLMENT#${schoolId}#y1#st-1`, entityType: 'ENROLLMENT', enrollmentId: 'en-1', studentId: 'st-1', gsi1pk: pk, gsi1sk: 'ENROLLMENT#y1#st-1' },
      ...[['sc-1', 'en-1'], ['sc-2', 'en-gone']].map(([id, en]) => ({
        tenantId, entityKey: `EXAM_SCORE#e1#${id}`, entityType: 'EXAM_SCORE', examScoreId: id, examId: 'e1', enrollmentId: en, studentId: 'unknown',
        gsi1pk: `tenant#${tenantId}#school#${schoolId}`, gsi1sk: `exam-score#e1#ec-1#${en}`, gsi2pk: 'student#unknown',
      })),
    ];
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: items.map((Item) => ({ PutRequest: { Item } })) } }));
  });

  afterAll(async () => {
    process.env.TABLE_NAME = oldTable;
    await deleteCoreTable(raw, table);
  });

  it('section counters: dry run, apply with audit, then nothing left', async () => {
    const dry = await svc.sectionCounters({ schoolId }, admin);
    expect(dry.items).toEqual([{ key: { sectionId: 'sec-a' }, from: 5, to: 2, status: 'planned' }]);
    expect(await get(`SECTION#${schoolId}#sec-a`)).toMatchObject({ currentEnrollment: 5 });

    const applied = await svc.sectionCounters({ schoolId, apply: true, confirm: true }, admin);
    expect(applied.counts).toEqual({ planned: 0, applied: 1, skipped: 0 });
    expect(await get(`SECTION#${schoolId}#sec-a`)).toMatchObject({ currentEnrollment: 2, updatedBy: 'admin-1' });
    expect((await audits()).filter((a) => a.action === 'SECTION_COUNTER_REPAIRED')).toHaveLength(1);

    expect((await svc.sectionCounters({ schoolId, apply: true, confirm: true }, admin)).items).toEqual([]);
    expect((await svc.sectionCounters({ schoolId, apply: true, confirm: true, sectionIds: ['sec-a', 'sec-b', 'sec-none'] }, admin)).items).toEqual(
      ['sec-a', 'sec-b', 'sec-none'].map((sectionId) => ({ key: { sectionId }, status: 'skipped', reason: 'not_planned' })),
    );
    expect((await audits()).filter((a) => a.action === 'SECTION_COUNTER_REPAIRED')).toHaveLength(1);
  });

  it('exam score students: the resolvable score is re-pointed with its index key, the other counted; a second apply does nothing', async () => {
    const applied = await svc.examScoreStudents({ schoolId, apply: true, confirm: true }, admin);
    expect(applied).toMatchObject({ unresolved: 1, counts: { applied: 1, skipped: 0 } });
    expect(await get('EXAM_SCORE#e1#sc-1')).toMatchObject({ studentId: 'st-1', gsi2pk: 'student#st-1' });
    expect(await get('EXAM_SCORE#e1#sc-2')).toMatchObject({ studentId: 'unknown' });
    const again = await svc.examScoreStudents({ schoolId, apply: true, confirm: true }, admin);
    expect(again).toMatchObject({ unresolved: 1, items: [] });
    expect((await svc.examScoreStudents({ schoolId, apply: true, confirm: true, examScoreIds: ['sc-1', 'sc-2'] }, admin)).items).toEqual(
      ['sc-1', 'sc-2'].map((examScoreId) => ({ key: { examScoreId }, status: 'skipped', reason: 'not_planned' })),
    );
    expect((await audits()).filter((a) => a.action === 'EXAM_SCORE_STUDENT_REPAIRED')).toHaveLength(1);
  });
});

describe('grade-mismatch and duplicates repairs applied twice (DynamoDB Local, ACAD-10.B03, ACAD-REVIEW-79)', () => {
  const table = uniqueTableName('academic-repairs-twice');
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const thisYear = randomUUID();
  const lastYear = randomUUID();
  const admin = { tenantId, userId: 'admin-1', role: 'TenantAdmin', jwtToken: '' } as never;
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const meta = { createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1 };
  let svc: AcademicRepairsService;

  const course = createCourseEntity(tenantId, randomUUID(), schoolId, {
    courseCode: 'ECD-1', courseName: 'Early years', gradeLevels: ['ECD'], credits: 1, subjectArea: 'science', courseType: 'required', typicalDuration: 'year', isActive: true, ...meta,
  } as never);
  const section = createSectionEntity(tenantId, randomUUID(), schoolId, {
    courseId: course.courseId, courseName: course.courseName, academicYearId: thisYear, sectionNumber: 'A', primaryTeacherId: 't', maxEnrollment: 50,
    currentEnrollment: 2, isActive: true, ...meta,
  } as never);
  const member = (grade: string) => {
    const studentId = randomUUID();
    return { studentId, row: createSectionEnrollmentEntity(tenantId, schoolId, section.sectionId, studentId, { courseId: course.courseId, academicYearId: thisYear, studentName: `Pupil ${grade}`, currentGradeLevel: grade, enrolledBy: 'op' }) };
  };
  const misplaced = member('5');
  const fits = member('ECD');
  const twin = (status: string, studentNumber: string) => createStudentEntity(tenantId, randomUUID(), schoolId, {
    schoolId, primarySchoolId: schoolId, firstName: 'Priya', lastName: 'Adhikari', studentNumber, status, currentGradeLevel: '6', dateOfBirth: '2015-02-03', gender: 'F', guardians: [], ...meta,
  } as never);
  const old = twin('withdrawn', 'SN-257');
  const fresh = twin('active', 'SN-267');

  const partition = async () => {
    const out: Record<string, unknown>[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const r = await client.send(new QueryCommand({ TableName: table, KeyConditionExpression: 'tenantId = :t', ExpressionAttributeValues: { ':t': tenantId }, ExclusiveStartKey }));
      out.push(...(r.Items ?? []));
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return out.sort((a, b) => String(a.entityKey).localeCompare(String(b.entityKey)));
  };
  const audits = async (action: string) => (await partition()).filter((r) => r.action === action);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentMerge: 'enforce' } });
    for (const level of ['log', 'debug', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const scope = { resolveScope: async () => ({ type: 'school', schoolId }), isSectionInScope: () => true, isStudentInScope: () => true };
    const noop = new Proxy({}, { get: () => async () => undefined });
    const audit = new AcademicAuditService(ddb);
    svc = new AcademicRepairsService(
      ddb, scope as never, audit, { getTenantMetadata: async () => ({ tenantId, tenantTag: 'internal-dev' }) } as never,
      new SectionEnrollmentService(ddb, noop as never, scope as never, noop as never, audit),
      new (StudentsService as unknown as new (...deps: unknown[]) => StudentsService)(ddb, {}, {}, {}, scope, {}, {}, {}, {}),
      new StudentMergeService(ddb, scope as never, audit),
    );
    const rows = [
      course, section, misplaced.row, fits.row, old, fresh,
      createEnrollmentEntity(tenantId, randomUUID(), old.studentId, schoolId, lastYear, { gradeLevel: '5', status: 'withdrawn', entryDate: '2025-04-14', exitWithdrawDate: '2026-02-01', ...meta } as never),
      createEnrollmentEntity(tenantId, randomUUID(), fresh.studentId, schoolId, thisYear, { gradeLevel: '6', status: 'enrolled', entryDate: '2026-05-01', ...meta } as never),
    ];
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.map((r) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(r)) } })) } }));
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

  it('grade-mismatch: the chosen member is dropped once; a second apply drops nothing and changes no row', async () => {
    const dto = { schoolId, academicYearId: thisYear, items: [{ sectionId: section.sectionId, studentId: misplaced.studentId }] };
    const dry = await svc.gradeMismatch(dto, admin);
    expect(dry.items.map((i) => [i.key.studentId, i.status])).toEqual([[misplaced.studentId, 'planned']]);

    const first = await svc.gradeMismatch({ ...dto, apply: true, confirm: true }, admin);
    expect(first.counts).toEqual({ planned: 0, applied: 1, skipped: 0 });
    const after = await partition();
    expect(after.find((r) => r.entityKey === misplaced.row.entityKey)).toMatchObject({ isActive: false, dropReason: 'added_by_mistake' });
    expect(after.find((r) => r.entityKey === fits.row.entityKey)).toMatchObject({ isActive: true });
    expect(await audits('SECTION_STUDENT_DROPPED')).toHaveLength(1);

    const second = await svc.gradeMismatch({ ...dto, apply: true, confirm: true }, admin);
    expect(second.items).toEqual([{ key: { sectionId: section.sectionId, studentId: misplaced.studentId }, status: 'skipped', reason: 'not_planned' }]);
    expect(second.counts.applied).toBe(0);
    expect(await partition()).toEqual(after);
  });

  it('duplicates: the chosen pair is merged once; a second apply merges nothing and changes no row', async () => {
    const dry = await svc.duplicates({ schoolId }, admin);
    expect(dry.items).toHaveLength(1);
    const dto = { schoolId, items: [{ survivorStudentId: old.studentId, duplicateStudentId: fresh.studentId }], reason: 'Registered twice' };

    const first = await svc.duplicates({ ...dto, apply: true, confirm: true }, admin);
    expect(first.items.filter((i) => i.status === 'applied')).toHaveLength(1);
    const after = await partition();
    expect(after.find((r) => r.entityKey === fresh.entityKey)).toMatchObject({ mergedIntoStudentId: old.studentId });
    expect(await audits('STUDENT_MERGED')).toHaveLength(1);

    const second = await svc.duplicates({ ...dto, apply: true, confirm: true }, admin);
    expect(second.items).toEqual([{ key: { survivorStudentId: old.studentId, duplicateStudentId: fresh.studentId }, status: 'skipped', reason: 'not_planned' }]);
    expect(second.counts.applied).toBe(0);
    expect(await partition()).toEqual(after);
  });
});
