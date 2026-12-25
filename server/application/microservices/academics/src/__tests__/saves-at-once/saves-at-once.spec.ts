/** Two people saving the same record at once: one is told, neither is silently written over. */
jest.unmock('@aws-sdk/lib-dynamodb');
jest.unmock('@aws-sdk/client-dynamodb');

import { ResultCardsService } from '../../results/result-cards.service';
import { GradesService } from '../../grades/grades.service';
import { SectionAttendanceService } from '../../section-attendance/section-attendance.service';
import { StudentsService } from '../../students/students.service';
import { AcademicAuditService } from '../../common/services/academic-audit.service';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import { raceTable } from './table';

const events: any = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

/** Runs the saves together and returns, for each, 'saved' or the code it was refused with. */
const outcomes = async (...saves: Array<Promise<unknown>>) =>
  (await Promise.allSettled(saves)).map((r) =>
    r.status === 'fulfilled' ? 'saved' : ((r.reason as any).response?.errorCode ?? (r.reason as any).response?.code ?? (r.reason as Error).message));

describe('report card', () => {
  const key = EntityKeyBuilder.resultCard('enr-1', 'card-1');
  const card = {
    tenantId: 't1', entityKey: key, entityType: 'RESULT_CARD', cardId: 'card-1', enrollmentId: 'enr-1', examId: 'exam-1', termId: 'term-1',
    academicYearId: 'ay-1', schoolId: 'school-1', studentId: 'stu-1', courseScores: [], status: 'draft', isTerminalExam: false,
    conduct: null, classTeacherRemark: null, isActive: true, version: 1,
  };
  function build() {
    const table = raceTable();
    table.seed(card);
    const service = new ResultCardsService(table.db, events, { handleResultPublished: jest.fn().mockResolvedValue(null) } as any);
    table.together(2, key);
    return { table, service };
  }
  const remark = (s: ResultCardsService, text: string, version?: number) => s.updateRemark('card-1', 'enr-1', { classTeacherRemark: text } as any, ctx, undefined, version);
  const publish = (s: ResultCardsService) => s.publishResultCard('card-1', 'enr-1', {} as any, ctx);

  it('a remark saved while the card is being published cannot turn it back into a draft', async () => {
    const { table, service } = build();
    expect(await outcomes(publish(service), remark(service, 'late'))).toEqual(['saved', 'RESULT_LOCKED']);
    expect(table.row(key)).toMatchObject({ status: 'published', classTeacherRemark: null });
  });

  it('publishing over a remark saved meanwhile is refused, and the remark stays', async () => {
    const { table, service } = build();
    expect(await outcomes(remark(service, 'kept'), publish(service))).toEqual(['saved', 'VERSION_CONFLICT']);
    expect(table.row(key)).toMatchObject({ status: 'draft', classTeacherRemark: 'kept' });
  });

  it('conduct and remark saved at once: the second is told, the first stays', async () => {
    const { table, service } = build();
    expect(await outcomes(service.updateConduct('card-1', 'enr-1', { conduct: 'good' } as any, ctx), remark(service, 'r'))).toEqual(['saved', 'VERSION_CONFLICT']);
    expect(table.row(key)).toMatchObject({ conduct: 'good', classTeacherRemark: null });
  });

  it('two publishes: one publishes, the other hears it is already published', async () => {
    const { service } = build();
    expect(await outcomes(publish(service), publish(service))).toEqual(['saved', 'RESULT_ALREADY_PUBLISHED']);
  });

  it('a page that says it read an older card is refused', async () => {
    const { table, service } = build();
    table.together(0, key);
    await remark(service, 'first', 1);
    expect(await outcomes(remark(service, 'second', 1))).toEqual(['VERSION_CONFLICT']);
  });

  it('publish-all reads a card again when a remark lands, and publishes it with the remark', async () => {
    const table = raceTable();
    table.seed(card, { tenantId: 't1', entityKey: EntityKeyBuilder.exam('school-1', 'exam-1'), isActive: true });
    table.db.queryGSI = async () => ({ items: [table.row(key)], hasMore: false });
    const service = new ResultCardsService(table.db, events, { handleResultPublished: jest.fn().mockResolvedValue(null) } as any);
    table.together(2, key);
    const [all, one] = await Promise.all([
      service.publishExamCards({ schoolId: 'school-1', examId: 'exam-1' } as any, ctx),
      service.updateRemark('card-1', 'enr-1', { classTeacherRemark: 'kept' } as any, ctx),
    ]);
    expect(all).toMatchObject({ published: 1, failed: [] });
    expect(one.classTeacherRemark).toBe('kept');
    expect(table.row(key)).toMatchObject({ status: 'published', classTeacherRemark: 'kept' });
  });
});

