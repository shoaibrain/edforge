/**
 * Promotion Evaluation + Commit Schemas — Sprint D.2.4 + D.2.5 + D.2.6
 *
 * Request/response shapes for the cross-year promotion workflow:
 *   1. D.2.5 batch evaluation endpoint returns suggestions (read-only).
 *   2. Operator reviews suggestions.
 *   3. D.2.6 commit endpoint atomically applies decisions chunked at 100
 *      per TransactWriteItems.
 *
 * The pure-function evaluator (D.2.4) lives in academics service code and
 * uses these schemas for its DTO boundary. Service callers (D.2.5 controller)
 * resolve PromotionRule + Attendance + ResultCard rows by DDB reads before
 * invoking the evaluator (which is pure — zero DDB inside).
 *
 * @see docs/pilot-greenlight/d2-sprint-plan.md §4 D.2.4 + D.2.5 + D.2.6
 */

import { z } from 'zod';
import { promotionDecisionSchema } from './promotion-rule.schema';

// ============================================
// Retention reason (evaluator output)
// ============================================

/**
 * Why the evaluator suggested 'retained' instead of 'promoted'. Multiple
 * reasons can stack on one enrollment (e.g., both subject_failure AND
 * attendance_failure). `no_terminal_card` fires when the enrollment has
 * no terminal-exam ResultCard yet — operator's decision is then explicitly
 * "needs review." `attendance_unavailable` is the same "needs review" when the
 * attendance read failed: `details.attendancePct` is then null, not 0, and no
 * attendance failure is asserted.
 */
export const retentionReasonSchema = z.enum([
  'subject_failure',
  'attendance_failure',
  'subjects_required_missing',
  'no_terminal_card',
  'attendance_unavailable',
]);
export type RetentionReason = z.infer<typeof retentionReasonSchema>;

// ============================================
// Per-enrollment evaluation result (D.2.4 output row)
// ============================================

/**
 * The pure-function evaluator's output for ONE enrollment. The D.2.5
 * endpoint returns an array of these, one per enrolment in the (fromAyId,
 * gradeLevel) scope.
 */
export const promotionEvaluationResultSchema = z.object({
  enrollmentId: z.string().uuid(),
  studentId: z.string().uuid(),
  studentName: z.string().optional(),
  eligible: z.boolean(),
  suggestedDecision: promotionDecisionSchema,
  retainedReasons: z.array(retentionReasonSchema),
  details: z.object({
    overallPassedSubjects: z.number().int().min(0),
    overallFailedSubjects: z.number().int().min(0),
    failedSubjectIds: z.array(z.string()),
    attendancePct: z.number().min(0).max(100).nullable(),
    passingThresholdPct: z.number().min(0).max(100),
    minAttendancePct: z.number().min(0).max(100),
  }),
  /** A confirmed promotion waiting for a new decision: the final result published after it was failed. */
  held: z.object({
    reason: z.literal('final_result_failed'),
    cardId: z.string(),
    heldAt: z.string(),
  }).optional(),
});
export type PromotionEvaluationResult = z.infer<typeof promotionEvaluationResultSchema>;

// ============================================
// D.2.5 batch evaluation request (query params + optional body)
// ============================================

/**
 * Optional restriction to a subset of enrolments. Empty/absent = evaluate
 * every enrollment in (fromAyId, gradeLevel) on the school.
 */
export const promotionEvaluationRequestSchema = z.object({
  enrollmentIds: z.array(z.string().uuid()).max(500).optional(),
});
export type PromotionEvaluationRequestDto = z.infer<typeof promotionEvaluationRequestSchema>;

// ============================================
// D.2.5 batch evaluation response
// ============================================

export const promotionEvaluationResponseSchema = z.object({
  fromAyId: z.string().uuid(),
  targetAyId: z.string().uuid(),
  gradeLevel: z.string(),
  schoolId: z.string().uuid(),
  evaluatedCount: z.number().int().min(0),
  results: z.array(promotionEvaluationResultSchema),
  /**
   * W1C-2.5 (#1554) — the grade is the school's top grade (the highest of its
   * enabled grades), so an eligible student is suggested `graduated`.
   */
  isFinalGrade: z.boolean().optional(),
  /** Requested `enrollmentIds` that are not in the (fromAyId, gradeLevel) cohort. */
  missingEnrollmentIds: z.array(z.string()).optional(),
  /**
   * Cohort associations that have already ended (exited, or graduated by the
   * year-end close). The commit refuses every decision on them, so they are
   * not evaluated and not counted in `evaluatedCount`; `reason` names the cause.
   */
  endedEnrollments: z.array(z.object({
    enrollmentId: z.string(),
    studentId: z.string(),
    studentName: z.string().optional(),
    status: z.string(),
    reason: z.string(),
  })).optional(),
  /**
   * Cursor for fetching the next page when cohort exceeds the defensive
   * 500-row cap. V1 PABSON sections rarely exceed ~40; cursor is for
   * future-proofing.
   */
  nextCursor: z.string().optional(),
});
export type PromotionEvaluationResponseDto = z.infer<typeof promotionEvaluationResponseSchema>;

