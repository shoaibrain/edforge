import { describe, expect, it, jest } from '@jest/globals';
import { updateExamCourseSchema } from '@aibrains/shared-types';
import { ExamCoursesService } from './exam-courses.service';
import { RequestContext } from '../common/entities/base.entity';

const ctx: RequestContext = { userId: 'u', tenantId: 't', email: 'a@example.com', role: 'TenantAdmin', jwtToken: 'jwt' };
const PARTS = [
  { code: 'TH', label: 'Theory', fullMarks: 75, passMarks: 27 },
  { code: 'PR', label: 'Practical', fullMarks: 25, passMarks: 10 },
];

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
  const update = (body: unknown) => svc.updateExamCourse('e1', 'p1', updateExamCourseSchema.parse(body), ctx, 's1');
  const written = () => db.updateItem.mock.calls[0] as unknown as [unknown, string, string, string, Record<string, unknown>];
  return { svc, db, update, written };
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

  it('keeps its parts', async () => {
    const { update, db } = setup([{}]);
    await expect(update({ components: PARTS })).rejects.toMatchObject({ response: { errorCode: 'EXAM_COURSE_HAS_MARKS' } });
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it('can still be saved when the parts sent are the ones it has', async () => {
    const { update, db } = setup([{}], { components: PARTS });
    await update({ components: PARTS, passingMarks: 40 });
    expect(db.updateItem).toHaveBeenCalled();
  });
});

describe('theory and practical parts on save', () => {
  it('writes them with the other fields', async () => {
    const { update, written } = setup();
    await update({ components: PARTS, maxMarks: 100 });
    expect(written()[3]).toContain('components = :components');
    expect(written()[4][':components']).toEqual(PARTS);
  });

  it('clears them', async () => {
    const { update, written } = setup([], { components: PARTS });
    await update({ components: null });
    expect(written()[3]).toContain('REMOVE components');
  });

  it('refuses parts that do not add up to the full marks', async () => {
    const { update, db } = setup([], { maxMarks: 50 });
    await expect(update({ components: PARTS })).rejects.toMatchObject({ response: { errorCode: 'COMPONENTS_SUM_MISMATCH' } });
    const kept = setup([], { components: PARTS });
    await expect(kept.update({ maxMarks: 80 })).rejects.toMatchObject({ response: { errorCode: 'COMPONENTS_SUM_MISMATCH' } });
    expect(db.updateItem).not.toHaveBeenCalled();
  });
});
