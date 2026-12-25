/**
 * A school exit ends the student's classroom memberships the way a drop does
 * (ACAD-3.B04, independent review of ACAD-QA-1), over DynamoDB Local: each
 * still-active StudentSectionAssociation at the school gets its last day (the
 * exit date, or the day it began if later), the
 * section's counter drops and an audit row is written; a second run changes
 * nothing; a membership at another school is left alone. A classroom add
 * that commits after the exit is refused by its check on the school
 * enrollment, so the student never stays active in a classroom. A promotion
 * commit's withdrawn and transferred_out end classrooms the same way; its
 * graduated and the year-end close leave them, since the year's rosters still
 * carry its results.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { PromotionCommitService } from '../../microservices/academics/src/promotion/promotion-commit.service';
import { SectionEnrollmentService } from '../../microservices/academics/src/sections/section-enrollment.service';
import { SectionRulesService } from '../../microservices/academics/src/sections/section-rules.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('an exit ends the student\'s classroom memberships (DynamoDB Local)', () => {
  const table = uniqueTableName('exit-cascade');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const otherSchool = randomUUID();
  const year = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'fixture-registrar', email: 'registrar', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's' };
  let ddb: DynamoDBClientService;
  let enrollments: EnrollmentService;
  let roster: SectionEnrollmentService;
  let promotion: PromotionCommitService;

  const put = (Item: unknown) => client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(Item)) }));
  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey }, ConsistentRead: true }))).Item;
  const audits = async (action: string) => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#ACAD#' },
  }))).Items ?? []).filter((a) => a.action === action);
  const counter = async (school: string, sectionId: string) => (await get(EntityKeyBuilder.section(school, sectionId)))?.currentEnrollment;
  const membership = (school: string, sectionId: string, studentId: string) => get(`SEC_ENROLL#${school}#${sectionId}#${studentId}`);

  const classroom = async (school: string, n: string) => {
    const s = createSectionEntity(tenantId, randomUUID(), school, {
      courseId: randomUUID(), courseName: `Course ${n}`, courseCode: `C-${n}`, academicYearId: year, sectionNumber: n, primaryTeacherId: randomUUID(),
      maxEnrollment: 30, currentEnrollment: 0, isActive: true, ...meta, version: 1,
    } as never);
    await put(s);
    return s.sectionId;
  };

  const pupil = async (schools: string[] = [schoolId]) => {
    const s = createStudentEntity(tenantId, randomUUID(), schoolId, {
      schoolId, primarySchoolId: schoolId, firstName: 'Asha', lastName: 'Rai', studentNumber: 'SN', status: 'active', currentGradeLevel: '5', dateOfBirth: '2015-01-01', gender: 'F', ...meta, version: 1,
    } as any);
    await put(s);
    for (const school of schools) {
      await put(createEnrollmentEntity(tenantId, randomUUID(), s.studentId, school, year, { gradeLevel: '5', status: 'enrolled', entryDate: '2026-04-14', ...meta, version: 1 } as any));
    }
    return s.studentId;
  };

  const withdraw = (studentId: string) =>
    enrollments.withdrawStudent(schoolId, year, studentId, { withdrawalDate: '2026-09-01', reason: 'Family moved', exitWithdrawTypeDescriptor: 'Withdrawn' } as never, ctx);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadExitReasonCatalog: 'off' } });
    for (const level of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const dataScope: any = { resolveScope: async () => ({ type: 'school' }), isStudentInScope: () => true, isSectionInScope: () => true };
    const events: any = new Proxy({}, { get: () => async () => undefined });
    const identity: any = { getTenantTimezone: async () => 'Asia/Kathmandu', getAcademicYears: async () => [{ yearId: year, status: 'active' }], getSchoolConfiguration: async () => ({ schoolDays: [0, 1, 2, 3, 4, 5] }) };
    const audit = new AcademicAuditService(ddb);
    enrollments = new EnrollmentService(ddb, identity, dataScope, events, {} as never, audit);
    enrollments.financeWebhooks = { send: jest.fn() } as never;
    roster = new SectionEnrollmentService(ddb, events, dataScope, new SectionRulesService(ddb, identity, dataScope), audit);
    promotion = new PromotionCommitService(ddb, events, audit);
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

  it('a withdraw ends each classroom at the school with an endDate, drops its counter and audits it; a second run changes nothing', async () => {
    const [a, b, elsewhere] = [await classroom(schoolId, 'A'), await classroom(schoolId, 'B'), await classroom(otherSchool, 'X')];
    const studentId = await pupil([schoolId, otherSchool]);
    await roster.enrollStudent(a, schoolId, studentId, ctx);
    await roster.enrollStudent(b, schoolId, studentId, ctx);
    await roster.enrollStudent(elsewhere, otherSchool, studentId, ctx);
    expect([await counter(schoolId, a), await counter(schoolId, b), await counter(otherSchool, elsewhere)]).toEqual([1, 1, 1]);

    // A joined the classroom before the exit date; B only after it.
    await client.send(new UpdateCommand({ TableName: table, Key: { tenantId, entityKey: `SEC_ENROLL#${schoolId}#${a}#${studentId}` }, UpdateExpression: 'SET beginDate = :d', ExpressionAttributeValues: { ':d': '2026-05-01' } }));
    const joinedB = (await membership(schoolId, b, studentId))!.enrolledAt.slice(0, 10);

    await withdraw(studentId);

    expect(await membership(schoolId, a, studentId)).toMatchObject({ isActive: false, endDate: '2026-09-01', dropReason: 'Student withdrawn: Family moved' });
    expect(await membership(schoolId, b, studentId)).toMatchObject({ isActive: false, endDate: joinedB > '2026-09-01' ? joinedB : '2026-09-01' });
    expect([await counter(schoolId, a), await counter(schoolId, b)]).toEqual([0, 0]);
    expect(await membership(otherSchool, elsewhere, studentId)).toMatchObject({ isActive: true });
    expect(await counter(otherSchool, elsewhere)).toBe(1);
    const dropped = (await audits('SECTION_STUDENT_DROPPED')).filter((r) => r.target.id.includes(studentId));
    expect(dropped).toHaveLength(2);

    const before = await Promise.all([membership(schoolId, a, studentId), membership(schoolId, b, studentId), counter(schoolId, a), counter(schoolId, b)]);
    await (enrollments as any).endSectionAssociations(client, ctx, schoolId, studentId, year, '2026-09-01', 'Student withdrawn: Family moved');
    expect(await Promise.all([membership(schoolId, a, studentId), membership(schoolId, b, studentId), counter(schoolId, a), counter(schoolId, b)])).toEqual(before);
    expect((await audits('SECTION_STUDENT_DROPPED')).filter((r) => r.target.id.includes(studentId))).toHaveLength(2);
  });

  it('a membership whose section counter has drifted to zero still ends; the counter stays at zero', async () => {
    const a = await classroom(schoolId, 'D');
    const studentId = await pupil();
    await roster.enrollStudent(a, schoolId, studentId, ctx);
    await client.send(new UpdateCommand({ TableName: table, Key: { tenantId, entityKey: EntityKeyBuilder.section(schoolId, a) }, UpdateExpression: 'SET currentEnrollment = :z', ExpressionAttributeValues: { ':z': 0 } }));
    await enrollments.markNoShow(schoolId, year, studentId, ctx);
    expect(await membership(schoolId, a, studentId)).toMatchObject({ isActive: false, endDate: expect.any(String), dropReason: 'No-show withdrawal' });
    expect(await counter(schoolId, a)).toBe(0);
  });

  it('a classroom add whose transaction commits after an exit is refused 409, and the classroom is unchanged', async () => {
    const a = await classroom(schoolId, 'R');
    const studentId = await pupil();
    const transactWrite = ddb.transactWrite.bind(ddb);
    let raced = false;
    const spy = jest.spyOn(ddb, 'transactWrite').mockImplementation(async (c, items) => {
      if (!raced && items.some((i) => i.ConditionCheck)) {
        raced = true;
        await withdraw(studentId);
      }
      return transactWrite(c, items);
    });
    try {
      await expect(roster.enrollStudent(a, schoolId, studentId, ctx)).rejects.toMatchObject({ status: 409, response: { code: 'ENROLLMENT_CHANGED' } });
    } finally {
      spy.mockRestore();
    }
    expect(raced).toBe(true);
    expect(await get(EntityKeyBuilder.enrollment(schoolId, year, studentId))).toMatchObject({ status: 'withdrawn' });
    expect(await membership(schoolId, a, studentId)).toBeUndefined();
    expect(await counter(schoolId, a)).toBe(0);
  });

  it('a promotion commit\'s withdrawn and transferred_out end the classrooms at the school; graduated and the year-end close leave them', async () => {
    // The last pupil takes no decision; the year-end close graduates it.
    const decisions = ['withdrawn', 'transferred_out', 'graduated', 'close'] as const;
    const pupils: Array<{ studentId: string; sectionId: string; decision: (typeof decisions)[number] }> = [];
    for (const [i, decision] of decisions.entries()) {
      const sectionId = await classroom(schoolId, `P${i}`);
      const studentId = await pupil();
      await roster.enrollStudent(sectionId, schoolId, studentId, ctx);
      pupils.push({ studentId, sectionId, decision });
    }
    const enrollmentIdOf = async (studentId: string) => (await get(EntityKeyBuilder.enrollment(schoolId, year, studentId)))!.enrollmentId as string;
    const result = await promotion.commit(schoolId, year, randomUUID(), {
      decisions: await Promise.all(pupils.slice(0, 3).map(async (p) => ({ enrollmentId: await enrollmentIdOf(p.studentId), decision: p.decision as 'withdrawn' | 'transferred_out' | 'graduated' }))),
    }, ctx);
    expect(result).toMatchObject({ committedCount: 3 });
    const today = new Date().toISOString().slice(0, 10);
    for (const p of pupils.slice(0, 2)) {
      expect(await membership(schoolId, p.sectionId, p.studentId)).toMatchObject({ isActive: false, endDate: today, dropReason: `Promotion commit: ${p.decision}` });
      expect(await counter(schoolId, p.sectionId)).toBe(0);
      expect((await audits('SECTION_STUDENT_DROPPED')).filter((r) => r.target.id.includes(p.studentId))).toHaveLength(1);
    }
    expect(await membership(schoolId, pupils[2]!.sectionId, pupils[2]!.studentId)).toMatchObject({ isActive: true });
    expect(await counter(schoolId, pupils[2]!.sectionId)).toBe(1);

    const closed = await enrollments.closeAcademicYearEnrollments(schoolId, year, '2027-03-31', ctx);
    expect(closed.errors).toBe(0);
    expect(await get(EntityKeyBuilder.enrollment(schoolId, year, pupils[3]!.studentId))).toMatchObject({ status: 'graduated', exitWithdrawTypeDescriptor: 'End of school year' });
    expect(await membership(schoolId, pupils[3]!.sectionId, pupils[3]!.studentId)).toMatchObject({ isActive: true });
    expect(await counter(schoolId, pupils[3]!.sectionId)).toBe(1);
  });
});
