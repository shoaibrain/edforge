/**
 * Zod DTOs for NestJS — Finance Service
 *
 * Uses createZodDto() to wrap Zod schemas for NestJS validation pipes.
 */

import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  createFeeStructureSchema,
  copyFeeYearSchema,
  closeDrawerSchema,
  endAgreementSchema,
  updateFeeStructureSchema,
  createBillingAgreementSchema,
  updateBillingAgreementSchema,
  generateInvoiceSchema,
  bulkGenerateInvoiceSchema,
  updateInvoiceSchema,
  createChargeAdjustmentSchema,
  initiatePaymentSchema,
  initiateMultiPaymentSchema,
  recordManualPaymentSchema,
  voidPaymentSchema,
  setChequeClearanceSchema,
  createRefundWithModeSchema,
  saveGatewayConfigSchema,
  saveCounterMethodsSchema,
  saveBillingMonthsSchema,
  createRefundRequestSchema,
  createCollectionNoteSchema,
  approveRefundSchema,
  rejectRefundSchema,
  createCreditNoteSchema,
  setCreditNoteReasonLabelsSchema,
  applyCreditNoteSchema,
  createDiscountRuleSchema,
  updateDiscountRuleSchema,
  setOpeningBalanceSchema,
  openingBalanceImportSchema,
  feeStructureImportSchema,
  ledgerAuditQuerySchema,
  bulkStudentFeeAssignmentSchema,
} from '@aibrains/shared-types';

// Fee Structure DTOs
export class CreateFeeStructureDtoZ extends createZodDto(createFeeStructureSchema) {}
export class CloseDrawerDtoZ extends createZodDto(closeDrawerSchema) {}
export class CopyFeeYearDtoZ extends createZodDto(copyFeeYearSchema.and(z.object({ dryRun: z.boolean().optional() }))) {}
export class UpdateFeeStructureDtoZ extends createZodDto(updateFeeStructureSchema) {}
export class BulkStudentFeeAssignmentDtoZ extends createZodDto(bulkStudentFeeAssignmentSchema) {}

// Invoice DTOs
// EPIC-FB FB-3.4 — `overrideAgreement` is a service-local extension (mirror
// of the lifecycle-action bodies below): shared-types ships the CRUD
// contract; this pricing-bypass flag exists only on this route and is
// gated in-handler on billing:manage when present. `.and()` (intersection)
// instead of `.extend()`: this tsconfig has strictNullChecks off, so
// zod's addQuestionMarks would degrade a re-derived object type to
// all-optional; the intersection keeps the dist-baked required keys.
export class GenerateInvoiceDtoZ extends createZodDto(
  generateInvoiceSchema.and(z.object({ overrideAgreement: z.boolean().optional(), overrideReason: z.string().max(500).optional() })),
) {}
export class BulkGenerateInvoiceDtoZ extends createZodDto(bulkGenerateInvoiceSchema) {}
export class UpdateInvoiceDtoZ extends createZodDto(updateInvoiceSchema) {}
export class CreateChargeAdjustmentDtoZ extends createZodDto(createChargeAdjustmentSchema) {}

// Payment DTOs
export class InitiatePaymentDtoZ extends createZodDto(initiatePaymentSchema) {}
export class InitiateMultiPaymentDtoZ extends createZodDto(initiateMultiPaymentSchema) {}
export class RecordManualPaymentDtoZ extends createZodDto(recordManualPaymentSchema) {}
export class VoidPaymentDtoZ extends createZodDto(voidPaymentSchema) {}
export class SetChequeClearanceDtoZ extends createZodDto(setChequeClearanceSchema) {}
export class CreateRefundDtoZ extends createZodDto(createRefundWithModeSchema) {}

// Collection note DTOs (#1875)
export class CreateCollectionNoteDtoZ extends createZodDto(createCollectionNoteSchema) {}

