/**
 * ResultCard Schemas — Sprint A.4.2 + A.4.4 + A.4.5
 *
 * Zod schemas for the per-student per-term ResultCard entity (academics).
 *
 * **Architecture: Core Ed-Fi V6 (per `a4-sprint-plan.md` §1.5).**
 *   - `ResultCard` is the Ed-Fi `StudentAcademicRecord` analogue.
 *   - **Keyed by `enrollmentId`** per invariant 3 (carryover from A.3.4).
 *     Preserves cross-AY identity through promotion (D.2.10) rewrites.
 *   - `courseScores[]` denormalizes `academicSubject` descriptor at write
 *     time so render path (C.4.3) + downstream BLE/SEE/NEB import
 *     (D.4.6/D.5.4/D.6.x) can aggregate by subject without re-reading
 *     Course rows.
 *   - `studentId` is resolved from Enrollment AT AGGREGATION TIME (R42
 *     mitigation — A.3 bulk handler may have written `ExamScore.studentId
 *     = 'unknown'`; ResultCard always carries the correct value).
 *
 * **Lifecycle (A.4.5 state machine):**
 *   draft ─→ published (single irreversible transition; terminal in V1).
 *   Re-publish attempt → 409 `RESULT_ALREADY_PUBLISHED` (NOT 200 no-op;
 *   publish is operationally significant per `a4-sprint-plan.md` §8 #5).
 *
 * **Conduct + remarks (A.4.4):**
 *   - PATCH /academics/result-cards/{cardId}/conduct  → body: { conduct }
 *   - PATCH /academics/result-cards/{cardId}/remark   → body: { classTeacherRemark }
 *   Both 409 `RESULT_LOCKED` after publish.
 *
 * **Generation:** ResultCard rows are written by the result-batch Lambda
 * (A.4.3) on `exam.closed` event — there is no operator-facing CREATE
 * endpoint in V1. The Lambda calls `aggregateTermResults()` (pure function,
 * A.4.1) and writes via TransactWriteItems chunked at 100.
 *
 * @see docs/pilot-greenlight/a4-sprint-plan.md §4 A.4.1 – A.4.6
 */

import { z } from 'zod';
import { isoDateSchema, createPaginatedResponseSchema } from '../common';
import { academicSubjectSchema } from '../../descriptors/academic-subject';
import { courseSubjectAreaSchema } from './course.schema';

// ============================================
// Status (state machine — Sprint A.4.5)
// ============================================

/**
 * ResultCard lifecycle. Single irreversible transition `draft → published`.
 * `published` is terminal in V1; un-publish requires inline-policy operator
 * DDB op (pattern (b) per memory `feedback_just_ask_for_a_prod_token`).
 */
export const resultCardStatusSchema = z.enum(['draft', 'published']);
export type ResultCardStatus = z.infer<typeof resultCardStatusSchema>;

/**
 * Tuple of status values. Useful for state-machine spec coverage.
 */
export const RESULT_CARD_STATUSES = resultCardStatusSchema.options;

// ============================================
// Per-course score (nested in ResultCard.courseScores[])
// ============================================

/**
 * One course's aggregated result inside a ResultCard. Denormalizes
 * `academicSubject` from Course (A.2.1) so renderer + downstream
 * importers don't need extra GetItem lookups per row.
 *
 * `grade` + `gpa` are derived from `GradingPolicy.letterGrades[]` (D.1)
 * at aggregation time. `isPassing` + `isTerminalFail` mirror the policy
 * row's flags (per D.1 letterGradeEntrySchema).
 */
/**
 * One component's marks inside a ResultCard course score (P1.5b). Mirrors the
 * `ExamCourse.components[]` split (Theory/Practical/…) with the student's
 * obtained mark, so the card renders the "Th. / P." columns without re-reading
 * the ExamCourse. Subject pass = every component `obtained >= passMarks`.
 */
export const resultCardComponentScoreSchema = z.object({
  code: z.string().min(1).max(20),
  label: z.string().min(1).max(40).optional(),
  fullMarks: z.number().min(0).max(1000),
  passMarks: z.number().min(0).max(1000),
  obtained: z.number().min(0).max(1000),
  pass: z.boolean(),
});
export type ResultCardComponentScoreDto = z.infer<typeof resultCardComponentScoreSchema>;

