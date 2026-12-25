/**
 * ACAD-3.B10 (#1265.1, ADR-06): one rule for a closed classroom, called by
 * every enroll, section-attendance, grade, classwork and classroom-edit write.
 * Each write path is driven against a closed classroom under each flag mode.
 * The single finalize and a record naming no classroom are locked by the
 * grade's own classroom (ACAD-REVIEW-22).
 */
import { SECTION_OPEN, assertSectionOpen, sectionWriteBlock } from './section-state';
import { ClassworkService } from '../classwork/classwork.service';
import { SectionAttendanceService } from '../section-attendance/section-attendance.service';
import { GradesService } from '../grades/grades.service';
import { SectionEnrollmentService } from '../sections/section-enrollment.service';
import { SectionsService } from '../sections/sections.service';
import { AcademicAuditService } from './services/academic-audit.service';
import { EntityKeyBuilder, type RequestContext } from './entities/base.entity';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const CLOSED = 'section-closed';
const OPEN = 'section-open';
const STUDENT = 'student-1';
const ctx = { tenantId: TENANT, userId: 'u1', jwtToken: 'jwt', email: 'op@school.test' } as RequestContext;

const sectionRow = (sectionId: string, o: object = {}) => ({
  tenantId: TENANT, entityKey: `SECTION#${SCHOOL}#${sectionId}`, entityType: 'SECTION', sectionId, schoolId: SCHOOL, courseId: 'course-1',
  academicYearId: 'year-1', sectionNumber: sectionId, primaryTeacherId: 't1', maxEnrollment: 30, currentEnrollment: 1, isActive: true, version: 1, ...o,
});

class Table {
  writes = 0;
  rows: Record<string, unknown> = {
    [`SECTION#${SCHOOL}#${CLOSED}`]: sectionRow(CLOSED, { status: 'closed', endDate: '2026-11-10' }),
    [`SECTION#${SCHOOL}#${OPEN}`]: sectionRow(OPEN),
    [`SEC_ENROLL#${SCHOOL}#${CLOSED}#${STUDENT}`]: { studentId: STUDENT, sectionId: CLOSED, schoolId: SCHOOL, isActive: true, enrolledAt: '2026-04-01T00:00:00Z' },
    [`SEC_ENROLL#${SCHOOL}#${OPEN}#${STUDENT}`]: { studentId: STUDENT, sectionId: OPEN, schoolId: SCHOOL, isActive: true, enrolledAt: '2026-04-01T00:00:00Z' },
    [`STUDENT#${STUDENT}`]: { entityType: 'STUDENT', status: 'active', firstName: 'A', lastName: 'B' },
    [`SEC_ATTEND#2026-11-18#${CLOSED}#${STUDENT}`]: { studentId: STUDENT, sectionId: CLOSED, schoolId: SCHOOL, date: '2026-11-18', status: 'present', version: 1 },
  };
  async getClient() { return {}; }
  getTableName() { return 'academics'; }
  async getItem(_c: unknown, _t: string, key: string) { return this.rows[key] ?? null; }
  async queryGSI() { return { items: [], hasMore: false }; }
  async query() { return { items: [], hasMore: false }; }
  async batchGetItems() { return []; }
  async putItem() { this.writes++; }
  async updateItem() { this.writes++; return {}; }
  async deleteItem() { this.writes++; }
  async transactWrite() { this.writes++; }
}

const noop = new Proxy({}, { get: () => async () => undefined });
const scope = {
  resolveScope: async () => ({ type: 'school', schoolId: SCHOOL }),
  isStudentInScope: () => true,
  checkStudentInScope: async () => true,
  isSectionInScope: () => true,
  checkSectionWrite: async () => undefined,
};

function services() {
  const table = new Table();
  const db = table as never;
  const enrollment = new SectionEnrollmentService(db, noop as never, scope as never, noop as never, new AcademicAuditService(db));
  return {
    table,
    classwork: new ClassworkService(db, noop as never, scope as never, { check: async () => undefined } as never),
    attendance: new SectionAttendanceService(db, noop as never, noop as never, scope as never, noop as never, {} as never),
    grades: new GradesService(db, noop as never, noop as never, scope as never, {} as never),
    enrollment,
    sections: new SectionsService(db, noop as never, noop as never, scope as never, noop as never),
  };
}

