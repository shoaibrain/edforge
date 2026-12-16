/**
 * Exam Schemas — Sprint A.3.2 + A.3.10
 *
 * Zod schemas for the term-end Exam entity (academics).
 *
 * **Architecture: Core Ed-Fi V6 (per `a3-sprint-plan.md` §1.5).**
 *   - `Exam` is the canonical Ed-Fi `Assessment` analogue. Archetype-blind
 *     at this layer; the `examType` enum value's membership for a given
 *     school is constrained by `archetypeDefaults[archetype].examPattern`
 *     read at validation time (NOT at schema-definition time).
 *   - `examPatternKeySchema` is reused from `archetype-defaults.schema.ts`
 *     (Sprint 0.4) — no duplicate enum.
 *
 * **Distinct from existing `Grade` entity:** Grade represents per-student
 * per-course per-term marks for classwork / daily-grading flow. Exam (this
 * entity) represents the structured term-end exam with its own state
 * machine (draft → scheduled → in_progress → closed → published). They
 * coexist; Grade stays for non-exam grading.
 *
 * @see docs/pilot-greenlight/a3-sprint-plan.md §4 A.3.2 + A.3.5 + A.3.8
 */

import { z } from 'zod';
import { isoDateSchema, dateSchema, createPaginatedResponseSchema } from '../common';
import { examPatternKeySchema } from '../archetype-defaults.schema';

// ============================================
// Exam status (state machine — Sprint A.3.8)
// ============================================

/**
 * Exam lifecycle state.
 *
 * Transitions (A.3.8 state machine):
 *   draft ⇄ scheduled → in_progress → closed → published (terminal in V1)
 *
 * Back-edges allowed: scheduled→draft (un-schedule), in_progress→scheduled (postpone).
 * All other transitions return 409 EXAM_STATE_INVALID_TRANSITION.
 *
 * **`published` is terminal in V1.** Un-publish requires operator-led
 * inline-policy DDB ops (pattern (b) per memory `feedback_just_ask_for_a_prod_token`).
 */
export const examStatusSchema = z.enum([
  'draft',
  'scheduled',
  'in_progress',
  'closed',
  'published',
]);
export type ExamStatus = z.infer<typeof examStatusSchema>;

/**
 * Tuple of all status values. Useful for state-machine spec coverage.
 */
export const EXAM_STATUSES = examStatusSchema.options;

// ============================================
// Create Exam
// ============================================

/**
 * Create-exam DTO. Service-layer validates:
 *   - schoolId exists (Identity service call)
 *   - termId references a real Term for the school + academicYearId
 *   - examType ∈ archetypeDefaults[tenant.archetype].examPattern (read at runtime)
 *   - startDate ≤ endDate
 */
export const createExamSchema = z.object({
  examName: z.string().min(2).max(200),
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  termId: z.string().uuid(),

  // Term-level exam cadence — enum constrained at the global level here;
  // per-archetype subset enforced server-side from archetypeDefaults.examPattern.
  examType: examPatternKeySchema,

  // ELS.1 — grade-level scoping. Each entry is a short grade code (e.g. "1",
  // "ECD", "PPC"). Service-layer enforces each entry ∈ school.enabledGradeLevels.
  // Drives the Subjects-picker / score-roster / result-batch-Lambda filters
  // downstream; without it, exams default to "applies to every active
  // enrollment in the AY" — the legacy behavior that produced off-scope cards.
  gradeLevels: z.array(z.string().min(1).max(8)).min(1, {
    message: 'gradeLevels must contain at least one grade code',
  }),

  // YYYY-MM-DD; exam-day granularity is sufficient (no time-of-day).
  startDate: dateSchema,
  endDate: dateSchema,

  description: z.string().max(2000).optional(),

  // #1928 — optional per-exam grading policy (an active policy of the school).
  // Absent = the school's default policy at result generation.
  gradingPolicyId: z.string().uuid().optional(),
}).refine(
  (e) => new Date(e.startDate).getTime() <= new Date(e.endDate).getTime(),
  { message: 'startDate must be on or before endDate', path: ['endDate'] },
);