export const resultCardCourseScoreSchema = z.object({
  // FKs
  courseId: z.string().uuid(),
  examCourseId: z.string().uuid(),

  // Denormalized subject identity. `academicSubject` is the finer, OPTIONAL
  // Course descriptor; `subjectArea` is the required Ed-Fi rollup; `courseName`
  // is the human label. The renderer resolves the displayed subject as
  // `academicSubject ?? subjectArea ?? courseName`, so a validly-created course
  // never shows "unknown" (P1a). Source: ExamCourse denormalization.
  academicSubject: academicSubjectSchema.optional(),
  subjectArea: courseSubjectAreaSchema.optional(),
  courseName: z.string().optional(),

  // Raw inputs (copied from ExamScore at aggregation). `rawScore` is the
  // rolled-up subject mark ("Obt.M."); `maxMarks` is "Full M.".
  rawScore: z.number().min(0).max(1000),
  maxMarks: z.number().min(0).max(1000),

  // P1.5c — subject-level superset (the real Saraswati card columns).
  // `passMarks` = "Pass M."; `pass` = subject pass (division scheme: every
  // component ≥ its passMarks, else rawScore ≥ passMarks). `components` carries
  // the Theory/Practical breakdown when the subject is split. `highestInClass`
  // ("H.M.") is a cohort stat — field now, compute V1.5 (decision §4.8).
  passMarks: z.number().min(0).max(1000).optional(),
  pass: z.boolean().optional(),
  components: z.array(resultCardComponentScoreSchema).min(1).optional(),
  highestInClass: z.number().min(0).max(1000).nullable().optional(),
  // Mean obtained mark of the graded cohort for this subject, one decimal.
  // Cards published before it was computed carry none.
  classAverage: z.number().min(0).max(1000).nullable().optional(),

  // P1b — Absent / Not-Graded: a distinct non-failing state for a roster row
  // with no entered score. `notGraded:true` ⇒ render "AB"/"—", NOT 0%→E
  // (decision §4.1). A Grade is Ed-Fi-emitted only where a score exists.
  notGraded: z.boolean().optional(),

  // Derived (from GradingPolicy.letterGrades[]) — A.4.1 aggregation output
  grade: z.string().min(1).max(5),                     // letter, e.g. 'A+', 'NG'
  gpa: z.number().min(0).max(5),                       // letterGradeEntry.gpaPoints
  isPassing: z.boolean(),                              // policy-row flag
  isTerminalFail: z.boolean().optional(),              // CEHRD NG semantics
}).refine(
  (s) => s.rawScore <= s.maxMarks,
  { message: 'rawScore must be ≤ maxMarks', path: ['rawScore'] },
);

export type ResultCardCourseScoreDto = z.infer<typeof resultCardCourseScoreSchema>;

// ============================================
// Conduct PATCH (A.4.4)
// ============================================

/**
 * PATCH /academics/result-cards/{cardId}/conduct.
 * Free-text operator field; capped at 2000 chars.
 */
export const updateResultCardConductSchema = z.object({
  conduct: z.string().min(1).max(2000),
});
export type UpdateResultCardConductDto = z.infer<typeof updateResultCardConductSchema>;

// ============================================
// Remark PATCH (A.4.4)
// ============================================

/**
 * PATCH /academics/result-cards/{cardId}/remark.
 * Class-teacher's narrative remark; capped at 2000 chars.
 */
export const updateResultCardRemarkSchema = z.object({
  classTeacherRemark: z.string().min(1).max(2000),
});
export type UpdateResultCardRemarkDto = z.infer<typeof updateResultCardRemarkSchema>;

// ============================================
// Publish PATCH (A.4.5)
// ============================================

/**
 * PATCH /academics/result-cards/{cardId}/publish.
 * Empty payload by default; optional `notes` for audit-log enrichment
 * (e.g., "published after parent-meeting sign-off").
 *
 * Service-layer guard: 409 RESULT_ALREADY_PUBLISHED on second call;
 * 200 + audit + `result.published` event on first.
 */
export const resultCardPublishSchema = z.object({
  notes: z.string().max(500).optional(),
});
export type ResultCardPublishDto = z.infer<typeof resultCardPublishSchema>;

/**
 * POST /academics/result-cards?action=publish — publish every draft card of
 * one exam. Cards already published are counted as skipped, not errors.
 */
export const bulkPublishResultCardsSchema = z.object({
  schoolId: z.string().uuid(),
  examId: z.string().uuid(),
  notes: z.string().max(500).optional(),
  excludeStudentIds: z.array(z.string()).max(2000).optional(),
});
export type BulkPublishResultCardsDto = z.infer<typeof bulkPublishResultCardsSchema>;

export const bulkPublishResultCardsResponseSchema = z.object({
  examId: z.string().uuid(),
  published: z.number().int().min(0),
  alreadyPublished: z.number().int().min(0),
  held: z.boolean(),
  leftOut: z.number().int().min(0),
  failed: z.array(z.object({ cardId: z.string(), studentId: z.string(), errorCode: z.string(), courseName: z.string().optional() })),
});
export type BulkPublishResultCardsResponseDto = z.infer<typeof bulkPublishResultCardsResponseSchema>;

// ============================================
// Response (GET)
// ============================================

/**
 * The term's attendance as it stood when the card was published; it never
 * changes afterwards. `endDate` is the term's last day, or the publish day when
 * that came first. `totalDays` are the days marked, `expectedDays` the school
 * days the student was enrolled for (absent when that can't be read). `late`
 * and `halfDay` are days that also count in the other figures.
 */
