/**
 * ACAD-4.B07 (#1265.2, #1265.3, ADR-06): part 2 of the write lock. A classroom
 * term with a finalized grade refuses grade and classwork writes for that term
 * (TERM_FINALIZED); an archived course takes no new classrooms or offerings
 * (COURSE_ARCHIVED). Each write path is driven under each flag mode; the paged
 * read and the unfinalize lift run over DynamoDB Local in
 * test/integration/term-course-lock.integration.spec.ts. A mark naming no
 * classroom is locked by its grade's classroom (ACAD-REVIEW-34).
 */
import { assertTermOpen, courseWriteBlock } from './section-state';
import { ClassworkService } from '../classwork/classwork.service';
import { GradesService } from '../grades/grades.service';
import { SectionsService } from '../sections/sections.service';
import { CourseOfferingService } from '../courses/course-offering.service';
import { EntityKeyBuilder, type RequestContext } from './entities/base.entity';
import { sectionEnrollmentKey } from './entities/section-enrollment.entity';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const TERM_SECTION = 'section-term';
const YEAR_SECTION = 'section-year';
const CLOSED_SECTION = 'section-closed';
const ctx = { tenantId: TENANT, userId: 'u1', jwtToken: 'jwt', email: 'op@school.test' } as RequestContext;

const section = (sectionId: string, o: object = {}) => ({
  tenantId: TENANT, entityKey: `SECTION#${SCHOOL}#${sectionId}`, sectionId, schoolId: SCHOOL, courseId: 'course-1', isActive: true, version: 1, ...o,
});

class Table {
  writes = 0;
  finalized = new Set([`${TERM_SECTION}|term-1`, `${YEAR_SECTION}|term-1`, `${CLOSED_SECTION}|term-1`]);
  rows: Record<string, unknown> = {
    [`SECTION#${SCHOOL}#${TERM_SECTION}`]: section(TERM_SECTION, { termId: 'term-1' }),
    [`SECTION#${SCHOOL}#${YEAR_SECTION}`]: section(YEAR_SECTION),
    [`SECTION#${SCHOOL}#${CLOSED_SECTION}`]: section(CLOSED_SECTION, { termId: 'term-1', status: 'closed', endDate: '2026-11-10' }),
    [`COURSE#${SCHOOL}#archived`]: { courseId: 'archived', schoolId: SCHOOL, courseName: 'Old', courseCode: 'OLD', isActive: true, archived: true },
    [`COURSE#${SCHOOL}#live`]: { courseId: 'live', schoolId: SCHOOL, courseName: 'New', courseCode: 'NEW', isActive: true },
    ...Object.fromEntries([TERM_SECTION, YEAR_SECTION, CLOSED_SECTION].map((sectionId) => [
      sectionEnrollmentKey(SCHOOL, sectionId, 'student-1'),
      { tenantId: TENANT, sectionId, schoolId: SCHOOL, studentId: 'student-1', isActive: true },
    ])),
  };
  gradeQueries: Array<{ sk: string; values: Record<string, unknown> }> = [];
  async getClient() { return {}; }
  getTableName() { return 'academics'; }
  async getItem(_c: unknown, _t: string, key: string) { return this.rows[key] ?? null; }
  async queryGSI(_c: unknown, _i: string, _pk: string, sk: string, _o: string, _f: string, values: Record<string, unknown> = {}) {
    if (sk.startsWith('GRADE#') && values[':final'] === true) {
      this.gradeQueries.push({ sk, values });
      const hit = this.finalized.has(`${values[':section']}|${values[':term']}`);
      return { items: hit ? [{ isFinal: true }] : [], hasMore: false };
    }
    return { items: [], hasMore: false };
  }
  async query() { return { items: [], hasMore: false }; }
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
  return {
    table,
    classwork: new ClassworkService(db, noop as never, scope as never, { check: async () => undefined } as never),
    grades: new GradesService(db, noop as never, noop as never, scope as never, {} as never),
    sections: new SectionsService(db, noop as never, noop as never, scope as never, { schoolDays: async () => [0, 1, 2, 3, 4, 5] } as never),
    offerings: new CourseOfferingService(db, noop as never),
  };
}
type Services = ReturnType<typeof services>;