// Refund Request DTOs
export class CreateRefundRequestDtoZ extends createZodDto(createRefundRequestSchema) {}
export class ApproveRefundDtoZ extends createZodDto(approveRefundSchema) {}
export class RejectRefundDtoZ extends createZodDto(rejectRefundSchema) {}

// Credit Note DTOs
export class CreateCreditNoteDtoZ extends createZodDto(createCreditNoteSchema) {}
export class ApplyCreditNoteDtoZ extends createZodDto(applyCreditNoteSchema) {}
export class SetCreditNoteReasonLabelsDtoZ extends createZodDto(setCreditNoteReasonLabelsSchema) {}

// Discount Rule DTOs
export class CreateDiscountRuleDtoZ extends createZodDto(createDiscountRuleSchema) {}
export class UpdateDiscountRuleDtoZ extends createZodDto(updateDiscountRuleSchema) {}

// Payment Gateway DTOs
export class SaveGatewayConfigDtoZ extends createZodDto(saveGatewayConfigSchema) {}
export class SaveCounterMethodsDtoZ extends createZodDto(saveCounterMethodsSchema) {}
export class SaveBillingMonthsDtoZ extends createZodDto(saveBillingMonthsSchema) {}

// Pilot Onboarding Hardening Sprint PD.1.5 — opening-balance PUT body
export class SetOpeningBalanceDtoZ extends createZodDto(setOpeningBalanceSchema) {}
export class OpeningBalanceImportDtoZ extends createZodDto(openingBalanceImportSchema) {}
export class FeeStructureImportDtoZ extends createZodDto(feeStructureImportSchema) {}

// ============================================================================
// Billing Agreement DTOs — EPIC-FB Sprint FB-2.6 / FB-3.5
// ============================================================================

export class CreateBillingAgreementDtoZ extends createZodDto(createBillingAgreementSchema) {}
export class UpdateBillingAgreementDtoZ extends createZodDto(updateBillingAgreementSchema) {}

// Lifecycle action bodies are service-local (no cross-codebase consumer —
// AdminWeb/frontend consume via generated clients from the API GW spec, and
// the shared-types package deliberately ships only the CRUD contract).
// `version` = optimistic-concurrency token in the body (PR-CA convention).
const activateAgreementSchema = z.object({
  version: z.number().int().min(1),
  /**
   * FB-3.5 warning-with-listing: activation 409s with the open standard
   * invoices covering the agreement's coveredFeeTypes unless the operator
   * acknowledges having seen the list.
   */
  acknowledgeOpenInvoices: z.boolean().optional(),
  /** FIN-AG.1 — proceed past a 409 AGREEMENT_DATE_WARNING the operator was shown. */
  acknowledgeDateWarning: z.boolean().optional(),
});

const cancelAgreementSchema = z.object({
  version: z.number().int().min(1),
  reason: z.string().max(500).optional(),
  /** `end` turns the cancel into the dated end of #1511; `endMode` is then the end mode. */
  mode: z.literal('end').optional(),
  endMode: endAgreementSchema.shape.mode.optional(),
  endsOn: endAgreementSchema.shape.endsOn,
  paidAhead: endAgreementSchema.shape.paidAhead,
}).superRefine((v, ctx) => {
  if (v.mode !== 'end') return;
  const r = endAgreementSchema.safeParse(toEndAgreementInput(v));
  if (!r.success) r.error.issues.forEach((i) => ctx.addIssue(i));
});

export function toEndAgreementInput(v: {
  version?: number; reason?: string; endMode?: string; endsOn?: string; paidAhead?: { action: 'refund' | 'keep' };
}) {
  return { version: v.version, mode: v.endMode, endsOn: v.endsOn, paidAhead: v.paidAhead, reason: v.reason };
}

export class ActivateAgreementDtoZ extends createZodDto(activateAgreementSchema) {}
export class CancelAgreementDtoZ extends createZodDto(cancelAgreementSchema) {}
export class EndAgreementDtoZ extends createZodDto(endAgreementSchema) {}

export class LedgerAuditQueryDtoZ extends createZodDto(ledgerAuditQuerySchema) {}
