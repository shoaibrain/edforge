import { z } from 'zod';

/**
 * #1601 — the "Needs you" approvals inbox: `GET /academics/approvals/inbox?schoolId=`
 * (flag `acadApprovalsInbox`). A read across what waits for the caller's
 * decision at one school. Each item names the existing route that decides it;
 * the inbox decides nothing itself.
 */
export const APPROVAL_INBOX_KINDS = ['staff_leave', 'results_publish', 'student_leave', 'guardian_form', 'finance'] as const;
export const approvalInboxKindSchema = z.enum(APPROVAL_INBOX_KINDS);
export type ApprovalInboxKind = z.infer<typeof approvalInboxKindSchema>;

export const approvalInboxActionSchema = z.object({
  method: z.enum(['POST', 'PATCH']),
  /** The existing route, relative to the API root. */
  path: z.string(),
  /** The body that decides it, when the route takes one. */
  body: z.record(z.unknown()).optional(),
});
export type ApprovalInboxActionDto = z.infer<typeof approvalInboxActionSchema>;

export const approvalInboxItemSchema = z.object({
  kind: approvalInboxKindSchema,
  /** The waiting record's own id (leave id, exam id). */
  id: z.string(),
  title: z.string(),
  /** When it started waiting, when known (ISO). */
  since: z.string().optional(),
  approve: approvalInboxActionSchema,
  reject: approvalInboxActionSchema.optional(),
  staffLeave: z.object({
    staffId: z.string(),
    staffName: z.string(),
    leaveType: z.string(),
    startDate: z.string(),
    endDate: z.string(),
    totalDays: z.number(),
  }).optional(),
  /** A guardian's leave request; the free-text reason stays on the request itself. */
  studentLeave: z.object({
    studentId: z.string(),
    studentName: z.string().optional(),
    gradeLevel: z.string().optional(),
    /** Name of the guardian or staff member who filed the request. */
    requestedByName: z.string().optional(),
    category: z.string(),
    fromDate: z.string(),
    toDate: z.string(),
    days: z.number(),
    requestedVia: z.enum(['guardian', 'school']),
  }).optional(),
  /** A published guardian form past its due date: review the answers, then close it. */
  guardianForm: z.object({
    title: z.string(),
    dueDate: z.string(),
    /** The existing route that lists the answers in. */
    responsesPath: z.string(),
  }).optional(),
  /** A refund or draft agreement waiting in finance; `type` is finance's own kind. */
  finance: z.object({
    type: z.string(),
    summary: z.string().optional(),
    studentIds: z.array(z.string()).optional(),
    amount: z.number().optional(),
    currency: z.string().optional(),
    requestedAt: z.string().optional(),
  }).optional(),
  results: z.object({
    examName: z.string(),
    academicYearId: z.string(),
    endDate: z.string(),
  }).optional(),
});
export type ApprovalInboxItemDto = z.infer<typeof approvalInboxItemSchema>;

export const approvalInboxResponseSchema = z.object({
  schoolId: z.string(),
  total: z.number().int().min(0),
  counts: z.record(approvalInboxKindSchema, z.number().int().min(0)),
  /** Oldest first. */
  items: z.array(approvalInboxItemSchema),
  /**
   * A kind is in at most one of `unavailable`, `notForCaller` and `switchedOff`.
   * A kind in any of them has no items, and its `counts` entry is not a true 0.
   * Kinds whose read failed: their count is unknown.
   */
  unavailable: z.array(approvalInboxKindSchema),
  /** Kinds this caller's role does not decide at this school (the source refused them, or the inbox's own role rule): not shown. */
  notForCaller: z.array(approvalInboxKindSchema).optional(),
  /** Kinds whose source is switched off for the tenant: not checked, so not a 0. */
  switchedOff: z.array(approvalInboxKindSchema).optional(),
});
export type ApprovalInboxResponseDto = z.infer<typeof approvalInboxResponseSchema>;

/** Marks still to enter for one open exam (#1601). */
export const marksNudgeRequestSchema = z.object({
  reason: z.literal('marks_not_entered'),
  examId: z.string().min(1).max(100),
  academicYearId: z.string().min(1).max(100),
  sectionIds: z.array(z.string().min(1).max(100)).min(1).max(50),
});
export type MarksNudgeRequestDto = z.infer<typeof marksNudgeRequestSchema>;

/** #2420 — a classroom's attendance register not taken on `date` (the school's today or an earlier school day). */
export const attendanceNudgeRequestSchema = z.object({
  reason: z.literal('attendance_not_taken'),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  sectionIds: z.array(z.string().min(1).max(100)).min(1).max(50),
});
export type AttendanceNudgeRequestDto = z.infer<typeof attendanceNudgeRequestSchema>;

/** POST /academics/approvals/nudges?schoolId= — the school comes from the query, never the body. */
export const approvalNudgeRequestSchema = z.discriminatedUnion('reason', [marksNudgeRequestSchema, attendanceNudgeRequestSchema]);
export type ApprovalNudgeRequestDto = z.infer<typeof approvalNudgeRequestSchema>;

/** One classroom's answer. `marksLeft` on marks nudges, `date` and `teacherId` on attendance nudges. */
export const approvalNudgeOutcomeSchema = z.union([
  z.object({ sectionId: z.string(), status: z.enum(['queued', 'duplicate', 'disabled']), marksLeft: z.number().int().min(0) }),
  z.object({ sectionId: z.string(), status: z.enum(['queued', 'duplicate', 'disabled']), date: z.string(), teacherId: z.string() }),
  z.object({
    sectionId: z.string(),
    status: z.literal('skipped'),
    why: z.enum(['no_marks_left', 'no_teacher', 'not_found', 'not_due', 'already_taken']),
  }),
]);
export type ApprovalNudgeOutcomeDto = z.infer<typeof approvalNudgeOutcomeSchema>;
export const approvalNudgeResponseSchema = z.object({ results: z.array(approvalNudgeOutcomeSchema) });
export type ApprovalNudgeResponseDto = z.infer<typeof approvalNudgeResponseSchema>;
