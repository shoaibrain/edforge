/**
 * #1612 / #1611 — papersMarked and marks left per exam, for the school and for
 * a teacher's own sections.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { examSummaryResponseSchema } from '@aibrains/shared-types';
import { ExamProgressService } from './exam-progress.service';

const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as any;
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const EXAM = '11111111-1111-4111-8111-111111111111';
const EC1 = '55555555-5555-4555-8555-555555555551';
const EC2 = '55555555-5555-4555-8555-555555555552';
const C1 = '66666666-6666-4666-8666-666666666661';
const C2 = '66666666-6666-4666-8666-666666666662';

const exam = { examId: EXAM, schoolId: SCHOOL, status: 'in_progress', isActive: true, academicYearId: 'ay', gradeLevels: ['5'] };
const enrol = (studentId: string, gradeLevel = '5', status = 'active') => ({ studentId, gradeLevel, status });
const score = (examCourseId: string, studentId: string) => ({ examCourseId, studentId });

function build(scope: any, rows: { ec: any[]; scores: any[]; enrollments: any[]; cards?: any[] }) {
  const ddb: any = {
    getClient: jest.fn<any>().mockResolvedValue({}),
    getItem: jest.fn<any>(async (_c: any, _t: string, key: string) => {
      if (key.startsWith('EXAM#')) return exam;
      if (key.startsWith('COURSE#')) return { gradeLevels: ['5'] };
      return null;
    }),
    queryGSI: jest.fn<any>(async (_c: any, index: string, _pk: string, sk: string) => {
      const items = sk.startsWith('course#') ? rows.ec : sk.startsWith('exam-score#') ? rows.scores
        : sk.startsWith('ENROLLMENT#') ? rows.enrollments : rows.cards ?? [];
      return { items, lastEvaluatedKey: undefined, hasMore: false };
    }),
  };
  return new ExamProgressService(ddb, { resolveScope: jest.fn<any>().mockResolvedValue(scope) } as any);
}

const papers = [
  { examCourseId: EC1, courseId: C1, courseName: 'Maths' },
  { examCourseId: EC2, courseId: C2, courseName: 'Science' },
];

describe('ExamProgressService.summary', () => {
  it('counts a paper marked once every active student of the grade has a mark', async () => {
    const svc = build({ type: 'school' }, {
      ec: papers,
      enrollments: [enrol('s1'), enrol('s2'), enrol('s3', '5', 'withdrawn'), enrol('s4', '9')],
      scores: [score(EC1, 's1'), score(EC1, 's2'), score(EC2, 's1')],
      cards: [{ status: 'draft' }, { status: 'published' }, { status: 'published', isActive: false }],
    });
    const out = await svc.summary(EXAM, SCHOOL, ctx);
    expect(examSummaryResponseSchema.parse(out)).toMatchObject({
      papersTotal: 2, papersMarked: 1, marksExpected: 4, marksEntered: 3, marksLeft: 1, scope: 'school',
      resultCards: { draft: 1, published: 1 },
    });
    expect(out.papers.find((p) => p.examCourseId === EC2)).toMatchObject({ expected: 2, entered: 1, marksLeft: 1, marked: false });
  });

  it("measures a teacher only on the students of their own sections of the paper's course", async () => {
    const svc = build({ type: 'section', sections: [{ sectionId: 'x', courseId: C1, studentIds: ['s1', 's2'] }] }, {
      ec: papers,
      enrollments: [enrol('s1'), enrol('s2'), enrol('s3')],
      scores: [score(EC1, 's1'), score(EC1, 's3')],
    });
    const out = await svc.summary(EXAM, SCHOOL, ctx);
    expect(out).toMatchObject({ scope: 'mine', papersTotal: 1, papersMarked: 0, marksExpected: 2, marksEntered: 1, marksLeft: 1 });
  });

  it('leaves other grades in a teacher\'s classrooms out of the count', async () => {
    const svc = build({ type: 'section', sections: [{ sectionId: 'x', courseId: C1, studentIds: ['s1', 's4'] }, { sectionId: 'y', courseId: C2, studentIds: ['s4'] }] }, {
      ec: papers,
      enrollments: [enrol('s1'), enrol('s4', '9')],
      scores: [],
    });
    const out = await svc.summary(EXAM, SCHOOL, ctx);
    expect(out).toMatchObject({ scope: 'mine', papersTotal: 1, marksExpected: 1, marksLeft: 1 });
  });

  it('404s an exam that does not exist', async () => {
    const svc = build({ type: 'school' }, { ec: [], scores: [], enrollments: [] });
    (svc as any).ddb.getItem = jest.fn<any>().mockResolvedValue(null);
    await expect(svc.summary(EXAM, SCHOOL, ctx)).rejects.toMatchObject({ response: { errorCode: 'EXAM_NOT_FOUND' } });
  });

  it('skips tombstoned papers (isActive: false) from progress totals and paper list (#1772)', async () => {
    const EC3 = '55555555-5555-4555-8555-555555555553';
    const C3 = '66666666-6666-4666-8666-666666666663';
    const svc = build({ type: 'school' }, {
      ec: [
        ...papers,
        { examCourseId: EC3, courseId: C3, courseName: 'History', isActive: false },
      ],
      enrollments: [enrol('s1'), enrol('s2')],
      scores: [score(EC1, 's1'), score(EC1, 's2'), score(EC2, 's1')],
    });
    const out = await svc.summary(EXAM, SCHOOL, ctx);
    expect(out).toMatchObject({
      papersTotal: 2,
      papersMarked: 1,
      marksExpected: 4,
      marksEntered: 3,
      marksLeft: 1,
    });
    expect(out.papers.map((p) => p.examCourseId)).toEqual([EC1, EC2]);
  });
});
