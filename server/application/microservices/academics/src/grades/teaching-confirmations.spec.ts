/**
 * ACAD-4.B08 (#1252 "to confirm"): the two behaviours the classroom pages rely
 * on, pinned through the real GradesService record paths over an in-memory
 * grade table:
 *   - the assessment id is stored exactly as sent, on single and bulk record,
 *     so a classwork item and its marks column share one id;
 *   - in the term average a blank mark is left out, a missing mark counts as
 *     zero and an excused mark is left out (ADR-03), with or without weights,
 *     matching the shared-types `markState` classification (S1.B12).
 */
import { markState } from '@aibrains/shared-types';
import { GradesService } from './grades.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import type { Grade } from '../common/entities/grade.entity';
import type { GradingPolicyEntity } from '../common/entities/grading-policy.entity';
import type { RequestContext } from '../common/entities/base.entity';

const SCHOOL = 'school-001';
const ASSESSMENT = '5d0c1a52-6f1e-4d7b-9a43-2c9e0b7e5a11';
const context: RequestContext = { userId: 'teacher-001', tenantId: 'tenant-001', email: '', role: 'Teacher', jwtToken: 'jwt' };

class GradeTable {
  rows = new Map<string, Grade>();
  async getClient() { return {}; }
  async getItem(_c: unknown, _t: string, key: string) { return this.rows.get(key) ?? null; }
  async putItem(_c: unknown, item: Grade) { this.rows.set(item.entityKey, structuredClone(item)); }
  async updateItem(_c: unknown, _t: string, key: string, _expr: string, values: Record<string, any>) {
    const row = this.rows.get(key)!;
    for (const field of ['assignments', 'categoryGrades', 'numericGrade', 'letterGrade', 'gpaPoints', 'isPassing']) {
      if (`:${field}` in values) (row as any)[field] = values[`:${field}`];
    }
    row.version = (row.version ?? 0) + 1;
    return row;
  }
  async queryGSI() { return { items: [] }; }
  seat(sectionId: string, studentIds: string[], courseId = 'course-001') {
    this.rows.set(`SECTION#${SCHOOL}#${sectionId}`, { schoolId: SCHOOL, courseId } as never);
    for (const id of studentIds) this.rows.set(`SEC_ENROLL#${SCHOOL}#${sectionId}#${id}`, { entityKey: id } as never);
  }
  grade(studentId: string): Grade {
    return [...this.rows.values()].find(g => g.studentId === studentId)!;
  }
}

function service(table: GradeTable, policy: Partial<GradingPolicyEntity> | null) {
  const events = new Proxy({}, { get: () => async () => undefined });
  const policies = { getDefaultPolicyEntity: async () => policy };
  const scope = {
    resolveScope: async () => ({ type: 'school', schoolId: SCHOOL }),
    isStudentInScope: () => true,
    checkStudentInScope: async () => true,
    isSectionInScope: () => true,
  };
  return new GradesService(table as never, events as never, policies as never, scope as never, new AcademicAuditService(table as never));
}

const unweighted = null;
const weighted: Partial<GradingPolicyEntity> = {
  letterGrades: [],
  categoryWeights: [
    { categoryId: 'hw', categoryName: 'Homework', weight: 50 },
    { categoryId: 'test', categoryName: 'Tests', weight: 50 },
  ],
  roundingRule: 'nearest',
  minimumPassingGrade: 35,
};

const base = { schoolId: SCHOOL, courseId: 'course-001', termId: 'term-1', academicYearId: 'year-001', teacherId: 'staff-1' };
const assessment = (id: string | undefined, categoryId = 'hw') => ({
  ...(id && { assignmentId: id }), assignmentName: `Quiz ${id ?? 'new'}`, assignmentType: 'quiz' as const, categoryId, possiblePoints: 10,
});

async function term(policy: Partial<GradingPolicyEntity> | null, marks: Array<Record<string, unknown>>, categoryId = 'hw') {
  const table = new GradeTable();
  const grades = service(table, policy);
  await grades.recordAssignmentGrade(
    { ...base, studentId: 'learner', assignment: { ...assessment('scored-8', 'test'), earnedPoints: 8 } } as never, context,
  );
  for (const [i, mark] of marks.entries()) {
    await grades.recordAssignmentGrade(
      { ...base, studentId: 'learner', assignment: { ...assessment(`other-${i}`, categoryId), ...mark } } as never, context,
    );
  }
  return table.grade('learner');
}

