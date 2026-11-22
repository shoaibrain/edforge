/**
 * ACAD-3.B08 (#1246.9): the grade mismatch report over DynamoDB Local reads
 * every page of classrooms and memberships and reports only the students
 * whose current grade is outside the course's grades.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { SectionEnrollmentService } from '../../microservices/academics/src/sections/section-enrollment.service';
import { createCourseEntity, createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { createSectionEnrollmentEntity } from '../../microservices/academics/src/common/entities/section-enrollment.entity';
import { EntityKeyBuilder, type RequestContext } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('grade mismatch report (DynamoDB Local, ACAD-3.B08)', () => {
  const table = uniqueTableName('grade-mismatch');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const year = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const ctx = { tenantId, userId: 'fixture-operator', jwtToken: 'jwt' } as RequestContext;
  const meta = { createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1 };
  const course = (grades: string[]) => createCourseEntity(tenantId, randomUUID(), schoolId, {
    courseCode: `C-${grades.join('')}`, courseName: `Course ${grades.join('')}`, gradeLevels: grades, credits: 1, subjectArea: 'science',
    courseType: 'required', typicalDuration: 'year', isActive: true, ...meta,
  } as never);
  const ecd = course(['ECD']);
  const nine = course(['9']);
  const section = (c: { courseId: string; courseName: string }, n: string, o: Record<string, unknown> = {}) => createSectionEntity(tenantId, randomUUID(), schoolId, {
    courseId: c.courseId, courseName: c.courseName, academicYearId: year, sectionNumber: n, primaryTeacherId: 't', maxEnrollment: 500,
    currentEnrollment: 0, isActive: true, ...meta, ...o,
  } as never);
  const ecdRoom = section(ecd, 'A');
  const nineRoom = section(nine, 'A');
  const lastYear = section(ecd, 'B', { academicYearId: randomUUID() });
  const member = (s: { sectionId: string; courseId?: string }, grade: string, active = true) => {
    const studentId = randomUUID();
    const row = createSectionEnrollmentEntity(tenantId, schoolId, s.sectionId, studentId, {
      courseId: s.courseId as string, academicYearId: year, studentName: `Pupil ${grade}`, currentGradeLevel: grade, enrolledBy: 'op',
    });
    return { studentId, row: { ...row, isActive: active } };
  };
  // Thirteen grade-1 to grade-10 pupils in ECD (the reported case), plus fillers that fit.
  const wrong = Array.from({ length: 13 }, (_, i) => member(ecdRoom, String((i % 10) + 1)));
  const fits = Array.from({ length: 30 }, () => member(ecdRoom, 'ECD'));
  const ended = member(ecdRoom, '7', false);
  const promoted = member(nineRoom, '9');
  const old = member(lastYear, '5');

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const rows = [
      ecd, nine, ecdRoom, nineRoom, lastYear,
      ...[...wrong, ...fits, ended, promoted, old].map((m) => m.row),
      { tenantId, entityKey: EntityKeyBuilder.student(promoted.studentId), entityType: 'STUDENT', currentGradeLevel: '10' },
    ];
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map(Item => ({ PutRequest: { Item } })) } }));
    }
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
  });

  it('reports the ECD classroom\'s grade 1–10 pupils and a promoted pupil, for the year only', async () => {
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const noop = new Proxy({}, { get: () => async () => undefined });
    const scope = { resolveScope: async () => ({ type: 'school', schoolId }), isSectionInScope: () => true, isStudentInScope: () => true };
    const service = new SectionEnrollmentService(ddb, noop as never, scope as never, noop as never, new AcademicAuditService(ddb));
    const out = await service.gradeMismatchReport(schoolId, year, ctx);
    expect(out).toMatchObject({ sectionsChecked: 2, studentsChecked: 13 + 30 + 1, mismatchCount: 14 });
    const bySection = Object.fromEntries(out.sections.map((s) => [s.sectionId, s.students.map((st) => st.studentId).sort()]));
    expect(bySection[ecdRoom.sectionId]).toEqual(wrong.map((m) => m.studentId).sort());
    expect(bySection[nineRoom.sectionId]).toEqual([promoted.studentId]);

    const everyYear = await service.gradeMismatchReport(schoolId, undefined, ctx);
    expect(everyYear.mismatchCount).toBe(15);
  });
});