const mark = { studentId: 'student-1', courseId: 'course-1', schoolId: SCHOOL, termId: 'term-1', academicYearId: 'year-1', teacherId: 't1' };
const GRADE_WRITES: Array<[string, (s: Services, sectionId: string) => Promise<unknown>]> = [
  ['grades.record', (s, id) => s.grades.recordAssignmentGrade({ ...mark, sectionId: id, assignment: { assignmentId: 'a1', assignmentName: 'Quiz', assignmentType: 'quiz', possiblePoints: 10, earnedPoints: 5 } } as never, ctx)],
  ['grades.recordBulk', (s, id) => s.grades.recordBulkGrades({ ...mark, sectionId: id, assignment: { assignmentName: 'Quiz', assignmentType: 'quiz', possiblePoints: 10 }, grades: [{ studentId: 'student-1', earnedPoints: 5 }] } as never, ctx)],
  ['grades.record naming no classroom (the grade\'s classroom)', (s, id) => {
    s.table.rows[EntityKeyBuilder.grade('student-1', 'course-1', 'term-1')] = { ...mark, sectionId: id, isFinal: false, assignments: [], version: 1 };
    return s.grades.recordAssignmentGrade({ ...mark, assignment: { assignmentId: 'a1', assignmentName: 'Quiz', assignmentType: 'quiz', possiblePoints: 10, earnedPoints: 5 } } as never, ctx);
  }],
];
const CLASSWORK_WRITES: Array<[string, (s: Services, sectionId: string) => Promise<unknown>]> = [
  ['classwork.createTopic', (s, id) => s.classwork.createTopic({ sectionId: id, schoolId: SCHOOL, name: 'Unit' } as never, ctx)],
  ['classwork.updateTopic', (s, id) => s.classwork.updateTopic('topic', SCHOOL, id, { name: 'Unit' } as never, ctx)],
  ['classwork.deleteTopic', (s, id) => s.classwork.deleteTopic('topic', SCHOOL, id, ctx)],
  ['classwork.createItem', (s, id) => s.classwork.createItem({ sectionId: id, schoolId: SCHOOL, type: 'assignment', title: 'x', status: 'draft' } as never, ctx)],
  ['classwork.updateItem', (s, id) => s.classwork.updateItem('item', SCHOOL, id, { title: 'y' } as never, ctx)],
  ['classwork.deleteItem', (s, id) => s.classwork.deleteItem('item', SCHOOL, id, ctx)],
  ['classwork.reorderItems', (s, id) => s.classwork.reorderItems(SCHOOL, id, [], ctx)],
];
const COURSE_WRITES: Array<[string, (s: Services, courseId: string) => Promise<unknown>]> = [
  ['sections.create', (s, courseId) => s.sections.createSection({ schoolId: SCHOOL, courseId, academicYearId: 'year-1', sectionNumber: 'A', primaryTeacherId: 't1', maxEnrollment: 30 } as never, ctx)],
  ['courseOfferings.create', (s, courseId) => s.offerings.createCourseOffering({ schoolId: SCHOOL, courseId, academicSessionId: 'session-1' } as never, ctx)],
];

const setFlags = (flags: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: flags }); };
const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e: { response?: { code?: string } }) => e?.response?.code ?? 'other');

afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });

