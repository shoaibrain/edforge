/**
 * Finance ledger audit trail (FIN-4.1, FIN-4.7, decision D-12).
 *
 * One entry per money-changing or money-defining operation, written in the
 * same transaction as the change. Read by
 * `GET /finance/schools/:schoolId/audit`.
 */

import { z } from 'zod';
import { uuidSchema } from '../common';

export const ledgerAuditSubjectTypeEnum = z.enum([
  'PAYMENT',
  'INVOICE',
  'BILLING_ACCOUNT',
  'REFUND_REQUEST',
  'CREDIT_NOTE',
  'FEE_STRUCTURE',
  'DISCOUNT_RULE',
  'FEE_ASSIGNMENT',
  'MONEY_REQUEST',
]);
export type LedgerAuditSubjectType = z.infer<typeof ledgerAuditSubjectTypeEnum>;

export const ledgerAuditActionEnum = z.enum([
  'payment.recorded',
  'payment.completed',
  'payment.voided',
  'payment.cheque_cleared',
  'payment.cheque_bounced',
  'payment.refunded',
  'payment.released',
  'invoice.issued',
  'invoice.cancelled',
  'invoice.written_off',
  'invoice.charge_adjusted',
  'invoice.discounted_at_payment',
  'opening_balance.set',
  'opening_balance.revised',
  'refund_request.created',
  'refund_request.approved',
  'refund_request.rejected',
  'refund_request.processing',
  'refund_request.completed',
  'refund_request.withdrawn',
  'refund_request.closed',
  'money_request.created',
  'money_request.approved',
  'money_request.declined',
  'money_request.withdrawn',
  'credit_note.created',
  'credit_note.applied',
  'credit_note.cancelled',
  'fee_structure.created',
  'fee_structure.updated',
  'fee_structure.versioned',
  'fee_structure.deleted',
  // #1512: a new price from a later date, and its cancellation.
  'fee_structure.price_scheduled',
  'fee_structure.price_change_cancelled',
  'discount_rule.created',
  'discount_rule.updated',
  'discount_rule.deleted',
  'fee_assignment.assigned',
  'fee_assignment.ended',
]);
export type LedgerAuditAction = z.infer<typeof ledgerAuditActionEnum>;

export const ledgerAuditEntrySchema = z.object({
  id: z.string(),
  action: ledgerAuditActionEnum,
  subjectType: ledgerAuditSubjectTypeEnum,
  subjectId: z.string(),
  schoolId: z.string(),
  studentId: z.string().optional(),
  actorId: z.string(),
  actorRole: z.string().optional(),
  actorSchoolRole: z.string().optional(),
  correlationId: z.string().optional(),
  reason: z.string().optional(),
  amount: z.number().optional(),
  refs: z.record(z.union([z.string(), z.array(z.string())])).optional(),
  before: z.record(z.unknown()).optional(),
  after: z.record(z.unknown()).optional(),
  occurredAt: z.string(),
});
export type LedgerAuditEntry = z.infer<typeof ledgerAuditEntrySchema>;

/**
 * Either `entityType` + `entityId` (one subject's history, oldest first) or
 * neither (the school's feed, newest first).
 */
export const ledgerAuditQuerySchema = z
  .object({
    entityType: ledgerAuditSubjectTypeEnum.optional(),
    entityId: uuidSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().max(2048).optional(),
  })
  .refine((q) => (q.entityType === undefined) === (q.entityId === undefined), {
    message: 'entityType and entityId go together: pass both, or neither for the school feed',
    path: ['entityId'],
  });
export type LedgerAuditQuery = z.infer<typeof ledgerAuditQuerySchema>;

export interface LedgerAuditPage {
  items: LedgerAuditEntry[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
}
