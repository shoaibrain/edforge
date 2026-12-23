/**
 * #2357 — a request to lower what a family owes or to reverse a payment,
 * waiting for the school's principal (switch `finMoneyApprovals`).
 *
 * The admin and the accountant ask; the principal approves or declines; the
 * person who asked may withdraw it while it waits. Nobody approves their own
 * request. A vice principal has no money job. Nothing changes a
 * balance, a total or a receipt until the request is approved: approving it
 * makes the change, as the principal, through the same rules as doing it
 * directly, and approving it again never makes it twice. Refunds keep their
 * own request (`/refunds`).
 */

import { z } from 'zod';
import { uuidSchema } from '../common';
import { createCreditNoteSchema } from './credit-note.schema';
import { createInstalmentPlanSchema } from './instalment-plan.schema';
import { createDiscountRuleSchema, updateDiscountRuleSchema } from './discount-rule.schema';

export const MONEY_REQUEST_KINDS = [
  'credit_note',
  'invoice_void',
  'payment_void',
  'instalment_plan',
  'cheque_bounce',
  'discount_rule',
  'discount_rule_change',
] as const;
export const moneyRequestKindSchema = z.enum(MONEY_REQUEST_KINDS);
export type MoneyRequestKind = z.infer<typeof moneyRequestKindSchema>;

export const moneyRequestStatusSchema = z.enum(['pending', 'approving', 'approved', 'declined', 'withdrawn']);
export type MoneyRequestStatus = z.infer<typeof moneyRequestStatusSchema>;

const reason = z.string().trim().min(1).max(500);

const FIELDS_FOR_KIND = {
  credit_note: ['creditNote'],
  invoice_void: ['invoiceId'],
  payment_void: ['paymentId'],
  instalment_plan: ['plan'],
  cheque_bounce: ['paymentId'],
  discount_rule: ['discountRule'],
  discount_rule_change: ['discountRuleId', 'discountRuleChange'],
} as const;
const BODY_FIELDS = ['creditNote', 'invoiceId', 'paymentId', 'plan', 'discountRule', 'discountRuleId', 'discountRuleChange'] as const;

/**
 * One body for every kind: `kind` names the fields it carries. A cheque
 * bounce names the payment, and `reason` is the bank's reason. A discount
 * rule request carries the new rule, or the rule's id and the change that
 * raises it (more off, more fees, a wider condition, or switching it back on).
 */
export const createMoneyRequestSchema = z
  .object({
    kind: moneyRequestKindSchema,
    reason,
    creditNote: createCreditNoteSchema.optional(),
    invoiceId: uuidSchema.optional(),
    paymentId: uuidSchema.optional(),
    plan: createInstalmentPlanSchema.optional(),
    discountRule: createDiscountRuleSchema.optional(),
    discountRuleId: uuidSchema.optional(),
    discountRuleChange: updateDiscountRuleSchema.optional(),
    /** A retry with the same key returns the first request; the same key with a different body is refused. */
    idempotencyKey: uuidSchema.optional(),
  })
  .superRefine((body, ctx) => {
    const wanted: readonly string[] = FIELDS_FOR_KIND[body.kind];
    for (const field of BODY_FIELDS) {
      const present = body[field] !== undefined;
      if (wanted.includes(field) && !present) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: `${field} is required for ${body.kind}` });
      if (!wanted.includes(field) && present) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: `${field} does not belong to ${body.kind}` });
    }
  });
export type CreateMoneyRequestDto = z.infer<typeof createMoneyRequestSchema>;

export const declineMoneyRequestSchema = z.object({ reason });
export type DeclineMoneyRequestDto = z.infer<typeof declineMoneyRequestSchema>;

export const approveMoneyRequestSchema = z.object({ notes: z.string().trim().max(500).optional() });
export type ApproveMoneyRequestDto = z.infer<typeof approveMoneyRequestSchema>;

export const moneyRequestResponseSchema = z.object({
  id: z.string(),
  schoolId: z.string(),
  kind: moneyRequestKindSchema,
  status: moneyRequestStatusSchema,
  reason: z.string(),
  /** Major units. A void or bounce: the payment or what the invoice still asks; a plan: its total; a fixed discount rule: its value, 0 for a percentage. */
  amount: z.number(),
  currency: z.string(),
  studentIds: z.array(z.string()),
  /** What the request acts on: the invoice or payment, or the discount rule being raised; absent for anything new. */
  targetId: z.string().optional(),
  /** The body the change is made from once approved (the credit note or plan as asked). */
  details: z.record(z.unknown()).optional(),
  requestedBy: z.string(),
  requestedAt: z.string(),
  decidedBy: z.string().optional(),
  decidedAt: z.string().optional(),
  approvalNotes: z.string().optional(),
  declineReason: z.string().optional(),
  /** The record approval made or changed: the credit note, invoice, payment, plan or discount rule. */
  resultId: z.string().optional(),
  updatedAt: z.string(),
});
export type MoneyRequest = z.infer<typeof moneyRequestResponseSchema>;