// ============================================
// D.2.6 commit request (one decision per enrollment)
// ============================================

/**
 * One row in the commit body. `targetGradeLevel` is required for `promoted`
 * + `conditional` decisions (the target-AY enrollment row needs a gradeLevel);
 * absent for `retained` (no new row created), `graduated`, `withdrawn`,
 * `transferred_out` (those terminate the prior-AY enrolment without creating
 * a new one).
 *
 * `correlationId` is an operator-supplied idempotency key. If supplied,
 * a second commit with the SAME (enrollmentId, correlationId) tuple is a
 * no-op (rather than 409). If absent, retry on already-decided rows returns
 * 409 `PROMOTION_DECISION_LOCKED`.
 */
export const promotionCommitDecisionSchema = z.object({
  enrollmentId: z.string().uuid(),
  decision: promotionDecisionSchema,
  targetGradeLevel: z.string().min(1).max(10).optional(),
  correlationId: z.string().min(1).max(100).optional(),
}).refine(
  (d) => {
    // promoted/conditional REQUIRE targetGradeLevel
    if (d.decision === 'promoted' || d.decision === 'conditional') {
      return d.targetGradeLevel !== undefined;
    }
    return true;
  },
  { message: 'targetGradeLevel is required for promoted/conditional decisions' },
);
export type PromotionCommitDecisionDto = z.infer<typeof promotionCommitDecisionSchema>;

/**
 * Reject duplicate `enrollmentId` within a single commit request. The
 * service layer's idempotency-by-correlationId dedupe (D.2.6 flow step 2)
 * handles cross-request retries, but WITHIN one request the operator can
 * only have ONE decision per enrollment. Catching at the DTO boundary is
 * cheaper than the TransactWriteItems-level ConditionalCheckFailed surface
 * and consistent with the per-row .refine() above.
 */
export const promotionCommitRequestSchema = z.object({
  decisions: z.array(promotionCommitDecisionSchema).min(1).max(500),
  /** W1C-2.5 (#1554) — check and plan every decision, write nothing, and list the outcomes. */
  dryRun: z.boolean().optional(),
}).superRefine((value, ctx) => {
  const seen = new Map<string, number>();
  for (let i = 0; i < value.decisions.length; i++) {
    const id = value.decisions[i].enrollmentId;
    const firstIdx = seen.get(id);
    if (firstIdx !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `duplicate enrollmentId in decisions (also at index ${firstIdx})`,
        path: ['decisions', i, 'enrollmentId'],
      });
    } else {
      seen.set(id, i);
    }
  }
});
export type PromotionCommitRequestDto = z.infer<typeof promotionCommitRequestSchema>;

// ============================================
// D.2.6 commit response (chunked write result)
// ============================================

export const promotionCommitFailureSchema = z.object({
  enrollmentId: z.string().uuid(),
  reason: z.string().min(1),
});

/** W1C-2.5 (#1554) — what a dry-run commit would do to one association. */
export const promotionCommitOutcomeSchema = z.object({
  enrollmentId: z.string().uuid(),
  studentId: z.string(),
  studentName: z.string().optional(),
  gradeLevel: z.string().optional(),
  decision: promotionDecisionSchema,
  /** The association's status after the commit (an exit ends it; the other decisions leave it as it is). */
  status: z.string(),
  /** The grade of the next year's provisional association, for promoted and conditional. */
  nextYearGradeLevel: z.string().optional(),
});
export type PromotionCommitOutcomeDto = z.infer<typeof promotionCommitOutcomeSchema>;

export const promotionCommitResponseSchema = z.object({
  fromAyId: z.string().uuid(),
  targetAyId: z.string().uuid(),
  schoolId: z.string().uuid(),
  committedCount: z.number().int().min(0),
  chunksTotal: z.number().int().min(0),
  /** Chunks whose every decision committed; a chunk with any refused decision is not counted (its committed rows are in `committedCount`). */
  chunksSucceeded: z.number().int().min(0),
  failures: z.array(promotionCommitFailureSchema).optional(),
  /** Set on a dry run: nothing was written, `committedCount` is 0 and `outcomes` lists what would commit. */
  dryRun: z.literal(true).optional(),
  outcomes: z.array(promotionCommitOutcomeSchema).optional(),
});
export type PromotionCommitResponseDto = z.infer<typeof promotionCommitResponseSchema>;
