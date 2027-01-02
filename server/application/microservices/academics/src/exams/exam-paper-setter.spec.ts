import { BadRequestException, ConflictException } from '@nestjs/common';
import { ExamCoursesService } from './exam-courses.service';
import type { RequestContext } from '../common/entities';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as RequestContext;
const paper = { examCourseId: 'p', examId: 'e', schoolId: 's', courseId: 'c', maxMarks: 100, passingMarks: 35, version: 1 };

function setup() {
  const db = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c, _t, key: string) => (key.startsWith('EXAM_COURSE#') ? paper : { examId: 'e', schoolId: 's', status: 'scheduled', isActive: true })),
    updateItem: jest.fn(async () => ({ ...paper })),
  };
  const identity = {
    getSchoolStaff: jest.fn()
      .mockResolvedValueOnce({ items: [{ staffId: 'other' }], hasMore: true, lastEvaluatedKey: 'next' })
      .mockResolvedValue({ items: [{ staffId: 'st-1' }], hasMore: false }),
  };
  const service = new ExamCoursesService(
    db as never, { publishExamCourseUpdated: jest.fn().mockResolvedValue(undefined) } as never,
    { check: jest.fn() } as never, identity as never,
  );
  const set = (setterStaffId: string | null) => service.updateExamCourse('e', 'p', { setterStaffId }, ctx, 's');
  return { set, db, identity };
}

describe('who writes a paper (#2426)', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadExamPaperSetters: 'on' } }); });
  afterAll(() => { delete process.env.CORE_FLAGS_JSON; });

  it('saves a current staff member, found on any page of the staff list', async () => {
    const { set, db, identity } = setup();
    await set('st-1');
    expect(identity.getSchoolStaff).toHaveBeenLastCalledWith('s', ctx, { employmentStatus: 'active', limit: 100, cursor: 'next' });
    const [, , , expression, values] = db.updateItem.mock.calls[0] as unknown[] as [unknown, unknown, unknown, string, Record<string, unknown>];
    expect(expression).toContain('setterStaffId = :setterStaffId');
    expect(values[':setterStaffId']).toBe('st-1');
  });

  it('clears the choice without reading the staff list', async () => {
    const { set, db, identity } = setup();
    await set(null);
    expect((db.updateItem.mock.calls[0] as unknown[])[3]).toContain('REMOVE setterStaffId');
    expect(identity.getSchoolStaff).not.toHaveBeenCalled();
  });

  it("refuses someone not on the school's staff", async () => {
    const { set, db } = setup();
    await expect(set('stranger')).rejects.toBeInstanceOf(BadRequestException);
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it('is refused while the switch is off', async () => {
    delete process.env.CORE_FLAGS_JSON;
    const { set, db } = setup();
    await expect(set('st-1')).rejects.toBeInstanceOf(ConflictException);
    expect(db.updateItem).not.toHaveBeenCalled();
  });
});
