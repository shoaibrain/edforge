import {
  bulkExamScoreSchema,
  createExamScoreSchema,
  createScoreChangeRequestSchema,
  decideScoreChangeRequestSchema,
  scoreSheetTransitionSchema,
  updateExamScoreSchema,
} from './index';

const id = '00000000-0000-4000-8000-000000000001';

describe('#2380 score sheet schemas', () => {
  it('a transition names the sheet and the version read', () => {
    expect(scoreSheetTransitionSchema.safeParse({ examCourseId: id, sectionId: id, part: 'whole', expectedVersion: 0 }).success).toBe(true);
    expect(scoreSheetTransitionSchema.safeParse({ examCourseId: id, sectionId: 'unassigned', part: 'theory', expectedVersion: 2, note: 'ok' }).success).toBe(true);
    expect(scoreSheetTransitionSchema.safeParse({ examCourseId: id, sectionId: id, part: 'whole' }).success).toBe(false);
    expect(scoreSheetTransitionSchema.safeParse({ examCourseId: id, sectionId: 'room-1', part: 'whole', expectedVersion: 0 }).success).toBe(false);
    expect(scoreSheetTransitionSchema.safeParse({ examCourseId: id, sectionId: id, part: 'whole', expectedVersion: -1 }).success).toBe(false);
  });

  it('a change request carries a mark (or not taking) and a reason', () => {
    expect(createScoreChangeRequestSchema.safeParse({ examCourseId: id, enrollmentId: id, rawScore: 40, reason: 'r' }).success).toBe(true);
    expect(createScoreChangeRequestSchema.safeParse({ examCourseId: id, enrollmentId: id, notTaking: true, reason: 'r', expectedVersion: 1 }).success).toBe(true);
    expect(createScoreChangeRequestSchema.safeParse({ examCourseId: id, enrollmentId: id, rawScore: 40 }).success).toBe(false);
    expect(createScoreChangeRequestSchema.safeParse({ examCourseId: id, enrollmentId: id, reason: 'r' }).success).toBe(false);
    expect(createScoreChangeRequestSchema.safeParse({ examCourseId: id, enrollmentId: id, notTaking: true, rawScore: 1, reason: 'r' }).success).toBe(false);
    expect(decideScoreChangeRequestSchema.safeParse({ expectedVersion: 1 }).success).toBe(true);
    expect(decideScoreChangeRequestSchema.safeParse({}).success).toBe(false);
  });

  it('score writes take an optional version read and source; a change request is not a source a writer may claim', () => {
    expect(createExamScoreSchema.safeParse({ examCourseId: id, enrollmentId: id, rawScore: 1, expectedVersion: 2, source: 'imported' }).success).toBe(true);
    expect(createExamScoreSchema.safeParse({ examCourseId: id, enrollmentId: id, rawScore: 1, source: 'change_request' }).success).toBe(false);
    expect(updateExamScoreSchema.safeParse({ rawScore: 1, expectedVersion: 3 }).success).toBe(true);
    expect(bulkExamScoreSchema.safeParse({ correlationId: id, source: 'imported', scores: [{ examCourseId: id, enrollmentId: id, rawScore: 1, expectedVersion: 1 }] }).success).toBe(true);
    expect(createExamScoreSchema.safeParse({ examCourseId: id, enrollmentId: id, rawScore: 1 }).success).toBe(true);
  });
});