export type CreateExamDto = z.infer<typeof createExamSchema>;

// ============================================
// Update Exam (partial; immutable fields omitted)
// ============================================

/**
 * Update-exam DTO. Immutable after creation: `schoolId`, `academicYearId`,
 * `termId` (operator must DELETE + recreate to change context). `examType`
 * is mutable while `status === 'draft'`; service guards otherwise.
 *
 * Status transitions go through the dedicated `PATCH /exams/:examId/status`
 * endpoint (A.3.8), NOT this generic PATCH.
 */
export const updateExamSchema = z.object({
  examName: z.string().min(2).max(200).optional(),
  examType: examPatternKeySchema.optional(),
  // ELS.1 — mutable only while exam.status === 'draft' (server-guarded,
  // mirrors examType). Each entry validated against school.enabledGradeLevels.
  gradeLevels: z.array(z.string().min(1).max(8)).min(1).optional(),
  startDate: dateSchema.optional(),
  endDate: dateSchema.optional(),
  description: z.string().max(2000).optional(),
  // #1928 — editable only while draft or scheduled (server-guarded); null goes back to the school default.
  gradingPolicyId: z.string().uuid().nullable().optional(),
});

export type UpdateExamDto = z.infer<typeof updateExamSchema>;

// ============================================
// Status transition (A.3.8 dedicated endpoint)
// ============================================

/**
 * Payload for `PATCH /exams/:examId/status`. Operator targets a status;
 * service validates the transition against the state-machine util.
 */
export const examStatusTransitionSchema = z.object({
  targetStatus: examStatusSchema,
  // Audit-log enrichment; operator can record why they transitioned (e.g.
  // "exam postponed due to weather").
  notes: z.string().max(500).optional(),
  // Closing before the exam's endDate needs a reason; it is audited.
  overrideReason: z.string().trim().min(10).max(500).optional(),
  // Publishing while result cards lack a remark or conduct needs this.
  acknowledgeIncompleteRemarks: z.boolean().optional(),
  // Closing or publishing while marks are still not entered needs this.
  acknowledgeMissingMarks: z.boolean().optional(),
});

export type ExamStatusTransitionDto = z.infer<typeof examStatusTransitionSchema>;

// ============================================
// Result-generation status (P1c — event-driven backbone, no new infra)
// ============================================

/**
 * Lifecycle of the result-batch generation for a closed exam. The close
 * transition sets `pending`; the result-batch Lambda writes `generated` or
 * `failed` at the end. The FE renders this so a closed exam whose cards are
 * still being generated (or failed) shows an honest state, not an empty card.
 */
export const resultGenerationStatusSchema = z.enum(['pending', 'generated', 'failed']);
export type ResultGenerationStatus = z.infer<typeof resultGenerationStatusSchema>;

// ============================================
// Exam response
// ============================================

