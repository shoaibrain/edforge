/**
 * ExamScore Schemas — Sprint A.3.4 + A.3.7 + A.3.9 + A.3.10
 *
 * Zod schemas for individual exam-score entries (per student per
 * ExamCourse) and bulk-write payload.
 *
 * **Query contract (`?schoolId=`):**
 *   - Every `/academics/exams/:examId/scores*` route (`GET`, `POST`,
 *     `POST /bulk`, `PATCH /:scoreId`, `DELETE /:scoreId`) requires the
 *     `?schoolId=<uuid>` query parameter.
 *   - `schoolId` is intentionally NOT part of the request body schemas below;
 *     `PermissionGuard` checks school-scoped `exam-scores:enter` / `exams:view`
 *     permissions against `?schoolId=` and rejects missing `?schoolId=` with 400.
 *
 * **Architecture: Core Ed-Fi V6 (per `a3-sprint-plan.md` §1.5).**
 *   - `ExamScore` is the Ed-Fi `StudentAssessmentScoreResult` analogue.
 *   - **Keyed by `enrollmentId`, NOT `(studentId, examId)`** per invariant 3.
 *     Preserves cross-year integrity: when grade-promotion (D.2.10) rewrites
 *     enrollment, ExamScore stays bound to the prior-AY enrollment.
 *   - `0 ≤ rawScore ≤ ExamCourse.maxMarks` invariant enforced server-side
 *     at write time (this schema only enforces `rawScore ≥ 0`; max is dynamic).
 *
 * **Bulk write (A.3.9):** chunked at 100 per DDB TransactWriteItems limit.
 * Operator supplies `correlationId` for idempotent retries. Same correlationId
 * + same set of (examCourseId, enrollmentId) tuples → safe re-POST.
 *
 * @see docs/pilot-greenlight/a3-sprint-plan.md §4 A.3.4 + A.3.7 + A.3.9 + A.3.10
 */

import { z } from 'zod';
import { isoDateSchema, createPaginatedResponseSchema } from '../common';

// ============================================
// Query contract (`?schoolId=`)
// ============================================

/**
 * Required query parameters for all `/academics/exams/:examId/scores*` routes.
 * Enforced by `PermissionGuard` (school-scoped ABAC) and controller validation.
 */
export const examScoreQuerySchema = z.object({
  schoolId: z.string().uuid(),
});
export type ExamScoreQueryDto = z.infer<typeof examScoreQuerySchema>;

// ============================================
// Constants — chunking + bulk limits
// ============================================

/**
 * DDB TransactWriteItems hard limit. Each bulk-score chunk = 1 transaction.
 */
export const EXAM_SCORE_BULK_CHUNK_SIZE = 100;

/**
 * Maximum total scores per bulk request (2.5 chunks). Larger payloads are
 * rejected at the schema layer with `BULK_PAYLOAD_TOO_LARGE` — operator
 * splits and retries with distinct correlationIds.
 */
export const EXAM_SCORE_BULK_MAX_TOTAL = 250;

// ============================================
// ExamScore status (per-row lifecycle)
// ============================================

/**
 * Per-row status. `entered` allows operator updates; `locked` rejects
 * further PATCH (set by Exam state machine when parent Exam closes).
 */
export const examScoreStatusSchema = z.enum(['entered', 'locked']);
export type ExamScoreStatus = z.infer<typeof examScoreStatusSchema>;

// ============================================
// Per-component marks (P1.5b)
// ============================================

/**
 * Per-component marks keyed by the `ExamCourse.components[].code` (e.g.
 * `{ theory: 78, practical: 41 }`). Optional — single-component subjects
 * carry only the flat `rawScore`. When present, `rawScore` is the rolled-up
 * subject total (`Σ componentScores`), so the back-compat single-value path
 * is untouched. → Ed-Fi: each entry projects to a `StudentGradebookEntry`.
 */
export const componentScoresSchema = z.record(
  z.string().min(1).max(20),
  z.number().min(0).max(1000),
);
export type ComponentScoresDto = z.infer<typeof componentScoresSchema>;

// ============================================
// Score sheets (#2380, behind acadScoreSheets)
// ============================================

/** #2380 — where a mark came from: typed in, brought in from a file, or an approved change request. */
export const examScoreSourceSchema = z.enum(['typed', 'imported', 'change_request']);
export type ExamScoreSource = z.infer<typeof examScoreSourceSchema>;

