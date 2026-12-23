/**
 * Refund Request Schemas
 *
 * Governed refund workflow: requested → pending_approval → approved → processing → completed,
 * or pending_approval → rejected (declined) | withdrawn (by the person who asked)
 */

import { z } from 'zod';
import { amountSchema, currencyEnum, moneyAmount } from './common';
import { uuidSchema } from '../common';

export const refundStatusEnum = z.enum([
  'requested', 'pending_approval', 'approved', 'processing', 'completed', 'rejected', 'withdrawn',
]);
export type RefundStatus = z.infer<typeof refundStatusEnum>;

/** #2363 — one bill a refund request returns money from, and how much of it. */
export const refundBillSchema = z.object({
  invoiceId: uuidSchema,
  amount: moneyAmount(),
});
export type RefundBill = z.infer<typeof refundBillSchema>;

/** #2363 — how the money goes back to the family. */
export const refundReturnMethodEnum = z.enum(['cash', 'bank_transfer', 'original_method']);
export type RefundReturnMethod = z.infer<typeof refundReturnMethodEnum>;

export const refundRequestResponseSchema = z.object({
  id: uuidSchema,
  paymentId: uuidSchema,
  invoiceId: uuidSchema,
  studentId: uuidSchema,
  schoolId: uuidSchema,
  amount: amountSchema,
  currency: currencyEnum,
  reason: z.string(),
  requestedBy: z.string(),
  requestedAt: z.string(),
  status: refundStatusEnum,
  /** #2363 — the bills this request returns money from; absent on one-bill requests made before it. */
  bills: z.array(refundBillSchema).optional(),
  returnMethod: refundReturnMethodEnum.optional(),
  approvedBy: z.string().optional().nullable(),
  approvedAt: z.string().optional().nullable(),
  rejectedReason: z.string().optional().nullable(),
  withdrawnAt: z.string().optional().nullable(),
  processedAt: z.string().optional().nullable(),
  gatewayRefundId: z.string().optional().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type RefundRequest = z.infer<typeof refundRequestResponseSchema>;

const cents = (n: number) => Math.round(n * 100);

/**
 * Either one bill (`invoiceId` + `amount`) or several (`bills`, #2363). With
 * `bills`, `returnMethod` is required and `amount`, when sent, must equal the
 * bills' sum. `bills` and `returnMethod` need the school's finMoneyApprovals
 * switch. A resend with the same `idempotencyKey` returns the first request.
 */
export const createRefundRequestSchema = z
  .object({
    paymentId: uuidSchema,
    invoiceId: uuidSchema.optional(),
    amount: moneyAmount().optional(),
    bills: z.array(refundBillSchema).min(1).max(20).optional(),
    returnMethod: refundReturnMethodEnum.optional(),
    reason: z.string().min(1).max(500),
    idempotencyKey: uuidSchema.optional(),
  })
  .superRefine((v, ctx) => {
    if (!v.bills) {
      if (!v.invoiceId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['invoiceId'], message: 'Name the bill, or send bills' });
      if (v.amount === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['amount'], message: 'Give the amount, or send bills' });
      return;
    }
    if (v.invoiceId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['invoiceId'], message: 'Send either invoiceId or bills' });
    if (!v.returnMethod) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['returnMethod'], message: 'Say how the money goes back' });
    const ids = v.bills.map((b) => b.invoiceId);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bills'], message: 'Each bill appears once' });
    const sum = v.bills.reduce((t, b) => t + cents(b.amount), 0);
    if (v.amount !== undefined && cents(v.amount) !== sum) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['amount'], message: 'The amount must equal the bills added up' });
    }
  });

export type CreateRefundRequestDto = z.infer<typeof createRefundRequestSchema>;

export const approveRefundSchema = z.object({
  notes: z.string().max(500).optional(),
});

export type ApproveRefundDto = z.infer<typeof approveRefundSchema>;

export const rejectRefundSchema = z.object({
  reason: z.string().min(1).max(500),
});

export type RejectRefundDto = z.infer<typeof rejectRefundSchema>;
