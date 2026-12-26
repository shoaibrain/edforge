/**
 * ACAD-8.B05 (#1255.5) — classwork items (the gradebook entries) and exam
 * papers carry learningStandardIds, checked against the school's catalogue.
 * The DynamoDB Local round trip is in item-alignment.integration.spec.ts.
 */
import { createClassworkItemSchema, createExamCourseSchema, updateClassworkItemSchema } from '@aibrains/shared-types';
import { ClassworkService } from '../classwork/classwork.service';
import { ExamCoursesService } from '../exams/exam-courses.service';
import { StandardAlignmentService } from './standard-alignment.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const SECTION = 'aaaaaaaa-0000-4000-8000-000000000002';
const LS = 'aaaaaaaa-0000-4000-8000-000000000003';
const ctx = { tenantId: 't', userId: 'teacher-1', jwtToken: 'j', role: 'User' } as any;
const refuse = Object.assign(new Error('unknown'), { response: { code: 'LEARNING_STANDARD_UNKNOWN' } });

describe('alignment fields', () => {
  it('classwork create and update, and exam papers, take catalogue ids', () => {
    expect(createClassworkItemSchema.safeParse({ sectionId: SECTION, schoolId: SCHOOL, type: 'assignment', title: 'Plants', learningStandardIds: [LS] }).success).toBe(true);
    expect(updateClassworkItemSchema.safeParse({ learningStandardIds: null }).success).toBe(true);
    expect(createClassworkItemSchema.safeParse({ sectionId: SECTION, schoolId: SCHOOL, type: 'quiz', title: 'x', learningStandardIds: ['SCI.4.1'] }).success).toBe(false);
    expect(createExamCourseSchema.safeParse({ schoolId: SCHOOL, courseId: SECTION, maxMarks: 100, learningStandardIds: [LS] }).success).toBe(true);
  });
});

describe('StandardAlignmentService.check with acadStandards off after on (ACAD-REVIEW-92)', () => {
  const OTHER = 'aaaaaaaa-0000-4000-8000-000000000004';
  const at = { field: 'learningStandardIds', route: 'courses.update' };
  const svc = new StandardAlignmentService({} as never);
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'off' } }); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('lets the stored ids through unchanged, in any order', async () => {
    await expect(svc.check({} as never, SCHOOL, [LS], ctx, at, [LS])).resolves.toBeUndefined();
    await expect(svc.check({} as never, SCHOOL, [OTHER, LS, LS], ctx, at, [LS, OTHER])).resolves.toBeUndefined();
  });

  it('refuses a new or changed alignment, and any ids on a new item', async () => {
    for (const stored of [undefined, null, [], [LS]]) {
      await expect(svc.check({} as never, SCHOOL, [LS, OTHER], ctx, at, stored)).rejects.toMatchObject({ response: { code: 'STANDARDS_DISABLED' } });
    }
    await expect(svc.check({} as never, SCHOOL, [OTHER], ctx, at, [LS])).rejects.toMatchObject({ response: { code: 'STANDARDS_DISABLED' } });
  });

  it('clearing an alignment is allowed', async () => {
    await expect(svc.check({} as never, SCHOOL, [], ctx, at, [LS])).resolves.toBeUndefined();
    await expect(svc.check({} as never, SCHOOL, null, ctx, at, [LS])).resolves.toBeUndefined();
  });
});

describe('ClassworkService alignment', () => {
  function build(check = jest.fn().mockResolvedValue(undefined)) {
    const db: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue({ itemId: 'i1', version: 2 }),
      putItem: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      updateItem: jest.fn(async (_c: unknown, _t: string, _k: string, _e: string, values: Record<string, unknown>) => ({ itemId: 'i1', learningStandardIds: values[':learningStandardIds'] })),
    };
    const events: any = { publishClassworkItemCreated: jest.fn().mockResolvedValue(undefined), publishClassworkItemUpdated: jest.fn().mockResolvedValue(undefined) };
    const scope: any = { checkSectionWrite: jest.fn().mockResolvedValue(undefined) };
    return { svc: new ClassworkService(db, events, scope, { check } as never), db, check };
  }

  it('create checks the ids, stores them once each, and returns them', async () => {
    const { svc, db, check } = build();
    const res = await svc.createItem({ sectionId: SECTION, schoolId: SCHOOL, type: 'assignment', title: 'Plants', learningStandardIds: [LS, LS] }, ctx);
    expect(check).toHaveBeenCalledWith({}, SCHOOL, [LS, LS], ctx, { field: 'learningStandardIds', route: 'classwork.createItem' });
    expect(db.putItem.mock.calls[0][1].learningStandardIds).toEqual([LS]);
    expect(res.learningStandardIds).toEqual([LS]);
  });

  it('an item without ids stores none; a refused id writes nothing', async () => {
    const { svc, db } = build();
    await svc.createItem({ sectionId: SECTION, schoolId: SCHOOL, type: 'material', title: 'Notes' }, ctx);
    expect(db.putItem.mock.calls[0][1]).not.toHaveProperty('learningStandardIds');
    const bad = build(jest.fn().mockRejectedValue(refuse));
    await expect(bad.svc.createItem({ sectionId: SECTION, schoolId: SCHOOL, type: 'quiz', title: 'x', learningStandardIds: [LS] }, ctx)).rejects.toBe(refuse);
    expect(bad.db.putItem).not.toHaveBeenCalled();
  });

  it('update sets the ids, and null clears them', async () => {
    const { svc, db } = build();
    await svc.updateItem('i1', SCHOOL, SECTION, { learningStandardIds: [LS] }, ctx);
    expect(db.updateItem.mock.calls[0][4][':learningStandardIds']).toEqual([LS]);
    await svc.updateItem('i1', SCHOOL, SECTION, { learningStandardIds: null }, ctx);
    expect(db.updateItem.mock.calls[1][4][':learningStandardIds']).toEqual([]);
  });
});

describe('ExamCoursesService alignment', () => {
  it('update checks the paper\'s ids against its school and stores them', async () => {
    const db: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('EXAM_COURSE#')
        ? { examCourseId: 'ec', schoolId: SCHOOL, maxMarks: 100, passingMarks: 32, version: 1 }
        : { examId: 'e', status: 'draft' })),
      updateItem: jest.fn(async (_c: unknown, _t: string, _k: string, _e: string, values: Record<string, unknown>) => ({ examCourseId: 'ec', examId: 'e', schoolId: SCHOOL, maxMarks: 100, passingMarks: 32, version: 2, learningStandardIds: values[':learningStandardIds'] })),
    };
    const check = jest.fn().mockResolvedValue(undefined);
    const svc = new ExamCoursesService(db, { publishExamCourseUpdated: jest.fn().mockResolvedValue(undefined) } as never, { check } as never);
    const res = await svc.updateExamCourse('e', 'ec', { learningStandardIds: [LS] }, ctx, SCHOOL);
    expect(check).toHaveBeenCalledWith({}, SCHOOL, [LS], ctx, { field: 'learningStandardIds', route: 'exam-courses.update' }, undefined);
    expect(db.updateItem.mock.calls[0][3]).toContain('learningStandardIds = :learningStandardIds');
    expect(res.learningStandardIds).toEqual([LS]);
  });
});
