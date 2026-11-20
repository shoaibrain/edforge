import { z } from 'zod';
import { isoDateSchema } from '../common';

/**
 * ACAD-10.B01 (#1266.3) — the academic audit trail of a school, newest first.
 * Rows are written by the ACAD-1.B13 writer in the same transaction as the
 * change they record (ADR-07).
 */
export const academicAuditChangeSchema = z.object({
  field: z.string(),
  oldValue: z.unknown(),
  newValue: z.unknown(),
});

export const academicAuditEventSchema = z.object({
  auditId: z.string(),
  schoolId: z.string(),
  changedAt: isoDateSchema,
  /** What happened, e.g. `GRADE_RECORDED`, `SECTION_STUDENT_DROPPED`, `GRADING_POLICY_UPDATED`. */
  action: z.string(),
  /** The Ed-Fi entity changed (`Grade`, `StudentSectionAssociation`, …) and its key. */
  target: z.object({ type: z.string(), id: z.string() }),
  changedBy: z.string(),
  changedByName: z.string().optional(),
  changes: z.array(academicAuditChangeSchema),
  before: z.record(z.unknown()).optional(),
  after: z.record(z.unknown()).optional(),
  reason: z.string().optional(),
});
export type AcademicAuditEventDto = z.infer<typeof academicAuditEventSchema>;

export const academicAuditQuerySchema = z.object({
  schoolId: z.string().min(1),
  /** The target type, e.g. `Grade`; required with `id`. */
  entity: z.string().min(1).max(64).optional(),
  id: z.string().min(1).max(512).optional(),
  action: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).optional(),
  from: isoDateSchema.optional(),
  to: isoDateSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
});
export type AcademicAuditQueryDto = z.infer<typeof academicAuditQuerySchema>;

export const academicAuditListResponseSchema = z.object({
  items: z.array(academicAuditEventSchema),
  lastEvaluatedKey: z.string().optional(),
  hasMore: z.boolean(),
  /** The read budget ran out before `limit` matches: continue from the cursor. */
  partial: z.boolean(),
});
export type AcademicAuditListResponseDto = z.infer<typeof academicAuditListResponseSchema>;
