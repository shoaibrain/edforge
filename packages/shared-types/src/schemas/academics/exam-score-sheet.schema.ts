/**
 * #2380 — score sheets: each paper's marks, per classroom and part, move
 * entering → submitted (sent for checking) → checked → locked, with who and
 * when for every step. After a sheet is checked a mark changes only through a
 * change request that a checker approves. Behind `acadScoreSheets`.
 *
 * A sheet is one (paper, classroom, part). The part is `whole` for a paper
 * without components and each component code (theory, practical, ...) for a
 * paper split into components. Students of the paper's course who are in no
 * classroom of that course sit on the `unassigned` sheet.
 *
 * Every route takes `?schoolId=`.
 */
import { z } from 'zod';
import { componentScoresSchema, examScoreSourceSchema } from './exam-score.schema';

/** The part of a paper without components. */
export const SCORE_SHEET_WHOLE_PART = 'whole';
/** The classroom of students of the paper's course who are in none of its classrooms. */
export const SCORE_SHEET_UNASSIGNED_SECTION = 'unassigned';
export const SCORE_SHEET_NOTE_MAX = 500;
/** Transitions kept on a sheet row; the audit log keeps every one. */
export const SCORE_SHEET_HISTORY_MAX = 50;

export const scoreSheetStateSchema = z.enum(['entering', 'submitted', 'checked', 'locked']);
export type ScoreSheetState = z.infer<typeof scoreSheetStateSchema>;

export const scoreSheetActionSchema = z.enum(['submit', 'return', 'check', 'lock']);
export type ScoreSheetAction = z.infer<typeof scoreSheetActionSchema>;

export const scoreSheetQuerySchema = z.object({
  schoolId: z.string().uuid(),
  examCourseId: z.string().uuid().optional(),
});
export type ScoreSheetQueryDto = z.infer<typeof scoreSheetQuerySchema>;

const sheetRef = {
  examCourseId: z.string().uuid(),
  /** A classroom id, or `unassigned`. */
  sectionId: z.union([z.string().uuid(), z.literal(SCORE_SHEET_UNASSIGNED_SECTION)]),
  /** `whole`, or one of the paper's component codes. */
  part: z.string().min(1).max(20),
};

/**
 * `POST /academics/exams/:examId/score-sheets/{submit|return|check|lock}?schoolId=`.
 * `expectedVersion` is the sheet version read (0 for a sheet never moved); a
 * different current version is 409 SCORE_SHEET_VERSION_CONFLICT. A return
 * needs a note. Submitting with marks missing needs `acknowledgeMissing`.
 */
export const scoreSheetTransitionSchema = z.object({
  ...sheetRef,
  expectedVersion: z.number().int().min(0),
  note: z.string().trim().min(1).max(SCORE_SHEET_NOTE_MAX).optional(),
  acknowledgeMissing: z.boolean().optional(),
});
export type ScoreSheetTransitionDto = z.infer<typeof scoreSheetTransitionSchema>;

export const scoreSheetHistoryEntrySchema = z.object({
  action: scoreSheetActionSchema,
  from: scoreSheetStateSchema,
  to: scoreSheetStateSchema,
  by: z.string(),
  at: z.string(),
  note: z.string().optional(),
  /** Marks missing when the sheet was submitted with them acknowledged. */
  missing: z.number().int().min(0).optional(),
});
export type ScoreSheetHistoryEntryDto = z.infer<typeof scoreSheetHistoryEntrySchema>;

export const scoreSheetResponseSchema = z.object({
  examId: z.string(),
  examCourseId: z.string(),
  courseId: z.string(),
  courseName: z.string().optional(),
  sectionId: z.string(),
  sectionName: z.string().optional(),
  part: z.string(),
  partLabel: z.string().optional(),
  state: scoreSheetStateSchema,
  /** 0 until the sheet first moves. */
  version: z.number().int().min(0),
  /** The classroom's teachers today; on the list read only, and only those with a readable name. */
  teachers: z.array(z.object({ staffId: z.string(), name: z.string() })).optional(),
  submittedBy: z.string().optional(),
  submittedByName: z.string().optional(),
  submittedAt: z.string().optional(),
  checkedBy: z.string().optional(),
  checkedByName: z.string().optional(),
  checkedAt: z.string().optional(),
  lockedBy: z.string().optional(),
  lockedAt: z.string().optional(),
  returnedBy: z.string().optional(),
  returnedAt: z.string().optional(),
  returnNote: z.string().optional(),
  updatedBy: z.string().optional(),
  updatedAt: z.string().optional(),
  /**
   * The sheet's students. `missing` have no mark for this part: they read as
   * absent (not graded), never as zero. `notTaking` do not sit the paper.
   */
  progress: z.object({
    students: z.number().int().min(0),
    entered: z.number().int().min(0),
    notTaking: z.number().int().min(0),
    missing: z.number().int().min(0),
  }),
  pendingChangeRequests: z.number().int().min(0),
  /** What the caller may do to the sheet now. */
  allowed: z.array(z.union([scoreSheetActionSchema, z.literal('edit'), z.literal('request_change')])),
  history: z.array(scoreSheetHistoryEntrySchema),
});
export type ScoreSheetResponseDto = z.infer<typeof scoreSheetResponseSchema>;

