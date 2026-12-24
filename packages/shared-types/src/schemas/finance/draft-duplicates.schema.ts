/**
 * Draft Duplicates Schema (#2361)
 *
 * Response of GET /finance/schools/{schoolId}/invoices/draft-duplicates:
 * the drafts of one run (grade + billing period) that would charge a fee a
 * second time if issued. Mirrors DraftDuplicatesResponse in the finance
 * service (invoices/draft-duplicates.ts + invoices.service.ts).
 */

import { z } from 'zod';
import { invoiceStatusEnum } from './common';

export const draftDuplicateReasonEnum = z.enum(['same_period', 'one_time_repeat']);

export type DraftDuplicateReason = z.infer<typeof draftDuplicateReasonEnum>;

export const draftDuplicateInvoiceRefSchema = z.object({
  invoiceId: z.string(),
  invoiceNumber: z.string(),
  status: invoiceStatusEnum,
  // The fee's line total on this invoice.
  amount: z.number(),
});

export type DraftDuplicateInvoiceRef = z.infer<typeof draftDuplicateInvoiceRefSchema>;

export const draftDuplicateItemSchema = z.object({
  studentId: z.string(),
  studentName: z.string(),
  familyId: z.string().optional(),
  feeStructureId: z.string(),
  feeName: z.string(),
  reason: draftDuplicateReasonEnum,
  // Set for `same_period` only.
  billingPeriod: z.string().optional(),
  // The run's drafts that would charge the fee again (the extras).
  draftInvoices: z.array(draftDuplicateInvoiceRefSchema),
  // The other live invoices carrying the fee, the kept one included.
  clashingInvoices: z.array(draftDuplicateInvoiceRefSchema),
  keepInvoiceId: z.string(),
  extraAmount: z.number(),
});

export type DraftDuplicateItem = z.infer<typeof draftDuplicateItemSchema>;

export const draftDuplicatesResponseSchema = z.object({
  schoolId: z.string(),
  gradeLevel: z.string(),
  billingPeriod: z.string(),
  draftCount: z.number().int(),
  studentCount: z.number().int(),
  // Distinct families among students with an extra; a student in no family counts as one.
  familyCount: z.number().int(),
  // false when the family list could not be read: each student then counts as one.
  familiesKnown: z.boolean(),
  pairCount: z.number().int(),
  extraAmount: z.number(),
  items: z.array(draftDuplicateItemSchema),
  truncated: z.boolean(),
});

export type DraftDuplicatesResponse = z.infer<typeof draftDuplicatesResponseSchema>;