describe('gradebook marks', () => {
  const key = EntityKeyBuilder.grade('stu-1', 'course-1', 'term-1');
  const policy = { letterGrades: [{ letter: 'A', minPercentage: 0, maxPercentage: 100, gpaPoints: 4, isPassing: true }], categoryWeights: [], roundingRule: 'nearest', minimumPassingGrade: 40 };
  const scope: any = { resolveScope: async () => ({}), isStudentInScope: () => true, checkStudentInScope: async () => true, isSectionInScope: () => true };
  const build = () => {
    const table = raceTable();
    const service = new GradesService(table.db, events, { getDefaultPolicyEntity: async () => policy } as any, scope, new AcademicAuditService(table.db));
    return { table, service };
  };
  const record = (s: GradesService, assignmentName: string, earnedPoints: number) => s.recordAssignmentGrade({
    studentId: 'stu-1', schoolId: 'school-1', courseId: 'course-1', termId: 'term-1', academicYearId: 'ay-1', teacherId: 'teacher-1',
    assignment: { assignmentId: assignmentName, assignmentName, assignmentType: 'homework', categoryId: 'hw', possiblePoints: 100, earnedPoints },
  } as any, ctx, policy as any, true);

  it('two first marks at once: both are saved and neither is refused', async () => {
    const { table, service } = build();
    table.together(2, key);
    expect(await outcomes(record(service, 'HW1', 90), record(service, 'HW2', 80))).toEqual(['saved', 'saved']);
    expect(table.row(key).assignments.map((a: any) => a.assignmentName).sort()).toEqual(['HW1', 'HW2']);
  });

  const ROW = ['HW1', 'HW2', 'HW3', 'HW4', 'HW5', 'HW6', 'HW7', 'HW8'];
  const typed = (s: GradesService, student: string, name: string, earnedPoints: number) => s.recordAssignmentGrade({
    studentId: student, schoolId: 'school-1', courseId: 'course-1', termId: 'term-1', academicYearId: 'ay-1', teacherId: 'teacher-1',
    assignment: { assignmentId: name, assignmentName: name, assignmentType: 'homework', categoryId: 'hw', possiblePoints: 100, earnedPoints },
  } as any, ctx, policy as any, true);
  const marks = (table: ReturnType<typeof raceTable>, student: string) => Object.fromEntries(
    table.row(EntityKeyBuilder.grade(student, 'course-1', 'term-1')).assignments.map((a: any) => [a.assignmentName, a.earnedPoints]));
  const pause = () => new Promise((resolve) => setTimeout(resolve, 3));
  /** Types the row without waiting for any save, then goes back and retypes one cell. */
  const typeRow = async (s: GradesService, student: string) => {
    const saves: Array<Promise<unknown>> = [];
    for (const [i, name] of ROW.entries()) { saves.push(typed(s, student, name, 50 + i)); await pause(); }
    saves.push(typed(s, student, 'HW3', 10)); await pause();
    saves.push(typed(s, student, 'HW3', 99));
    return saves;
  };
  const expected = Object.fromEntries(ROW.map((name, i) => [name, name === 'HW3' ? 99 : 50 + i]));

  it('a new student row typed quickly, one cell retyped twice: every mark saved, the last value typed wins', async () => {
    const { table, service } = build();
    table.together(2, EntityKeyBuilder.grade('stu-1', 'course-1', 'term-1'));
    expect(await outcomes(...(await typeRow(service, 'stu-1')))).toEqual(Array(10).fill('saved'));
    expect(marks(table, 'stu-1')).toEqual(expected);
  });

  it('the same with every save in flight at the same moment', async () => {
    const { table, service } = build();
    expect(await outcomes(...ROW.map((name, i) => typed(service, 'stu-1', name, 50 + i)))).toEqual(Array(8).fill('saved'));
    expect(Object.keys(marks(table, 'stu-1')).sort()).toEqual(ROW);
  });

  it('two students at once', async () => {
    const { table, service } = build();
    const saves = (await Promise.all([typeRow(service, 'stu-1'), typeRow(service, 'stu-2')])).flat();
    expect(await outcomes(...saves)).toEqual(Array(20).fill('saved'));
    expect(marks(table, 'stu-1')).toEqual(expected);
    expect(marks(table, 'stu-2')).toEqual(expected);
  });

  it('an earlier value that reaches the row after a later one does not replace it', async () => {
    const { table, service } = build();
    await record(service, 'HW1', 50);
    const read = table.db.getItem.bind(table.db);
    let held = false;
    table.db.getItem = async (...args: unknown[]) => {
      if (!held) { held = true; await pause(); await record(service, 'HW1', 90); }
      return read(...args);
    };
    await record(service, 'HW1', 10);
    expect(table.row(key).assignments[0].earnedPoints).toBe(90);
  });

  it('order is by when the request reached the gateway, not when a function got to it', async () => {
    const { table, service } = build();
    const at = jest.spyOn(require('@codegenie/serverless-express'), 'getCurrentInvoke');
    const gateway = (requestTimeEpoch: number) => at.mockReturnValue({ event: { requestContext: { requestTimeEpoch } } } as any);
    const typedAt = Date.now() - 5_000;
    gateway(typedAt + 1_000); await record(service, 'HW1', 90);
    gateway(typedAt); await record(service, 'HW1', 10);
    at.mockRestore();
    expect(table.row(key).assignments[0].earnedPoints).toBe(90);
  });

  it('two different pieces of work at once on a graded student: both are kept', async () => {
    const { table, service } = build();
    await record(service, 'HW0', 50);
    table.together(2, key);
    expect(await outcomes(record(service, 'HW1', 90), record(service, 'HW2', 80))).toEqual(['saved', 'saved']);
    expect(table.row(key).assignments.map((a: any) => a.assignmentName).sort()).toEqual(['HW0', 'HW1', 'HW2']);
  });

  it('finalising marks that changed after they were read is refused', async () => {
    const { table, service } = build();
    await record(service, 'HW1', 50);
    const read = table.db.getItem.bind(table.db);
    let changed = false;
    table.db.getItem = async (...args: unknown[]) => {
      const stored = await read(...args);
      if (!changed) { changed = true; await record(service, 'HW2', 90); }
      return stored;
    };
    expect(await outcomes(service.finalizeGrade('stu-1', 'course-1', 'term-1', ctx, 'school-1'))).toEqual(['VERSION_CONFLICT']);
    expect(table.row(key).isFinal).toBe(false);
  });
});

