import { z } from 'zod';

/**
 * #2200 decision 4 — one read of what waits for a finance approval at a
 * school. Each kind keeps its own record and its own approve and decline
 * routes; this read only lists them in one shape.
 *
 * Kinds: `refund` (status `pending_approval`), `agreement` (a draft waiting
 * to be activated) and, while `finMoneyApprovals` is on, the money requests
 * (#2357): `credit_note`, `invoice_void`, `payment_void`, `instalment_plan`,
 * `cheque_bounce`, `discount_rule`, `discount_rule_change`.
 * With `finMoneyApprovals` on, only a Principal at the school approves or
 * declines, never their own request.
 */
export const FINANCE_APPROVAL_KINDS = [
  'refund', 'agreement', 'credit_note', 'invoice_void', 'payment_void', 'instalment_plan',
  'cheque_bounce', 'discount_rule', 'discount_rule_change',
] as const;
export const financeApprovalKindSchema = z.enum(FINANCE_APPROVAL_KINDS);
export type FinanceApprovalKind = z.infer<typeof financeApprovalKindSchema>;

export const financeApprovalActionSchema = z.object({
  method: z.literal('POST'),
  /** Path relative to the API root, e.g. `/finance/schools/{schoolId}/refunds/{id}/approve`. */
  path: z.string(),
});

export const financeApprovalItemSchema = z.object({
  kind: financeApprovalKindSchema,
  id: z.string(),
  /** Refund or money request: the reason given. Agreement: its title. */
  summary: z.string(),
  /** The invoice or payment a void acts on, or the payment a refund returns. */
  targetId: z.string().optional(),
  studentIds: z.array(z.string()),
  /** Major units; absent for an agreement, whose value depends on its terms. */
  amount: z.number().optional(),
  currency: z.string().optional(),
  requestedBy: z.string(),
  requestedAt: z.string(),
  /**
   * Whether the caller may use `approve` / `decline`, by the same rules those
   * routes apply. Refund: `billing:approve` for both, and never your own
   * request for approve. Agreement: `billing:manage` for both, and approve
   * (activate) also needs a Principal at the school or a tenant administrator.
   * Display only: the routes still enforce their rules.
   */
  canApprove: z.boolean(),
  canDecline: z.boolean(),
  /** True for the person who asked, while it waits (refunds and money requests). */
  canWithdraw: z.boolean().optional(),
  approve: financeApprovalActionSchema,
  decline: financeApprovalActionSchema,
  withdraw: financeApprovalActionSchema.optional(),
});
export type FinanceApprovalItem = z.infer<typeof financeApprovalItemSchema>;

export const financeApprovalsResponseSchema = z.object({
  schoolId: z.string(),
  items: z.array(financeApprovalItemSchema),
  counts: z.record(financeApprovalKindSchema, z.number().int().nonnegative()),
  /** The kinds this read covered; `agreement` is left out while billing agreements are switched off. */
  kinds: z.array(financeApprovalKindSchema),
  /** True when a kind had more waiting than one read returns; the counts are then lower bounds. */
  truncated: z.boolean(),
});
export type FinanceApprovalsResponse = z.infer<typeof financeApprovalsResponseSchema>;
