/**
 * Billed Twice Decision Schemas (#2362)
 *
 * What finance staff decided about one fee billed to a student on more than
 * one live invoice:
 * POST /finance/schools/{schoolId}/billed-twice/decisions (request body,
 * answers one view) and GET of the same path (list).
 */

import { z } from 'zod';

const billedTwiceId = z.string().trim().min(1).max(64);

export const billedTwiceDecisionEnum = z.enum(['keep_both', 'void_requested']);

export type BilledTwiceDecisionKind = z.infer<typeof billedTwiceDecisionEnum>;

// settled: both bills stand. waiting: a void of one waits for the principal.
export const billedTwiceDecisionStateEnum = z.enum(['settled', 'waiting']);

export type BilledTwiceDecisionState = z.infer<typeof billedTwiceDecisionStateEnum>;

export const billedTwiceDecisionSchema = z
  .object({
    studentId: billedTwiceId,
    feeStructureId: billedTwiceId,
    invoiceIds: z.array(billedTwiceId).min(2).max(10),
    decision: billedTwiceDecisionEnum,
    reason: z.string().trim().min(1).max(500),
    voidInvoiceId: billedTwiceId.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (new Set(v.invoiceIds).size < 2) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['invoiceIds'], message: 'a pair needs two different invoices' });
    }
    if (v.decision === 'void_requested' && (!v.voidInvoiceId || !v.invoiceIds.includes(v.voidInvoiceId))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['voidInvoiceId'], message: 'voidInvoiceId must be one of invoiceIds' });
    }
    if (v.decision === 'keep_both' && v.voidInvoiceId !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['voidInvoiceId'], message: 'keep_both voids nothing' });
    }
  });

export type BilledTwiceDecisionInput = z.infer<typeof billedTwiceDecisionSchema>;

export const billedTwiceDecisionViewSchema = z.object({
  // sha256 hex of ["v1", studentId, feeStructureId, sorted unique invoiceIds].
  pairKey: z.string(),
  schoolId: z.string(),
  studentId: z.string(),
  feeStructureId: z.string(),
  invoiceIds: z.array(z.string()),
  decision: billedTwiceDecisionEnum,
  state: billedTwiceDecisionStateEnum,
  reason: z.string(),
  voidInvoiceId: z.string().nullable(),
  // Always null until a principal-approved void request exists.
  voidRequestId: z.string().nullable(),
  decidedBy: z.string(),
  decidedByRole: z.string().nullable(),
  decidedAt: z.string(),
  version: z.number().int(),
});

export type BilledTwiceDecisionView = z.infer<typeof billedTwiceDecisionViewSchema>;

export const billedTwiceDecisionListResponseSchema = z.object({
  items: z.array(billedTwiceDecisionViewSchema),
  truncated: z.boolean(),
});

export type BilledTwiceDecisionListResponse = z.infer<typeof billedTwiceDecisionListResponseSchema>;