describe('write lock part 2 (ACAD-4.B07)', () => {
  it('the course rule blocks only an archived course', () => {
    expect(courseWriteBlock({ courseId: 'c', archived: true })).toEqual(expect.objectContaining({ code: 'COURSE_ARCHIVED', meta: { courseId: 'c' } }));
    expect(courseWriteBlock({ courseId: 'c' })).toBeUndefined();
    expect(courseWriteBlock({ courseId: 'c', archived: false })).toBeUndefined();
  });

  it('reads the classroom\'s course-term grades for a final one, by key prefix and exact filter', async () => {
    const table = new Table();
    setFlags({ acadTermCourseLock: 'enforce' });
    await expect(assertTermOpen(table as never, ctx, SCHOOL, TERM_SECTION, 'course-1', 'term-1', 'r')).rejects.toMatchObject({
      status: 409, response: { code: 'TERM_FINALIZED', meta: { sectionId: TERM_SECTION, courseId: 'course-1', termId: 'term-1' } },
    });
    expect(table.gradeQueries[0]).toEqual({ sk: 'GRADE#course-1#term-1', values: { ':section': TERM_SECTION, ':term': 'term-1', ':final': true } });
    await expect(assertTermOpen(table as never, ctx, SCHOOL, TERM_SECTION, 'course-1', 'term-2', 'r')).resolves.toBeUndefined();
  });

  describe.each([...GRADE_WRITES, ...CLASSWORK_WRITES])('%s', (_route, write) => {
    it('off: not read and not refused', async () => {
      const s = services();
      await write(s, TERM_SECTION).catch(() => undefined);
      expect(s.table.gradeQueries).toHaveLength(0);
    });

    it('warn: counted, not refused', async () => {
      setFlags({ acadTermCourseLock: 'warn' });
      const lines: string[] = [];
      jest.spyOn(process.stdout, 'write').mockImplementation(((l: string) => { lines.push(l); return true; }) as never);
      expect(await outcome(write(services(), TERM_SECTION))).not.toBe('TERM_FINALIZED');
      expect(lines.some((l) => l.includes('"AcadTermCourseLock":1') && l.includes('"code":"TERM_FINALIZED"'))).toBe(true);
    });

    it('enforce: refused with TERM_FINALIZED and nothing written', async () => {
      setFlags({ acadTermCourseLock: 'enforce' });
      const s = services();
      expect(await outcome(write(s, TERM_SECTION))).toBe('TERM_FINALIZED');
      expect(s.table.writes).toBe(0);
    });

    it('enforce with the closed lock: SECTION_CLOSED wins over TERM_FINALIZED', async () => {
      setFlags({ acadTermCourseLock: 'enforce', acadSectionClosedLock: 'enforce' });
      expect(await outcome(write(services(), CLOSED_SECTION))).toBe('SECTION_CLOSED');
    });
  });

  it.each(GRADE_WRITES)('enforce: %s for an open term is not refused', async (_route, write) => {
    setFlags({ acadTermCourseLock: 'enforce' });
    const s = services();
    s.table.finalized.clear();
    expect(await outcome(write(s, TERM_SECTION))).not.toBe('TERM_FINALIZED');
  });

  it.each(CLASSWORK_WRITES)('enforce: %s in a classroom without a term is not locked by a term', async (_route, write) => {
    setFlags({ acadTermCourseLock: 'enforce' });
    const s = services();
    expect(await outcome(write(s, YEAR_SECTION))).not.toBe('TERM_FINALIZED');
    expect(s.table.gradeQueries).toHaveLength(0);
  });

  it('enforce: a bulk record naming no classroom is refused per student by the grade\'s classroom term', async () => {
    setFlags({ acadTermCourseLock: 'enforce' });
    const s = services();
    s.table.rows[EntityKeyBuilder.grade('student-1', 'course-1', 'term-1')] = { ...mark, sectionId: TERM_SECTION, isFinal: false, assignments: [], version: 1 };
    const result = await s.grades.recordBulkGrades({
      ...mark, assignment: { assignmentName: 'Quiz', assignmentType: 'quiz', possiblePoints: 10 }, grades: [{ studentId: 'student-1', earnedPoints: 5 }],
    } as never, ctx);
    expect(result).toEqual({ recorded: 0, errors: [{ studentId: 'student-1', error: expect.stringContaining('term is finalized') }] });
    expect(s.table.writes).toBe(0);
  });

  it('bulk record reads the term state once, not once per student', async () => {
    setFlags({ acadTermCourseLock: 'enforce' });
    const s = services();
    s.table.finalized.clear();
    for (const studentId of ['a', 'b', 'c']) {
      s.table.rows[sectionEnrollmentKey(SCHOOL, TERM_SECTION, studentId)] = { sectionId: TERM_SECTION, studentId, isActive: true };
    }
    await s.grades.recordBulkGrades({
      ...mark, sectionId: TERM_SECTION, assignment: { assignmentName: 'Quiz', assignmentType: 'quiz', possiblePoints: 10 },
      grades: [{ studentId: 'a', earnedPoints: 1 }, { studentId: 'b', earnedPoints: 2 }, { studentId: 'c', earnedPoints: 3 }],
    } as never, ctx);
    expect(s.table.gradeQueries).toHaveLength(1);
  });

  describe.each(COURSE_WRITES)('%s', (_route, write) => {
    it('off: an archived course is not refused by the lock', async () => {
      expect(await outcome(write(services(), 'archived'))).not.toBe('COURSE_ARCHIVED');
    });

    it('enforce: an archived course is refused with COURSE_ARCHIVED and nothing written; a live one is not', async () => {
      setFlags({ acadTermCourseLock: 'enforce' });
      const s = services();
      expect(await outcome(write(s, 'archived'))).toBe('COURSE_ARCHIVED');
      expect(s.table.writes).toBe(0);
      expect(await outcome(write(services(), 'live'))).not.toBe('COURSE_ARCHIVED');
    });
  });
});
