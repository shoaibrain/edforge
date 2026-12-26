/**
 * #1532 (W1C-1.3): a grade names a classroom only if it exists at the school,
 * teaches the grade's course and has the student on its roster. Over
 * DynamoDB Local with the real GradesService. With the closed-classroom lock
 * at enforce, naming another classroom no longer moves a mark past the lock
 * of the classroom the grade belongs to.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { GradesService } from '../../microservices/academics/src/grades/grades.service';
import { createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { createSectionEnrollmentEntity, sectionEnrollmentKey } from '../../microservices/academics/src/common/entities/section-enrollment.entity';
import { EntityKeyBuilder, type RequestContext } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('grade record names a real classroom (DynamoDB Local, #1532)', () => {
  const table = uniqueTableName('grade-section');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const otherSchool = randomUUID();
  const year = randomUUID();
  const course = randomUUID();
  const otherCourse = randomUUID();
  const seated = randomUUID();
  const dropped = randomUUID();
  const outsider = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const oldFlags = process.env.CORE_FLAGS_JSON;
  const ctx = { tenantId, userId: 'fixture-operator', email: 'operator@school.test', jwtToken: 'jwt' } as RequestContext;
  const meta = { createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1 };
  const section = (school: string, courseId: string, status?: string) => createSectionEntity(tenantId, randomUUID(), school, {
    courseId, academicYearId: year, sectionNumber: 'A', primaryTeacherId: 't', maxEnrollment: 30,
    currentEnrollment: 0, isActive: true, ...(status && { status, endDate: '2026-11-10' }), ...meta,
  } as never);
  const open = section(schoolId, course);
  const closed = section(schoolId, course, 'closed');
  const foreign = section(otherSchool, course);
  const otherCourseSection = section(schoolId, otherCourse);
  const seat = (sectionId: string, studentId: string) => createSectionEnrollmentEntity(tenantId, schoolId, sectionId, studentId, {
    courseId: course, academicYearId: year, enrolledBy: 'op',
  });
  const noop = new Proxy({}, { get: () => async () => undefined });
  const policies = { getDefaultPolicyEntity: async () => null };
  const scope = { resolveScope: async () => ({ type: 'school', schoolId }), isStudentInScope: () => true, checkStudentInScope: async () => true, isSectionInScope: () => true };
  let ddb: DynamoDBClientService;
  let grades: GradesService;

  const record = (studentId: string, sectionId: string | undefined, courseId = course) => grades.recordAssignmentGrade({
    schoolId, studentId, courseId, termId: 'term-1', academicYearId: year, teacherId: 't', ...(sectionId && { sectionId }),
    assignment: { assignmentId: randomUUID(), assignmentName: 'Quiz', assignmentType: 'quiz', categoryId: 'hw', possiblePoints: 10, earnedPoints: 7 },
  } as never, ctx);
  const bulk = (studentIds: string[], sectionId: string, courseId = course) => grades.recordBulkGrades({
    schoolId, sectionId, courseId, courseName: 'Maths', termId: 'term-1', academicYearId: year, teacherId: 't',
    assignment: { assignmentName: 'Test', assignmentType: 'quiz', categoryId: 'hw', possiblePoints: 10 },
    grades: studentIds.map((studentId) => ({ studentId, earnedPoints: 6 })),
  } as never, ctx);
  const gradeRow = async (studentId: string, courseId = course) => (await client.send(new GetCommand({
    TableName: table, Key: { tenantId, entityKey: EntityKeyBuilder.grade(studentId, courseId, 'term-1') }, ConsistentRead: true,
  }))).Item;

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = '{}';
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: [
      open, closed, foreign, otherCourseSection,
      seat(open.sectionId, seated), seat(closed.sectionId, seated), seat(open.sectionId, dropped),
    ].map(Item => ({ PutRequest: { Item } })) } }));
    await client.send(new UpdateCommand({
      TableName: table, Key: { tenantId, entityKey: sectionEnrollmentKey(schoolId, open.sectionId, dropped) },
      UpdateExpression: 'SET isActive = :f', ExpressionAttributeValues: { ':f': false },
    }));
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    grades = new GradesService(ddb, noop as never, policies as never, scope as never, new AcademicAuditService(ddb));
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
    if (oldFlags === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = oldFlags;
  });

  it('a classroom that does not exist is refused with 404 SECTION_NOT_FOUND, and nothing is written', async () => {
    await expect(record(outsider, randomUUID())).rejects.toMatchObject({ status: 404, response: { code: 'SECTION_NOT_FOUND' } });
    expect(await gradeRow(outsider)).toBeUndefined();
  });

  it('a classroom at another school is refused with 404 SECTION_NOT_FOUND', async () => {
    await expect(record(seated, foreign.sectionId)).rejects.toMatchObject({ status: 404, response: { code: 'SECTION_NOT_FOUND' } });
  });

  it('a classroom that teaches another course is refused with 400 SECTION_COURSE_MISMATCH', async () => {
    await expect(record(seated, otherCourseSection.sectionId)).rejects.toMatchObject({
      status: 400, response: { code: 'SECTION_COURSE_MISMATCH', meta: { sectionCourseId: otherCourse } },
    });
  });

  it('a student never on the roster is refused with 400 SECTION_STUDENT_NOT_ENROLLED', async () => {
    await expect(record(outsider, open.sectionId)).rejects.toMatchObject({ status: 400, response: { code: 'SECTION_STUDENT_NOT_ENROLLED' } });
    expect(await gradeRow(outsider)).toBeUndefined();
  });

  it('a seated student is graded, and a student who has since dropped can still have a past mark recorded', async () => {
    await record(seated, open.sectionId);
    await record(dropped, open.sectionId);
    expect(await gradeRow(seated)).toMatchObject({ sectionId: open.sectionId });
    expect(await gradeRow(dropped)).toMatchObject({ sectionId: open.sectionId });
  });

  it('bulk: a missing classroom, another course or anyone off the roster refuses the whole batch, and nothing is written', async () => {
    const fresh = randomUUID();
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: [seat(open.sectionId, fresh)].map(Item => ({ PutRequest: { Item } })) } }));
    await expect(bulk([fresh], randomUUID())).rejects.toMatchObject({ status: 404, response: { code: 'SECTION_NOT_FOUND' } });
    await expect(bulk([fresh], otherCourseSection.sectionId)).rejects.toMatchObject({ status: 400, response: { code: 'SECTION_COURSE_MISMATCH' } });
    await expect(bulk([fresh, outsider], open.sectionId)).rejects.toMatchObject({
      status: 400, response: { code: 'SECTION_STUDENT_NOT_ENROLLED', meta: { studentIds: [outsider] } },
    });
    expect(await gradeRow(fresh)).toBeUndefined();
    expect(await bulk([fresh, dropped], open.sectionId)).toMatchObject({ recorded: 2, errors: [] });
    expect(await gradeRow(fresh)).toMatchObject({ sectionId: open.sectionId });
  });

  it('enforce: naming an open classroom does not get past the lock of the closed classroom the grade belongs to', async () => {
    process.env.CORE_FLAGS_JSON = '{}';
    const student = randomUUID();
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: [seat(closed.sectionId, student), seat(open.sectionId, student)]
      .map(Item => ({ PutRequest: { Item } })) } }));
    await record(student, closed.sectionId);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSectionClosedLock: 'enforce' } });
    try {
      await expect(record(student, open.sectionId)).rejects.toMatchObject({ status: 409, response: { code: 'SECTION_CLOSED' } });
      await expect(record(student, randomUUID())).rejects.toMatchObject({ status: 404, response: { code: 'SECTION_NOT_FOUND' } });
      expect((await gradeRow(student))?.assignments).toHaveLength(1);
    } finally {
      process.env.CORE_FLAGS_JSON = '{}';
    }
  });
});