export const scoreSheetListResponseSchema = z.object({
  examId: z.string(),
  examStatus: z.string(),
  items: z.array(scoreSheetResponseSchema),
});
export type ScoreSheetListResponseDto = z.infer<typeof scoreSheetListResponseSchema>;

// ============================================
// Change requests
// ============================================

export const scoreChangeRequestStatusSchema = z.enum(['pending', 'approved', 'rejected']);
export type ScoreChangeRequestStatus = z.infer<typeof scoreChangeRequestStatusSchema>;

/**
 * `POST /academics/exams/:examId/score-change-requests?schoolId=` — a new mark
 * for a student on a checked sheet. `expectedVersion` is the score version
 * read (absent when the student has no mark yet).
 */
export const createScoreChangeRequestSchema = z.object({
  examCourseId: z.string().uuid(),
  enrollmentId: z.string().uuid(),
  rawScore: z.number().min(0).max(1000).optional(),
  componentScores: componentScoresSchema.optional(),
  notTaking: z.boolean().optional(),
  expectedVersion: z.number().int().min(1).optional(),
  reason: z.string().trim().min(1).max(SCORE_SHEET_NOTE_MAX),
}).superRefine((s, ctx) => {
  if (s.notTaking && (s.rawScore !== undefined || s.componentScores !== undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rawScore'], message: 'a not-taking score carries no marks' });
  }
  if (!s.notTaking && s.rawScore === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rawScore'], message: 'rawScore is required unless notTaking is true' });
  }
});
export type CreateScoreChangeRequestDto = z.infer<typeof createScoreChangeRequestSchema>;

/** `POST .../score-change-requests/:requestId/{approve|reject}?schoolId=`; a reject needs a note. */
export const decideScoreChangeRequestSchema = z.object({
  expectedVersion: z.number().int().min(1),
  note: z.string().trim().min(1).max(SCORE_SHEET_NOTE_MAX).optional(),
});
export type DecideScoreChangeRequestDto = z.infer<typeof decideScoreChangeRequestSchema>;

export const scoreChangeRequestQuerySchema = z.object({
  schoolId: z.string().uuid(),
  status: scoreChangeRequestStatusSchema.optional(),
  examCourseId: z.string().uuid().optional(),
});
export type ScoreChangeRequestQueryDto = z.infer<typeof scoreChangeRequestQuerySchema>;

const markSchema = z.object({
  rawScore: z.number().optional(),
  componentScores: componentScoresSchema.optional(),
  notTaking: z.boolean().optional(),
});

export const scoreChangeRequestResponseSchema = z.object({
  requestId: z.string(),
  examId: z.string(),
  examCourseId: z.string(),
  enrollmentId: z.string(),
  studentId: z.string(),
  sectionIds: z.array(z.string()),
  parts: z.array(z.string()),
  examScoreId: z.string().optional(),
  /** The mark when asked; absent when the student had none. */
  current: markSchema.extend({ version: z.number().int().min(1) }).optional(),
  proposed: markSchema,
  reason: z.string(),
  status: scoreChangeRequestStatusSchema,
  requestedBy: z.string(),
  /** On the list read only. */
  requestedByName: z.string().optional(),
  requestedAt: z.string(),
  decidedBy: z.string().optional(),
  decidedAt: z.string().optional(),
  decisionNote: z.string().optional(),
  version: z.number().int().min(1),
});
export type ScoreChangeRequestResponseDto = z.infer<typeof scoreChangeRequestResponseSchema>;

export const scoreChangeRequestListResponseSchema = z.object({
  items: z.array(scoreChangeRequestResponseSchema),
});
export type ScoreChangeRequestListResponseDto = z.infer<typeof scoreChangeRequestListResponseSchema>;

// ============================================
// Score history
// ============================================

export const examScoreHistoryEntrySchema = markSchema.extend({
  version: z.number().int().min(1),
  action: z.enum(['recorded', 'updated', 'deleted', 'restored', 'change_approved', 'before_history']),
  isActive: z.boolean(),
  source: examScoreSourceSchema.optional(),
  changedBy: z.string(),
  changedAt: z.string(),
  changeRequestId: z.string().optional(),
});
export type ExamScoreHistoryEntryDto = z.infer<typeof examScoreHistoryEntrySchema>;

/** `GET /academics/exams/:examId/scores/:scoreId/history?schoolId=`, oldest first. */
export const examScoreHistoryResponseSchema = z.object({
  examScoreId: z.string(),
  items: z.array(examScoreHistoryEntrySchema),
});
export type ExamScoreHistoryResponseDto = z.infer<typeof examScoreHistoryResponseSchema>;
