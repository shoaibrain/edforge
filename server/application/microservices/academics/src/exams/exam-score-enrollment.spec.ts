/**
 * ACAD-7.B09 (#1285) — an exam score's enrollment is resolved in the exam's
 * school and year. `acadExamScoreEnrollment`: off keeps the placeholder
 * student, warn records the metric and still writes, enforce refuses.
 * DynamoDB Local coverage: test/integration/discovery-gaps.integration.spec.ts.
 */
import { NotFoundException } from '@nestjs/common';
import { ExamScoresService } from './exam-scores.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
const exam = { examId: 'x', schoolId: 's', status: 'scheduled', academicYearId: 'ay', termId: 'tm' };
const course = { examCourseId: 'c', examId: 'x', schoolId: 's', maxMarks: 100 };
const enrollment = { enrollmentId: 'e1', studentId: 'stu-1', academicYearId: 'ay' };

function make() {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('EXAM_COURSE#') ? course : exam)),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => ({ items: sk === 'ENROLLMENT#ay#' ? [enrollment] : sk === 'course#' ? [course] : [] })),
    putItem: jest.fn().mockResolvedValue(undefined),
    getTableName: () => 'tbl',
    transactWrite: jest.fn().mockResolvedValue(undefined),
  };
  const events = new Proxy({}, { get: () => () => Promise.resolve() }) as any;
  const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: 's' }) };
  return { svc: new ExamScoresService(ddb as any, events, dataScope as any), ddb };
}

describe('exam score enrollment resolution', () => {
  const setMode = (mode: string) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadExamScoreEnrollment: mode } }); };
  afterAll(() => { delete process.env.CORE_FLAGS_JSON; });

  it('reads the exam year\'s enrollments and stamps the student', async () => {
    setMode('enforce');
    const { svc, ddb } = make();
    const out = await svc.recordScore('x', 's', { examCourseId: 'c', enrollmentId: 'e1', rawScore: 10 }, ctx);
    expect(out.studentId).toBe('stu-1');
    expect(ddb.queryGSI).toHaveBeenCalledWith(expect.anything(), 'GSI1', 'TENANT#t#SCHOOL#s', 'ENROLLMENT#ay#', 'begins_with',
      undefined, undefined, undefined, expect.any(Number), true, undefined);
  });

  it('warn writes the placeholder and records AcadExamScoreEnrollmentMissing', async () => {
    setMode('warn');
    const lines: string[] = [];
    const spy = jest.spyOn(process.stdout, 'write').mockImplementation((l: any) => { lines.push(String(l)); return true; });
    const { svc, ddb } = make();
    const out = await svc.recordScore('x', 's', { examCourseId: 'c', enrollmentId: 'nope', rawScore: 10 }, ctx);
    spy.mockRestore();
    expect(out.studentId).toBe('unknown');
    expect(ddb.putItem).toHaveBeenCalled();
    expect(lines.some((l) => l.includes('AcadExamScoreEnrollmentMissing'))).toBe(true);
  });

  it('enforce refuses a bulk write with an unresolved enrollment before writing', async () => {
    setMode('enforce');
    const { svc, ddb } = make();
    await expect(svc.recordBulk('x', 's', {
      correlationId: 'k', scores: [{ examCourseId: 'c', enrollmentId: 'e1', rawScore: 1 }, { examCourseId: 'c', enrollmentId: 'nope', rawScore: 1 }],
    } as any, ctx)).rejects.toBeInstanceOf(NotFoundException);
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('bulk stamps every resolved student', async () => {
    setMode('off');
    const { svc, ddb } = make();
    await svc.recordBulk('x', 's', { correlationId: 'k', scores: [{ examCourseId: 'c', enrollmentId: 'e1', rawScore: 1 }] } as any, ctx);
    expect(ddb.transactWrite.mock.calls[0][1][0].Put.Item.studentId).toBe('stu-1');
  });
});

describe('marks for students outside the exam grades (#1869)', () => {
  const grade1 = { ...enrollment, gradeLevel: '1' };
  const build = (examGrades: string[]) => {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('EXAM_COURSE#') ? course : { ...exam, gradeLevels: examGrades })),
      queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => ({ items: sk === 'ENROLLMENT#ay#' ? [grade1] : sk === 'course#' ? [course] : [] })),
      putItem: jest.fn().mockResolvedValue(undefined),
      getTableName: () => 'tbl',
      transactWrite: jest.fn().mockResolvedValue(undefined),
    };
    const events = new Proxy({}, { get: () => () => Promise.resolve() }) as any;
    const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: 's' }) };
    return { svc: new ExamScoresService(ddb as any, events, dataScope as any), ddb };
  };

  it('refuses a grade 1 student on a grade 4-8 exam, single and bulk, writing nothing', async () => {
    const { svc, ddb } = build(['4', '5', '6', '7', '8']);
    await expect(svc.recordScore('x', 's', { examCourseId: 'c', enrollmentId: 'e1', rawScore: 10 }, ctx))
      .rejects.toMatchObject({ response: { errorCode: 'SCORE_STUDENT_NOT_IN_EXAM_GRADE' } });
    await expect(svc.recordBulk('x', 's', { correlationId: 'k', scores: [{ examCourseId: 'c', enrollmentId: 'e1', rawScore: 1 }] } as any, ctx))
      .rejects.toMatchObject({ response: { errorCode: 'SCORE_STUDENT_NOT_IN_EXAM_GRADE' } });
    expect(ddb.putItem).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('accepts a student whose grade the exam covers', async () => {
    const { svc } = build(['1', '2']);
    await expect(svc.recordScore('x', 's', { examCourseId: 'c', enrollmentId: 'e1', rawScore: 10 }, ctx)).resolves.toBeDefined();
  });
});