/**
 * #2380 — with `acadScoreSheets` on, a write names the score version it read
 * (absent: the writer saw no mark), so two people on one sheet get a 409
 * SCORE_VERSION_CONFLICT instead of overwriting each other. Ignored when off.
 */
const scoreSheetWriteFields = {
  expectedVersion: z.number().int().min(1).optional(),
  source: examScoreSourceSchema.exclude(['change_request']).optional(),
};

// ============================================
// Single-score create
// ============================================

/**
 * Create-exam-score DTO (`POST /academics/exams/:examId/scores?schoolId=<uuid>`).
 * Pass `schoolId` as the `?schoolId=` query parameter (not in the body).
 * Service-layer validates:
 *   - examCourseId exists + parent Exam.status ∈ {scheduled, in_progress}
 *     (rejects with EXAM_NOT_SCHEDULED for draft, EXAM_LOCKED for closed/published)
 *   - enrollmentId exists + active in the school
 *   - rawScore ≤ ExamCourse.maxMarks (dynamic; not checked at schema layer)
 */
/**
 * EXM-3 — `notTaking: true` records that the student does not sit the paper:
 * no rawScore, and the paper is left off the result card (no NG, not in the
 * denominator), like an excused gradebook mark.
 */
const notTakingRefinement = (s: { rawScore?: number; notTaking?: boolean; componentScores?: unknown }, ctx: z.RefinementCtx) => {
  if (s.notTaking && (s.rawScore !== undefined || s.componentScores !== undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rawScore'], message: 'a not-taking score carries no marks' });
  }
  if (!s.notTaking && s.rawScore === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rawScore'], message: 'rawScore is required unless notTaking is true' });
  }
};

export const createExamScoreSchema = z.object({
  examCourseId: z.string().uuid(),
  enrollmentId: z.string().uuid(),
  // Min only at schema layer; ExamCourse.maxMarks bound enforced server-side.
  rawScore: z.number().min(0).max(1000).optional(),
  notTaking: z.boolean().optional(),
  // P1.5b — optional per-component marks. When present, rawScore must equal the
  // sum (enforced server-side against the ExamCourse component definition).
  componentScores: componentScoresSchema.optional(),
  // Optional correlation marker (single writes can opt-in to track origin;
  // bulk writes always carry it).
  correlationId: z.string().uuid().optional(),
  ...scoreSheetWriteFields,
}).superRefine(notTakingRefinement);

export type CreateExamScoreDto = z.infer<typeof createExamScoreSchema>;

// ============================================
// Single-score update
// ============================================

/**
 * Update-exam-score DTO (`PATCH /academics/exams/:examId/scores/:scoreId?schoolId=<uuid>`).
 * Pass `schoolId` as the `?schoolId=` query parameter (not in the body).
 * Allowed while ExamScore.status === 'entered' (parent Exam still ∈
 * {scheduled, in_progress}). Service returns 409 SCORE_LOCKED on
 * `status === 'locked'`.
 */
export const updateExamScoreSchema = z.object({
  rawScore: z.number().min(0).max(1000).optional(),
  // B10 — applied with rawScore; Σ componentScores must equal the resulting rawScore.
  componentScores: componentScoresSchema.optional(),
  // EXM-3 — true marks the paper not taken (marks cleared); false needs rawScore.
  notTaking: z.boolean().optional(),
  // #2380 — with acadScoreSheets on, the version read is required here.
  expectedVersion: z.number().int().min(1).optional(),
}).superRefine((s, ctx) => {
  if (s.notTaking === true && (s.rawScore !== undefined || s.componentScores !== undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rawScore'], message: 'a not-taking score carries no marks' });
  }
  if (s.notTaking === false && s.rawScore === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rawScore'], message: 'rawScore is required when notTaking is false' });
  }
});

export type UpdateExamScoreDto = z.infer<typeof updateExamScoreSchema>;

// ============================================
// Bulk write (A.3.9)
// ============================================

/**
 * Bulk payload (`POST /academics/exams/:examId/scores/bulk?schoolId=<uuid>`) —
 * operator submits up to 250 scores across an Exam. Pass `schoolId` as the
 * `?schoolId=` query parameter (not in the body). Service chunks at 100 per
 * DDB transaction.
 *
 * Idempotency: re-POST with same `correlationId` + same (examCourseId,
 * enrollmentId) tuples → safe (returns `{alreadyProcessed: true, ...}`).
 * Every write is an upsert on (examCourseId, enrollmentId) (B10), so a retry
 * of a partly written request converges instead of duplicating; a pair
 * repeated inside one request is 400 EXAM_SCORE_DUPLICATE_IN_REQUEST.
 */
export const bulkExamScoreSchema = z.object({
  correlationId: z.string().uuid({
    message: 'correlationId must be a valid UUID',
  }),
  source: scoreSheetWriteFields.source,
  scores: z.array(
    z.object({
      examCourseId: z.string().uuid(),
      enrollmentId: z.string().uuid(),
      rawScore: z.number().min(0).max(1000).optional(),
      notTaking: z.boolean().optional(),
      componentScores: componentScoresSchema.optional(),
      expectedVersion: scoreSheetWriteFields.expectedVersion,
    }).superRefine(notTakingRefinement),
  )
    .min(1, { message: 'scores array must contain at least 1 entry' })
    .max(EXAM_SCORE_BULK_MAX_TOTAL, {
      message: `scores array exceeds bulk maximum (${EXAM_SCORE_BULK_MAX_TOTAL})`,
    }),
});

export type BulkExamScoreDto = z.infer<typeof bulkExamScoreSchema>;

// ============================================
// Bulk-write response
// ============================================

/**
 * Bulk-write response shape. `chunks[]` carries per-chunk results so
 * operator can identify partial failures + retry targeted chunks.
 */
export const bulkExamScoreResponseSchema = z.object({
  correlationId: z.string().uuid(),
  examId: z.string().uuid(),
  totalScores: z.number().int().min(0),
  totalCreated: z.number().int().min(0),
  // B10 — scores that replaced an existing (examCourseId, enrollmentId) row.
  totalUpdated: z.number().int().min(0).optional(),
  totalSkipped: z.number().int().min(0), // idempotent re-write
  totalFailed: z.number().int().min(0),
  chunks: z.array(z.object({
    chunkIndex: z.number().int().min(0),
    chunkSize: z.number().int().min(0),
    status: z.enum(['ok', 'idempotent_skip', 'failed']),
    failureReason: z.string().optional(),
  })),
  alreadyProcessed: z.boolean(), // true if correlationId fully matched
});

export type BulkExamScoreResponseDto = z.infer<typeof bulkExamScoreResponseSchema>;

// ============================================
// Single-score response
// ============================================

export const examScoreResponseSchema = z.object({
  examScoreId: z.string().uuid(),
  examId: z.string().uuid(),
  examCourseId: z.string().uuid(),
  enrollmentId: z.string().uuid(),

  // Denormalized for audit + downstream query convenience
  schoolId: z.string().uuid(),
  tenantId: z.string(),
  studentId: z.string().uuid(),

  rawScore: z.number(),
  componentScores: componentScoresSchema.optional(),
  // EXM-3 — true when the student does not sit the paper (rawScore is 0).
  notTaking: z.boolean().optional(),
  status: examScoreStatusSchema,
  // #2380 — written while acadScoreSheets is on.
  source: examScoreSourceSchema.optional(),

  correlationId: z.string().uuid().optional(),

  enteredBy: z.string(),
  enteredAt: isoDateSchema,

  version: z.number().int().min(1),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
});

export type ExamScoreResponseDto = z.infer<typeof examScoreResponseSchema>;

// ============================================
// List response
// ============================================

export const examScoreListResponseSchema = createPaginatedResponseSchema(
  examScoreResponseSchema,
);
export type ExamScoreListResponseDto = z.infer<typeof examScoreListResponseSchema>;

// ============================================
// Filter
// ============================================

export const examScoreFilterSchema = z.object({
  examId: z.string().uuid().optional(),
  examCourseId: z.string().uuid().optional(),
  enrollmentId: z.string().uuid().optional(),
  studentId: z.string().uuid().optional(),
  status: examScoreStatusSchema.optional(),
  correlationId: z.string().uuid().optional(),
});

export type ExamScoreFilterDto = z.infer<typeof examScoreFilterSchema>;
