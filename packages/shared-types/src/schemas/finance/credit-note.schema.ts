/**
 * Credit Note Schemas
 *
 * Scholarships, grants, refund credits, fee waivers, adjustments.
 */

import { z } from 'zod';
import { currencyEnum, amountSchema, moneyAmount } from './common';
import { uuidSchema, dateSchema } from '../common';
import { ledgerAuditEntrySchema } from './audit.schema';

export const creditNoteTypeEnum = z.enum([
  'scholarship', 'grant', 'refund', 'adjustment', 'fee_waiver', 'sibling_discount', 'charged_in_error',
]);
export type CreditNoteType = z.infer<typeof creditNoteTypeEnum>;

/**
 * The reasons a credit note can be created for; `refund` and `adjustment` stay
 * readable. `sibling_discount` and `charged_in_error` (#2364) need the tenant's
 * finCreditNoteReasons switch.
 */
export const creditNoteCreateTypeEnum = z.enum(['scholarship', 'grant', 'fee_waiver', 'sibling_discount', 'charged_in_error']);
export type CreditNoteCreateType = z.infer<typeof creditNoteCreateTypeEnum>;

/** #2364 — a reason and the school's own name for it; `label` is null until the school names it. */
export const creditNoteReasonSchema = z.object({
  code: creditNoteCreateTypeEnum,
  label: z.string().nullable(),
});
export type CreditNoteReason = z.infer<typeof creditNoteReasonSchema>;

export const creditNoteReasonsResponseSchema = z.object({ items: z.array(creditNoteReasonSchema) });
export type CreditNoteReasonsResponse = z.infer<typeof creditNoteReasonsResponseSchema>;

/** #2364 — names to set; a reason left out keeps its name, null clears it. */
export const setCreditNoteReasonLabelsSchema = z.object({
  labels: z
    .object(
      Object.fromEntries(
        creditNoteCreateTypeEnum.options.map((code) => [code, z.string().trim().min(1).max(60).nullable().optional()]),
      ) as Record<CreditNoteCreateType, z.ZodOptional<z.ZodNullable<z.ZodString>>>,
    )
    .strict(),
});
export type SetCreditNoteReasonLabelsDto = z.infer<typeof setCreditNoteReasonLabelsSchema>;

export const creditNoteStatusEnum = z.enum([
  'active', 'applied', 'expired', 'cancelled',
]);
export type CreditNoteStatus = z.infer<typeof creditNoteStatusEnum>;

export const creditNoteResponseSchema = z.object({
  id: uuidSchema,
  studentAccountId: uuidSchema,
  studentId: uuidSchema,
  schoolId: uuidSchema,
  amount: amountSchema,
  remainingAmount: amountSchema,
  currency: currencyEnum,
  type: creditNoteTypeEnum,
  description: z.string(),
  fundingSource: z.string().optional(),
  appliedToInvoices: z.array(z.object({
    invoiceId: uuidSchema,
    amount: z.number().min(0),
    appliedAt: z.string(),
  })).default([]),
  status: creditNoteStatusEnum,
  effectiveDate: z.string(),
  expiryDate: z.string().optional().nullable(),
  approvedBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type CreditNote = z.infer<typeof creditNoteResponseSchema>;

export const createCreditNoteSchema = z.object({
  studentId: uuidSchema,
  amount: moneyAmount(),
  currency: currencyEnum.optional(),
  type: creditNoteCreateTypeEnum,
  description: z.string().min(1).max(500),
  fundingSource: z.string().max(200).optional(),
  effectiveDate: dateSchema,
  expiryDate: dateSchema.optional(),
  /** A retry with the same key returns the first note; the same key for another note is refused. */
  idempotencyKey: uuidSchema.optional(),
});

export type CreateCreditNoteDto = z.infer<typeof createCreditNoteSchema>;

export const applyCreditNoteSchema = z.object({
  invoiceId: uuidSchema,
  amount: moneyAmount(),
  /** A retry with the same key posts once; the same key for another note, invoice or amount is refused. */
  idempotencyKey: uuidSchema,
});

export type ApplyCreditNoteDto = z.infer<typeof applyCreditNoteSchema>;

/** Who issued a credit note, who approved it, when and why. User ids; the client names them. */
export const creditNoteHistorySchema = z.object({
  creditNoteId: uuidSchema,
  studentId: uuidSchema,
  type: creditNoteTypeEnum,
  amount: amountSchema,
  currency: currencyEnum,
  status: creditNoteStatusEnum,
  /** Who asked for it, or who made it when nobody had to ask. */
  issuedBy: z.string().optional(),
  issuedAt: z.string(),
  /** `same_person`: whoever issued it approved it, so nobody else saw it. */
  approval: z.enum(['another_person', 'same_person', 'not_recorded']),
  approvedBy: z.string().optional(),
  approvedAt: z.string().optional(),
  reason: z.string().optional(),
  approvalNotes: z.string().optional(),
  /** One plain sentence for each of issuer, reason and approver that the note never recorded. */
  notRecorded: z.array(z.string()),
  events: z.array(ledgerAuditEntrySchema),
});
export type CreditNoteHistory = z.infer<typeof creditNoteHistorySchema>;