describe('teaching confirmations (ACAD-4.B08)', () => {
  describe('the assessment id is kept as sent', () => {
    it('single record stores the caller\'s assignmentId, and a second record of it replaces the mark in place', async () => {
      const table = new GradeTable();
      const grades = service(table, unweighted);
      await grades.recordAssignmentGrade({ ...base, studentId: 'learner', assignment: { ...assessment(ASSESSMENT), earnedPoints: 4 } } as never, context);
      await grades.recordAssignmentGrade({ ...base, studentId: 'learner', assignment: { ...assessment(ASSESSMENT), earnedPoints: 9 } } as never, context);

      expect(table.grade('learner').assignments.map(a => [a.assignmentId, a.earnedPoints])).toEqual([[ASSESSMENT, 9]]);
    });

    it('bulk record stores the caller\'s assignmentId on every student\'s grade', async () => {
      const table = new GradeTable();
      table.seat('section-001', ['a', 'b', 'c']);
      const result = await service(table, unweighted).recordBulkGrades({
        ...base,
        sectionId: 'section-001',
        courseName: 'Maths',
        assignment: assessment(ASSESSMENT),
        grades: [{ studentId: 'a', earnedPoints: 7 }, { studentId: 'b' }, { studentId: 'c', isMissing: true }],
      } as never, context);

      expect(result).toEqual({ recorded: 3, errors: [] });
      expect(['a', 'b', 'c'].map(s => table.grade(s).assignments.map(a => a.assignmentId))).toEqual([[ASSESSMENT], [ASSESSMENT], [ASSESSMENT]]);
    });

    it('bulk record without an id gives every student the same new id', async () => {
      const table = new GradeTable();
      table.seat('section-001', ['a', 'b']);
      await service(table, unweighted).recordBulkGrades({
        ...base, sectionId: 'section-001', courseName: 'Maths', assignment: assessment(undefined),
        grades: [{ studentId: 'a', earnedPoints: 7 }, { studentId: 'b', earnedPoints: 3 }],
      } as never, context);

      const [a, b] = ['a', 'b'].map(s => table.grade(s).assignments[0].assignmentId);
      expect(a).toEqual(expect.any(String));
      expect(b).toBe(a);
    });
  });

  describe.each([
    ['without weights', unweighted, 'hw'],
    ['with category weights, in the same category', weighted, 'test'],
  ])('the term average %s', (_label, policy, categoryId) => {
    it('scored only: 8 of 10 is 80', async () => {
      expect((await term(policy, [], categoryId)).numericGrade).toBe(80);
    });

    it('a blank mark is left out of the average', async () => {
      const blank = { earnedPoints: undefined };
      expect(markState(blank)).toBe('blank');
      expect((await term(policy, [blank], categoryId)).numericGrade).toBe(80);
    });

    it('a missing mark counts as zero', async () => {
      const missing = { isMissing: true };
      expect(markState(missing)).toBe('missing');
      expect((await term(policy, [missing], categoryId)).numericGrade).toBe(40);
    });

    it('an excused mark is left out, even when it carries points', async () => {
      const excused = { isExcused: true, earnedPoints: 0 };
      expect(markState(excused)).toBe('excused');
      expect((await term(policy, [excused], categoryId)).numericGrade).toBe(80);
    });

    it('a scored zero is not blank: it counts', async () => {
      const zero = { earnedPoints: 0 };
      expect(markState(zero)).toBe('scored');
      expect((await term(policy, [zero], categoryId)).numericGrade).toBe(40);
    });
  });

  it('with weights, a category holding only blank marks is left out of the weighting', async () => {
    const grade = await term(weighted, [{ earnedPoints: undefined }], 'hw');
    expect(grade.numericGrade).toBe(80);
  });

  it('with weights, a category holding only a missing mark weighs in at zero', async () => {
    const grade = await term(weighted, [{ isMissing: true }], 'hw');
    expect(grade.numericGrade).toBe(40);
  });
});