type Services = ReturnType<typeof services>;
const grade = { studentId: STUDENT, courseId: 'course-1', schoolId: SCHOOL, termId: 'term-1', academicYearId: 'year-1', teacherId: 't1' };

const WRITES: Array<[string, (s: Services, sectionId: string) => Promise<unknown>]> = [
  ['classwork.createTopic', (s, id) => s.classwork.createTopic({ sectionId: id, schoolId: SCHOOL, name: 'Unit' } as never, ctx)],
  ['classwork.updateTopic', (s, id) => s.classwork.updateTopic('topic', SCHOOL, id, { name: 'Unit' } as never, ctx)],
  ['classwork.deleteTopic', (s, id) => s.classwork.deleteTopic('topic', SCHOOL, id, ctx)],
  ['classwork.createItem', (s, id) => s.classwork.createItem({ sectionId: id, schoolId: SCHOOL, type: 'assignment', title: 'x', status: 'draft' } as never, ctx)],
  ['classwork.updateItem', (s, id) => s.classwork.updateItem('item', SCHOOL, id, { title: 'y' } as never, ctx)],
  ['classwork.deleteItem', (s, id) => s.classwork.deleteItem('item', SCHOOL, id, ctx)],
  ['classwork.reorderItems', (s, id) => s.classwork.reorderItems(SCHOOL, id, [], ctx)],
  ['sectionAttendance.record', (s, id) => s.attendance.recordSectionAttendance({ studentId: STUDENT, sectionId: id, schoolId: SCHOOL, date: '2026-11-19', status: 'present' } as never, ctx)],
  ['sectionAttendance.bulk', (s, id) => s.attendance.recordBulkSectionAttendance({ sectionId: id, schoolId: SCHOOL, date: '2026-11-19', records: [{ studentId: STUDENT, status: 'present' }] } as never, ctx)],
  ['sectionAttendance.update', (s, id) => s.attendance.updateSectionAttendance('2026-11-18', id, STUDENT, { status: 'late' } as never, ctx, SCHOOL)],
  ['grades.record', (s, id) => s.grades.recordAssignmentGrade({ ...grade, sectionId: id, assignment: { assignmentId: 'a1', assignmentName: 'Quiz', assignmentType: 'quiz', possiblePoints: 10, earnedPoints: 5 } } as never, ctx)],
  ['grades.recordBulk', (s, id) => s.grades.recordBulkGrades({ ...grade, sectionId: id, assignment: { assignmentName: 'Quiz', assignmentType: 'quiz', possiblePoints: 10 }, grades: [{ studentId: STUDENT, earnedPoints: 5 }] } as never, ctx)],
  ['grades.finalizeBulk', (s, id) => s.grades.bulkFinalizeGrades(id, 'term-1', SCHOOL, ctx)],
  ['grades.finalize', (s, id) => {
    s.table.rows[EntityKeyBuilder.grade(STUDENT, 'course-1', 'term-1')] = { ...grade, sectionId: id, isFinal: false, version: 1 };
    return s.grades.finalizeGrade(STUDENT, 'course-1', 'term-1', ctx, SCHOOL);
  }],
  ['grades.record naming no classroom (the grade\'s classroom)', (s, id) => {
    s.table.rows[EntityKeyBuilder.grade(STUDENT, 'course-1', 'term-1')] = { ...grade, sectionId: id, isFinal: false, assignments: [], version: 1 };
    return s.grades.recordAssignmentGrade({ ...grade, assignment: { assignmentId: 'a1', assignmentName: 'Quiz', assignmentType: 'quiz', possiblePoints: 10, earnedPoints: 5 } } as never, ctx);
  }],
  ['sections.enroll', (s, id) => s.enrollment.enrollStudent(id, SCHOOL, 'student-2', ctx)],
  ['sections.enrollBatch', (s, id) => s.enrollment.enrollStudents(id, SCHOOL, ['student-2'], ctx)],
  ['sections.drop', (s, id) => s.enrollment.dropStudent(id, SCHOOL, STUDENT, ctx)],
  ['sections.update', (s, id) => s.sections.updateSection(id, SCHOOL, { sectionName: 'Renamed' }, ctx)],
];

afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });
const setMode = (mode: string) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSectionClosedLock: mode } }); };

describe('the closed-classroom rule (ACAD-3.B10)', () => {
  it('blocks only a closed classroom, with its last day', () => {
    expect(sectionWriteBlock({ sectionId: 's', status: 'closed', endDate: '2026-11-10' }))
      .toEqual(expect.objectContaining({ code: 'SECTION_CLOSED', meta: { sectionId: 's', endDate: '2026-11-10' } }));
    expect(sectionWriteBlock({ sectionId: 's' })).toBeUndefined();
    expect(sectionWriteBlock({ sectionId: 's', status: 'open' })).toBeUndefined();
    expect(SECTION_OPEN.condition).toBe('(attribute_not_exists(#sectionStatus) OR #sectionStatus <> :sectionClosed)');
  });

  it('off reads nothing; warn counts and passes; enforce refuses', async () => {
    const table = new Table();
    const get = jest.spyOn(table, 'getItem');
    await assertSectionOpen(table as never, ctx, SCHOOL, CLOSED, 'r');
    expect(get).not.toHaveBeenCalled();
    const lines: string[] = [];
    jest.spyOn(process.stdout, 'write').mockImplementation(((l: string) => { lines.push(l); return true; }) as never);
    setMode('warn');
    await expect(assertSectionOpen(table as never, ctx, SCHOOL, CLOSED, 'r')).resolves.toBeUndefined();
    expect(lines.some((l) => l.includes('"AcadSectionClosedLock":1'))).toBe(true);
    setMode('enforce');
    await expect(assertSectionOpen(table as never, ctx, SCHOOL, CLOSED, 'r')).rejects.toMatchObject({ status: 409, response: { code: 'SECTION_CLOSED' } });
    await expect(assertSectionOpen(table as never, ctx, SCHOOL, OPEN, 'r')).resolves.toBeUndefined();
  });
});

describe('every classroom write refuses a closed classroom under enforce (ACAD-3.B10)', () => {
  it.each(WRITES)('%s', async (_route, write) => {
    setMode('enforce');
    const s = services();
    await expect(write(s, CLOSED)).rejects.toMatchObject({ status: 409, response: { code: 'SECTION_CLOSED', meta: { sectionId: CLOSED } } });
    expect(s.table.writes).toBe(0);
  });

  it.each(WRITES)('%s: the flag off keeps today\'s behaviour', async (_route, write) => {
    const s = services();
    await write(s, CLOSED).catch((e) => expect(e?.response?.code).not.toBe('SECTION_CLOSED'));
  });

  it('a move into a closed classroom is refused, and a close moving its own students out is not', async () => {
    setMode('enforce');
    const s = services();
    await expect(s.enrollment.moveStudent(OPEN, SCHOOL, STUDENT, { toSectionId: CLOSED }, ctx)).rejects.toMatchObject({ response: { code: 'SECTION_CLOSED' } });
    await expect(s.enrollment.moveStudent(CLOSED, SCHOOL, STUDENT, { toSectionId: OPEN }, ctx)).rejects.toMatchObject({ response: { code: 'SECTION_CLOSED' } });
    await expect(s.enrollment.moveStudent(CLOSED, SCHOOL, STUDENT, { toSectionId: OPEN }, ctx, { fromClosingSection: true })).resolves.toMatchObject({ toSectionId: OPEN });
  });

  it('enforce adds the open-classroom condition to the enroll transaction', async () => {
    setMode('enforce');
    const s = services();
    const tx = jest.spyOn(s.table, 'transactWrite');
    s.table.rows[`ENROLLMENT#${SCHOOL}#year-1#student-2`] = { entityType: 'ENROLLMENT', status: 'enrolled' };
    s.table.rows['STUDENT#student-2'] = { entityType: 'STUDENT', status: 'active' };
    await s.enrollment.enrollStudent(OPEN, SCHOOL, 'student-2', ctx);
    const counter = (tx.mock.calls[0] as unknown as [unknown, Array<{ Update?: { ConditionExpression: string; ExpressionAttributeNames: object } }>])[1][1].Update;
    expect(counter?.ConditionExpression).toContain(SECTION_OPEN.condition);
    expect(counter?.ExpressionAttributeNames).toEqual(SECTION_OPEN.names);
  });
});
