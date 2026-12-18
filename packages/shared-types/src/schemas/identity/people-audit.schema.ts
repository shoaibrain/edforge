/**
 * People audit — Platform Core S4 (CORE-4.B00, DATA-01).
 *
 * One row per change to who may do what: a role assignment (4.B10, 4.B11) or
 * a user account (4.B12). Rows hold before/after snapshots of the changed
 * fields only, never secrets. Read through `GET /audit/people` (4.B13).
 */

import { z } from 'zod';
import { isoDateSchema } from '../common';

export const peopleAuditTargetTypeSchema = z.enum(['ROLE_ASSIGNMENT', 'USER', 'STAFF', 'TENANT', 'WORKSPACE_SETTINGS', 'EDUCATION_ORGANIZATION']);
export type PeopleAuditTargetType = z.infer<typeof peopleAuditTargetTypeSchema>;

export const peopleAuditEventSchema = z.object({
  auditId: z.string(),
  occurredAt: isoDateSchema,
  /** What happened, e.g. `ROLE_ASSIGNED`, `ROLE_DEACTIVATED`, `USER_DISABLED`. */
  action: z.string(),
  actor: z.object({
    userId: z.string(),
    /** `system` when no person made the change (role sync, scheduled cleanup). */
    kind: z.enum(['user', 'system']),
  }),
  target: z.object({ type: peopleAuditTargetTypeSchema, id: z.string() }),
  /** Whom the change is about, for filtering. */
  subject: z.object({
    userId: z.string().optional(),
    staffId: z.string().optional(),
    studentId: z.string().optional(),
    schoolId: z.string().optional(),
  }),
  before: z.record(z.unknown()).optional(),
  after: z.record(z.unknown()).optional(),
  reason: z.string().optional(),
  correlationId: z.string().optional(),
});
export type PeopleAuditEventDto = z.infer<typeof peopleAuditEventSchema>;

export const peopleAuditQuerySchema = z.object({
  userId: z.string().optional(),
  staffId: z.string().optional(),
  studentId: z.string().optional(),
  schoolId: z.string().optional(),
  from: isoDateSchema.optional(),
  to: isoDateSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
});
export type PeopleAuditQueryDto = z.infer<typeof peopleAuditQuerySchema>;

export const peopleAuditListResponseSchema = z.object({
  items: z.array(peopleAuditEventSchema),
  lastEvaluatedKey: z.string().optional(),
  hasMore: z.boolean(),
});
export type PeopleAuditListResponseDto = z.infer<typeof peopleAuditListResponseSchema>;