describe('class attendance', () => {
  const STUDENT = '11111111-1111-1111-1111-111111111111';
  const base = { sectionId: 'sec-1', date: '2026-06-05', schoolId: 'school-1' };
  const key = EntityKeyBuilder.sectionAttendance(base.date, base.sectionId, STUDENT);
  function build() {
    const table = raceTable();
    const scope: any = { resolveScope: async () => ({}), isStudentInScope: () => true, checkSectionWrite: async () => undefined, checkStudentInScope: async () => true };
    const service = new SectionAttendanceService(table.db, events, { getAcademicYear: async () => ({ yearId: 'ay-1' }) } as any, scope,
      { deriveSchoolAttendance: async () => undefined } as any, new AcademicAuditService(table.db));
    jest.spyOn(service as any, 'validateInstructionalDay').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'loadSection').mockResolvedValue({ courseName: 'Math', academicYearId: 'ay-1' });
    jest.spyOn(service as any, 'resolveStudentNames').mockResolvedValue(new Map());
    jest.spyOn(service as any, 'refreshTaken').mockResolvedValue(undefined);
    table.db.queryGSI = async () => ({ items: [{ studentId: STUDENT, isActive: true, enrolledAt: '2026-04-14T00:00:00Z' }], hasMore: false });
    return { table, service };
  }
  const roll = (s: SectionAttendanceService, status: string) => s.recordBulkSectionAttendance({ ...base, records: [{ studentId: STUDENT, status }] } as any, ctx);

  it('two first marks for one student at once: the second is refused', async () => {
    const { table, service } = build();
    table.together(2, key);
    const one = (status: string) => service.recordSectionAttendance({ ...base, studentId: STUDENT, status } as any, ctx);
    expect(await outcomes(one('absent'), one('present'))).toEqual(['saved', 'ATTENDANCE_VERSION_CONFLICT']);
    expect(table.row(key).status).toBe('absent');
  });

  it('two roll calls at once for a new day: the second learns which student was not saved', async () => {
    const { table, service } = build();
    table.together(2, key);
    const [first, second] = await Promise.all([roll(service, 'absent'), roll(service, 'present')]);
    expect(first.recordsCreated).toBe(1);
    expect(second.errors).toEqual([{ studentId: STUDENT, error: 'ATTENDANCE_VERSION_CONFLICT' }]);
    expect(table.row(key).status).toBe('absent');
  });

  it('two roll calls at once over a saved mark: the second is refused', async () => {
    const { table, service } = build();
    await roll(service, 'present');
    table.together(2, key);
    const [first, second] = await Promise.all([roll(service, 'absent'), roll(service, 'late')]);
    expect(first.recordsUpdated).toBe(1);
    expect(second.errors).toEqual([{ studentId: STUDENT, error: 'ATTENDANCE_VERSION_CONFLICT' }]);
    expect(table.row(key).status).toBe('absent');
  });
});

