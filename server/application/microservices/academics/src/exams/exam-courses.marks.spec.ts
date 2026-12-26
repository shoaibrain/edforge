import { describe, expect, it, jest } from '@jest/globals';
import { ExamCoursesService } from './exam-courses.service';
import { RequestContext } from '../common/entities/base.entity';

const ctx: RequestContext = { userId: 'u', tenantId: 't', email: 'a@example.com', role: 'TenantAdmin', jwtToken: 'jwt' };

function setup(marks: Array<{ isActive?: boolean }> = [], paper: Record<string, unknown> = {}) {
  const row = { examCourseId: 'p1', examId: 'e1', schoolId: 's1', courseId: 'c1', maxMarks: 100, passingMarks: 37, version: 1, ...paper };
  const db = {
    getClient: jest.fn(async () => ({})),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('EXAM_COURSE#') ? row : { status: 'scheduled', schoolId: 's1' })),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => ({ items: sk.startsWith('exam-score#e1#p1#') ? marks : [] })),
    updateItem: jest.fn(async () => row),
    deleteItem: jest.fn(async () => undefined),
  };
  const events = { publishExamCourseRemoved: jest.fn(async () => undefined), publishExamCourseUpdated: jest.fn(async () => undefined) };
  const svc = new ExamCoursesService(db as never, events as never, { check: async () => undefined } as never);
  return { svc, db };
}

describe('a paper with marks', () => {
  it('is not deleted', async () => {
    const { svc, db } = setup([{}]);
    await expect(svc.removeExamCourse('e1', 'p1', ctx, 's1')).rejects.toMatchObject({ response: { errorCode: 'EXAM_COURSE_HAS_MARKS' } });
    expect(db.deleteItem).not.toHaveBeenCalled();
  });

  it('is deleted when it has no live mark', async () => {
    const { svc, db } = setup([{ isActive: false }]);
    await svc.removeExamCourse('e1', 'p1', ctx, 's1');
    expect(db.deleteItem).toHaveBeenCalled();
  });
});