export const resultCardAttendanceSchema = z.object({
  startDate: z.string(),
  endDate: z.string(),
  expectedDays: z.number().int().min(0).optional(),
  totalDays: z.number().int().min(0),
  present: z.number().int().min(0),
  absent: z.number().int().min(0),
  late: z.number().int().min(0),
  excused: z.number().int().min(0),
  halfDay: z.number().int().min(0),
  attendanceRate: z.number().min(0).max(100),
});
export type ResultCardAttendanceDto = z.infer<typeof resultCardAttendanceSchema>;

export const resultCardResponseSchema = z.object({
  cardId: z.string().uuid(),
  tenantId: z.string(),
  schoolId: z.string().uuid(),

  // Identity (per invariant 3 — keyed by enrollmentId)
  enrollmentId: z.string().uuid(),
  studentId: z.string().uuid(),                        // resolved at aggregation (R42)

  // RC-UX.1: frozen student-identity snapshot denormalized at generation time
  // (issuance-accurate). Optional for back-compat with pre-RC-UX.1 cards.
  studentIdentity: z
    .object({
      legalName: z.string().min(1).max(200),
      preferredName: z.string().max(200).optional(),
      gradeLevel: z.string().max(10).optional(),
      emisStudentId: z.string().max(50).optional(),
      photoUrl: z.string().url().optional(),
    })
    .optional(),

  // Context
  examId: z.string().uuid(),
  /** The exam's name, on the card read and list. Behind `acadCardExamName`. */
  examName: z.string().optional(),
  termId: z.string().uuid(),
  academicYearId: z.string().uuid(),

  // Aggregated per-course results
  courseScores: z.array(resultCardCourseScoreSchema),

  // Term totals (derived by A.4.1 aggregation)
  totalScore: z.number().min(0),
  totalMaxMarks: z.number().min(0),
  termGpa: z.number().min(0).max(5),
  overallGrade: z.string().min(1).max(5),

  // P1.5a — aggregate outputs. `percentage` is always set. For the `division`
  // scheme: `division` is the band label (e.g. "First Division") or null when
  // failed, and `result` is the overall Pass/Fail (fail any subject ⇒ 'fail',
  // division withheld). For `letter_gpa`, division/result stay absent and the
  // letter `overallGrade` + `termGpa` carry the result.
  percentage: z.number().min(0).max(100).optional(),
  division: z.string().min(1).max(60).nullable().optional(),
  result: z.enum(['pass', 'fail']).optional(),

  // The grading policy and pass line this card was generated under (#1741).
  gradingPolicyId: z.string().uuid().optional(),
  gradingPolicyName: z.string().optional(),
  minimumPassingGrade: z.number().min(0).max(100).optional(),

  // Cohort rank (the card's "Position"). P1.5d lands the field; the cohort
  // post-aggregation pass that fills it is V1.5 (decision §4.8). V1 = null.
  classRank: z.number().int().min(1).nullable().optional(),
  sectionRank: z.number().int().min(1).nullable().optional(),

  // Operator-edited fields (A.4.4)
  conduct: z.string().max(2000).nullable().optional(),
  classTeacherRemark: z.string().max(2000).nullable().optional(),

  attendance: resultCardAttendanceSchema.optional(),

  // Lifecycle
  status: resultCardStatusSchema,
  publishedAt: isoDateSchema.nullable().optional(),
  publishedBy: z.string().nullable().optional(),
  publishError: z.object({ code: z.string(), courseName: z.string().optional(), at: z.string() }).optional(),
  leftOutAt: z.string().optional(),
  gradingKey: z.object({ schemeType: z.string(), letterGrades: z.array(z.record(z.unknown())).optional(), divisions: z.array(z.record(z.unknown())).optional() }).optional(),

  // Drives C.9.5 cross-year handoff (`result.published.isTerminal`)
  isTerminalExam: z.boolean(),

  // P1d — `isActive` (soft-delete flag) intentionally omitted from the response
  // DTO; it is an internal existence axis, filtered server-side. See CLAUDE.md
  // "Two orthogonal axes: status vs isActive".
  version: z.number().int().min(1),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  createdBy: z.string().optional(),
  updatedBy: z.string().optional(),
});

export type ResultCardResponseDto = z.infer<typeof resultCardResponseSchema>;

// ============================================
// List response
// ============================================

export const resultCardListResponseSchema = createPaginatedResponseSchema(
  resultCardResponseSchema,
);
export type ResultCardListResponseDto = z.infer<typeof resultCardListResponseSchema>;

// ============================================
// Filter (LIST query params)
// ============================================

export const resultCardFilterSchema = z.object({
  schoolId: z.string().uuid().optional(),
  examId: z.string().uuid().optional(),
  termId: z.string().uuid().optional(),
  academicYearId: z.string().uuid().optional(),
  enrollmentId: z.string().uuid().optional(),
  studentId: z.string().uuid().optional(),
  status: resultCardStatusSchema.optional(),
  isTerminalExam: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

export type ResultCardFilterDto = z.infer<typeof resultCardFilterSchema>;