describe('guardians', () => {
  const key = 'STUDENT#stu-1';
  const guardian = (guardianId: string, firstName: string) => ({ guardianId, relationship: 'father', firstName, lastName: 'One', email: `${firstName.toLowerCase()}@example.test`, isPrimary: guardianId === 'g1', canPickup: true, hasPortalAccess: false });
  function build(marked = false) {
    const table = raceTable();
    table.seed({ tenantId: 't1', entityKey: key, entityType: 'STUDENT', studentId: 'stu-1', firstName: 'Test', lastName: 'Student', primarySchoolId: 'school-1', currentGradeLevel: '1', status: 'active', version: 1, guardians: [guardian('g1', 'Asha')] });
    const service = new (StudentsService as any)(table.db, events, { userExistsInTenant: async () => true }, {}, { invalidateScope: () => undefined }, {}, {});
    service.toStudentResponse = (s: unknown) => s;
    if (marked) {
      table.seed({ tenantId: 't1', entityKey: 'STUDENT#stu-2', entityType: 'STUDENT', studentId: 'stu-2', guardians: [{ ...guardian('g9', 'Asha'), contactRestricted: true }] });
    }
    table.together(2, key);
    return { table, service: service as StudentsService };
  }
  const edit = (s: StudentsService, second: string) => s.updateStudent('stu-1', { guardians: [guardian('g1', 'Asha'), { ...guardian('g2', second), guardianId: undefined }] } as any, ctx);

  it('two edits of the guardians list at once: the second is refused, the first guardian added stays', async () => {
    const { table, service } = build();
    expect(await outcomes(edit(service, 'Bina'), edit(service, 'Chet'))).toEqual(['saved', 'VERSION_CONFLICT']);
    expect(table.row(key).guardians.map((g: any) => g.firstName)).toEqual(['Asha', 'Bina']);
  });

  it('linking a parent account while the list is edited keeps both', async () => {
    const { table, service } = build();
    expect(await outcomes(edit(service, 'Bina'), service.linkGuardianToUser('stu-1', 'user-9', 'g1', undefined as any, ctx))).toEqual(['saved', 'saved']);
    expect(table.row(key).guardians.map((g: any) => g.firstName)).toEqual(['Asha', 'Bina']);
    expect(table.row(key).guardians[0].userId).toBe('user-9');
  });

  it('a person marked no contact on a sibling record is still not linked while the list is edited', async () => {
    const { table, service } = build(true);
    expect(await outcomes(edit(service, 'Bina'), service.linkGuardianToUser('stu-1', 'user-9', 'g1', undefined as any, ctx))).toEqual(['saved', 'CONTACT_RESTRICTED']);
    expect(table.row(key).guardians.map((g: any) => g.firstName)).toEqual(['Asha', 'Bina']);
    expect(table.row(key).guardians[0].userId).toBeUndefined();
  });
});