export const examResponseSchema = z.object({
  examId: z.string().uuid(),
  schoolId: z.string().uuid(),
  tenantId: z.string(),

  examName: z.string(),
  academicYearId: z.string().uuid(),
  termId: z.string().uuid(),

  examType: examPatternKeySchema,
  startDate: dateSchema,
  endDate: dateSchema,
  status: examStatusSchema,

  // ELS.1 — optional in the response shape for back-compat with pre-ELS.1 rows.
  // ELS.4 backfill populates legacy rows (`school.enabledGradeLevels`) so the
  // FE can safely treat `undefined` as "all grade levels" for legacy data.
  gradeLevels: z.array(z.string().min(1).max(8)).min(1).optional(),

  // #1928 — set only when the exam uses a policy other than the school default.
  gradingPolicyId: z.string().uuid().optional(),

  description: z.string().optional(),
  // Denormalized read-side convenience: sum of ExamCourse.maxMarks at the
  // most recent write. NOT auto-recomputed; operator can refresh via PATCH.
  totalMaxMarks: z.number().min(0).max(10_000).optional(),

  // P1c — result-generation backbone. Absent until the exam closes (then
  // `pending` → `generated`/`failed`). FE shows pending/failed states.
  resultGenerationStatus: resultGenerationStatusSchema.optional(),
  resultsGeneratedAt: isoDateSchema.optional(),
  lastGenerationError: z.string().max(2000).optional(),

  // #1612 — when the exam was published (set on the transition to
  // `published`; absent for exams published before it was recorded).
  publishedAt: isoDateSchema.optional(),
  // #1612 — the exam's papers (exam subjects). List items only.
  papersTotal: z.number().int().min(0).optional(),
  // Marks progress (`GET /academics/exams?progress=true`, and the summary view).
  // A paper is marked once every expected student has a mark or a not-taking flag.
  papersMarked: z.number().int().min(0).optional(),
  // Marks still to enter across the exam; for a teacher, only for their own sections.
  marksLeft: z.number().int().min(0).optional(),
  // The exam's live result cards by status. List items of exams whose
  // results are generated only; absent when the count could not be read.
  resultCardsDraftCount: z.number().int().min(0).optional(),
  resultCardsPublishedCount: z.number().int().min(0).optional(),

  // P1d — `isActive` (soft-delete flag) is intentionally NOT in the response
  // DTO. It is an internal existence axis (orthogonal to `status`); reads filter
  // it server-side. Ed-Fi expresses "ended" via association end-dates, not a
  // boolean. See CLAUDE.md "Two orthogonal axes: status vs isActive".
  version: z.number().int().min(1),

  // Metadata
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  createdBy: z.string().optional(),
  updatedBy: z.string().optional(),

  // #1869 — advice on setup, never a block: EXAM_NAME_DUPLICATE, EXAM_DATES_OVERLAP, EXAM_FINAL_NOT_LAST_TERM.
  // Present only on the response of a create or update that set the name, type, grades or dates.
  warnings: z
    .array(z.object({ code: z.enum(['EXAM_NAME_DUPLICATE', 'EXAM_DATES_OVERLAP', 'EXAM_FINAL_NOT_LAST_TERM']), message: z.string() }))
    .optional(),
});

export type ExamResponseDto = z.infer<typeof examResponseSchema>;

// ============================================
// List response
// ============================================

export const examListResponseSchema = createPaginatedResponseSchema(examResponseSchema);
export type ExamListResponseDto = z.infer<typeof examListResponseSchema>;

// ============================================
// Filter
// ============================================

export const examFilterSchema = z.object({
  schoolId: z.string().uuid().optional(),
  academicYearId: z.string().uuid().optional(),
  termId: z.string().uuid().optional(),
  examType: examPatternKeySchema.optional(),
  status: examStatusSchema.optional(),
  startDateFrom: dateSchema.optional(),
  startDateTo: dateSchema.optional(),
  isActive: z.boolean().optional(),
  searchTerm: z.string().max(100).optional(),
});

export type ExamFilterDto = z.infer<typeof examFilterSchema>;

/** One paper's marks progress inside `GET /academics/exams/:examId?view=summary`. */
export const examPaperProgressSchema = z.object({
  examCourseId: z.string().uuid(),
  courseId: z.string().uuid(),
  courseName: z.string().optional(),
  expected: z.number().int().min(0),
  entered: z.number().int().min(0),
  marksLeft: z.number().int().min(0),
  marked: z.boolean(),
});
export type ExamPaperProgressDto = z.infer<typeof examPaperProgressSchema>;

export const examSummaryResponseSchema = z.object({
  examId: z.string().uuid(),
  schoolId: z.string().uuid(),
  status: z.string(),
  papersTotal: z.number().int().min(0),
  papersMarked: z.number().int().min(0),
  marksExpected: z.number().int().min(0),
  marksEntered: z.number().int().min(0),
  marksLeft: z.number().int().min(0),
  scope: z.enum(['school', 'mine']),
  papers: z.array(examPaperProgressSchema),
  resultCards: z.object({ draft: z.number().int().min(0), published: z.number().int().min(0) }).optional(),
});
export type ExamSummaryResponseDto = z.infer<typeof examSummaryResponseSchema>;
