/**
 * Invoice Schemas
 *
 * Invoices represent bills sent to students/parents.
 * Lifecycle: draft → issued → partially_paid → paid → overdue → cancelled → written_off
 */

import { z } from 'zod';
import { invoiceStatusEnum, currencyEnum, amountOrZeroSchema, taxRateSchema, feeTypeEnum, moneyAmount } from './common';
import { uuidSchema, dateSchema } from '../common';

// ============================================================================
// LINE ITEM
// ============================================================================

export const invoiceLineItemSchema = z.object({
  id: uuidSchema,
  feeStructureId: uuidSchema,
  feeStructureVersion: z.number().int().optional(),
  description: z.string(),
  amount: z.number().min(0),
  quantity: z.number().int().min(1).default(1),
  discount: z.number().min(0).default(0),
  discountReason: z.string().optional(),
  taxRate: z.number().min(0).max(100),
  taxType: z.string().optional(),
  taxAmount: z.number().min(0),
  total: z.number(),
  /**
   * The line's revenue type: the fee structure's `feeType` for catalogued
   * lines, the operator's declared `adHocFeeTypeEnum` value for ad-hoc lines.
   * This is what lets a report or document say what kind of income a line is.
   *
   * A plain optional string, not `feeTypeEnum`, on purpose: it is a read-side
   * field over stored history. Ad-hoc lines written before the enum was
   * required hold `'custom'`, and an agreement's lump-sum lines carry no
   * `feeType` at all. A stricter type here would misdescribe real rows.
   */
  feeType: z.string().optional(),
  /**
   * Sprint C Phase 1 — distinguishes operator-supplied ad-hoc lines (added
   * via the wizard's Step 2 "Custom line items" section) from fee-structure-
   * derived lines. Synthetic `feeStructureId` UUID is non-resolvable when
   * `isCustom` is true; frontend uses this flag to skip the fee-structure
   * lookup and render the operator-supplied `description` verbatim.
   */
  isCustom: z.boolean().optional(),
  /**
   * EPIC-FB FB-3.2 — agreement provenance, snapshotted at generation time.
   * Present only on lines priced by a BillingAgreement (the line REPLACES
   * the suppressed standard fee structures). Snapshot semantics: a later
   * supersede/cancel of the agreement never orphans the line's provenance.
   */
  agreementId: uuidSchema.optional(),
  /** EPIC-FB FB-3.2 — companion to `agreementId`; pins the agreement version. */
  agreementVersion: z.number().int().optional(),
  /**
   * EPIC-FB FB-3.2 — which standard fee structures this agreement line
   * suppressed (their feeType ∈ the agreement's coveredFeeTypes). Feeds the
   * invoice "why" trace (FB-5.4).
   */
  suppressedFeeStructureIds: z.array(uuidSchema).optional(),
  /**
   * EPIC-FB FB-5.2 — provenance for auto-applied discount lines: the
   * DiscountRule (e.g. the sibling rule) that produced this line's discount.
   * Absent on manual/operator discounts (those carry `discountReason` only).
   */
  discountRuleId: uuidSchema.optional(),
});

export const taxSummaryItemSchema = z.object({
  taxType: z.string(),
  taxableAmount: z.number(),
  taxRate: z.number(),
  taxAmount: z.number(),
});

export type InvoiceLineItem = z.infer<typeof invoiceLineItemSchema>;

// ============================================================================
// STATUS HISTORY
// ============================================================================

export const statusHistoryEntrySchema = z.object({
  from: z.string(),
  to: z.string(),
  changedAt: z.string(),
  changedBy: z.string(),
  reason: z.string().optional(),
});

export type StatusHistoryEntry = z.infer<typeof statusHistoryEntrySchema>;

/**
 * FIN-5.5 — one lowering of an issued charge. `source` says what lowered it:
 * a charge adjustment, a refund with adjustment (FIN-5.7) or an applied
 * credit note (FIN-5.11); `refId` names that refund or credit note.
 */
export const invoiceAdjustmentSourceEnum = z.enum(['charge_adjustment', 'refund', 'credit_note']);
export type InvoiceAdjustmentSource = z.infer<typeof invoiceAdjustmentSourceEnum>;

export const invoiceAdjustmentSchema = z.object({
  id: z.string(),
  amount: z.number(),
  reason: z.string(),
  source: invoiceAdjustmentSourceEnum,
  refId: z.string().optional(),
  createdAt: z.string(),
  createdBy: z.string(),
});

export type InvoiceAdjustment = z.infer<typeof invoiceAdjustmentSchema>;

// ============================================================================
// RESPONSE
// ============================================================================

export const invoiceResponseSchema = z.object({
  id: uuidSchema,
  invoiceNumber: z.string(),
  studentAccountId: uuidSchema,
  studentId: uuidSchema,
  studentName: z.string(),
  schoolId: uuidSchema,
  schoolName: z.string(),
  academicYear: z.string(),
  academicYearId: z.string().optional(),
  billingPeriod: z.string().optional(),
  /** The dates `billingPeriod` covers, `YYYY-MM-DD..YYYY-MM-DD`, to name it in the reader's calendar. Absent on older bills. */
  billingPeriodRange: z.string().optional(),
  lineItems: z.array(invoiceLineItemSchema),
  subtotal: z.number(),
  taxTotal: z.number(),
  discountTotal: z.number(),
  grandTotal: z.number(),
  amountPaid: z.number(),
  /**
   * FIN-5.4 — what the charge was lowered by after issue (charge
   * adjustments, refunds with adjustment, applied credit notes).
   * `amountDue = max(0, grandTotal − amountPaid − amountCredited)`.
   */
  amountCredited: z.number().optional(),
  amountDue: z.number(),
  currency: currencyEnum,
  dueDate: z.string(),
  issuedDate: z.string(),
  status: invoiceStatusEnum,
  notes: z.string().optional(),
  taxSummary: z.array(taxSummaryItemSchema).optional(),
  enrollmentId: uuidSchema.optional(),
  /**
   * Sprint A.1 — snapshot grade level at issue time. Populated from
   * `dto.gradeLevel` (admin override) → `studentInfo.gradeLevel`
   * (default). Survives student promotion so historical accounting
   * filtering stays stable.
   *
   * Undefined when the snapshot resolution failed; consumers can
   * inspect `gradeLevelResolutionStatus` to distinguish "snapshot
   * tried and student had no grade" from "pre-A.1 row with no
   * snapshot attempt."
   */
  gradeLevel: z.string().optional(),
  /**
   * Sprint A.1 — companion to `gradeLevel`.
   *   - `'resolved'`   — gradeLevel snapshot succeeded (dto OR studentInfo)
   *   - `'unresolved'` — both sources empty; gradeLevel undefined; row
   *                      surfaces in the upcoming "Unknown" filter
   *                      bucket (Sprint B.1)
   *   - undefined      — pre-A.1 row; not yet backfilled
   */
  gradeLevelResolutionStatus: z.enum(['resolved', 'unresolved']).optional(),
  /**
   * EPIC-FB FB-3.2 (PR-CA CA.0.2 convention) — how this invoice was priced.
   *   - `'catalog'`   — standard fee-structure pricing
   *   - `'agreement'` — one or more lines priced by a BillingAgreement
   *   - undefined     — pre-agreement row (back-compat; treat as catalog)
   */
  feeOverrideMode: z.enum(['catalog', 'agreement']).optional(),
  /**
   * EPIC-FB FB-3.2 — the BillingAgreement that priced this invoice,
   * snapshotted at generation time (never re-resolved; a later void/
   * supersede of the agreement doesn't orphan the invoice's provenance).
   */
  agreementId: uuidSchema.optional(),
  /** EPIC-FB FB-3.2 — companion to `agreementId`; the agreement version applied. */
  agreementVersion: z.number().int().optional(),
  /** FIN-AG.9 — the pricing agreement's terms version (chain position: 1 at activation, +1 per financial re-version). */
  agreementTermsVersion: z.number().int().min(1).optional(),
  /** FIN-AG.9 — sha256 (hex) of the agreement's financial terms as priced. */
  agreementTermsHash: z.string().optional(),
  /** FIN-AG.9 — who approved those terms (activation or re-version), and when. */
  agreementApprovedBy: z.string().optional(),
  agreementApprovedAt: z.string().optional(),
  /**
   * What the student's account owed immediately before this invoice was
   * issued: earlier unpaid invoices plus any remaining previous (opening)
   * balance. A snapshot printed on the invoice so the family sees one total;
   * it is NOT part of `grandTotal` or `amountDue` and posts nothing to the
   * ledger. Absent when nothing was owed, when the invoice was issued before
   * this existed, or when the operator turned it off.
   */
  balanceBroughtForward: z.number().positive().optional(),
  /** When `balanceBroughtForward` was read (the moment of issue). */
  balanceBroughtForwardAsOf: z.string().optional(),
  /**
   * EPIC-FB FB-0.1 — derived read-side flag, NEVER stored. Computed at
   * mapper/list time as `dueDate < today && status ∉ {paid, cancelled,
   * written_off}`, so a past-due `partially_paid` invoice surfaces as
   * overdue WITHOUT the sweep erasing the partial-payment signal from
   * `status` (the sweep is restricted to `issued → overdue`). Sparse:
   * absent on rows serialized before the flag existed.
   */
  isOverdue: z.boolean().optional(),
  statusHistory: z.array(statusHistoryEntrySchema).optional(),
  /** FIN-5.5 — every lowering of the charge, oldest first. Absent when none. */
  adjustments: z.array(invoiceAdjustmentSchema).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type Invoice = z.infer<typeof invoiceResponseSchema>;

// ============================================================================
// GENERATE (CREATE)
// ============================================================================

/**
 * Sprint C Phase 1 — operator-supplied ad-hoc line items appended to every
 * invoice in addition to the fee-structure lines. Capped to keep DDB rows
 * bounded + the operator UI scannable. Both per-student `generate` and
 * `bulkGenerate` accept this — service applies it identically.
 */
/**
 * The revenue types an ad-hoc invoice line may declare.
 *
 * `'custom'` is excluded deliberately: it is the value the service used to
 * stamp on every ad-hoc line, and it classifies nothing. An operator adding a
 * one-off charge must say what kind of revenue it is.
 *
 * There is no `'arrears'` member, and there must never be one. An invoice line
 * credits REVENUE and debits receivables; arrears already sit in receivables
 * from the invoice that raised them. Billing them again credits revenue a
 * second time for the same economic event — it overstates the school's income
 * for the period, not merely the amount owed. A previous balance is reported
 * on a statement of account (`GET …/student-accounts/{id}/statement`), which
 * restates without charging.
 */
export const adHocFeeTypeEnum = feeTypeEnum.exclude(['custom']);

export type AdHocFeeType = z.infer<typeof adHocFeeTypeEnum>;

export const customLineItemSchema = z.object({
  name: z.string().min(1).max(120),
  amount: moneyAmount({ allowZero: true }),
  /**
   * Required. Free text plus an arbitrary amount is how a receivable gets
   * billed as revenue; forcing a declared type makes the illegitimate line
   * inexpressible in the contract rather than merely discouraged.
   */
  feeType: adHocFeeTypeEnum,
});

export type CustomLineItem = z.infer<typeof customLineItemSchema>;

/** The amount for each fee with no set price on the bill (on a bulk run, the same for every student). */
export const feeAmountsSchema = z.array(z.object({ feeStructureId: uuidSchema, amount: moneyAmount() }))
  .max(20)
  .refine((items) => new Set(items.map((i) => i.feeStructureId)).size === items.length, 'Each fee can be given one amount')
  .optional();

/**
 * A bill names a fee, or is charge-only. A charge-only bill needs a billing
 * period: it is what stops the same charge being billed twice.
 */
function billsSomething(data: { feeStructureIds: string[]; customLineItems?: unknown[]; billingPeriod?: string }): boolean {
  return data.feeStructureIds.length > 0 || (!!data.customLineItems?.length && !!data.billingPeriod?.trim());
}
const BILLS_SOMETHING = {
  message: 'Name at least one fee structure, or send customLineItems with a billingPeriod.',
  path: ['feeStructureIds'],
};

export const generateInvoiceSchema = z.object({
  studentId: uuidSchema,
  academicYear: z.string().min(1).max(20),
  billingPeriod: z.string().max(50).optional(),
  /** Empty for a charge-only bill: see `billsSomething`. */
  feeStructureIds: z.array(uuidSchema),
  /** Omit to take it from the fees' `dueDateRule` (400 `DUE_DATE_REQUIRED` when none has one). */
  dueDate: dateSchema.optional(),
  notes: z.string().max(500).optional(),
  discounts: z.array(z.object({
    feeStructureId: uuidSchema,
    amount: moneyAmount(),
    reason: z.string().max(200).optional(),
  })).optional(),
  autoIssue: z.boolean().optional(),
  issuedDate: dateSchema.optional(),
  enrollmentId: z.string().optional(),
  gradeLevel: z.string().optional(),
  customLineItems: z.array(customLineItemSchema).max(10).optional(),
  /**
   * Whether the issued invoice states the balance brought forward. Defaults
   * to true; send false to print this invoice's charges only.
   */
  includeBalanceBroughtForward: z.boolean().optional(),
  feeAmounts: feeAmountsSchema,
}).refine(billsSomething, BILLS_SOMETHING);

export type GenerateInvoiceDto = z.infer<typeof generateInvoiceSchema>;

// ============================================================================
// BULK GENERATE
// ============================================================================

// Bulk Ops Sprint C — three operator-facing modes, ONE z.object schema:
//   - selectionMode 'students' → flat studentIds[]. Existing "By Student".
//   - selectionMode 'grades'   → gradeLevels[] (or ['ALL']) → server-side
//                                 resolution to studentIds via the academics
//                                 API (C.3 helper). New "By Grade" tab.
//   - selectionMode omitted    → legacy flat studentIds[] shape. Service
//                                 normalises to selectionMode='students'.
//
// Why a single z.object + .refine() instead of a 3-way z.union (the original
// C.1 shape): `nestjs-zod`'s `createZodDto()` requires a base type with
// statically known members (TS2509 on union shapes). The .refine() preserves
// the cross-field validation semantics — invalid combos still reject with a
// clear message — without giving up the validation pipe.
const bulkBaseFields = {
  academicYear: z.string().min(1).max(20),
  billingPeriod: z.string().max(50).optional(),
  /** Empty for a charge-only run: see `billsSomething`. */
  feeStructureIds: z.array(uuidSchema),
  /** Omit to take it from the fees' `dueDateRule` (400 `DUE_DATE_REQUIRED` when none has one). */
  dueDate: dateSchema.optional(),
  notes: z.string().max(500).optional(),
  /**
   * Sprint C Phase 1 — ad-hoc line items added to EVERY generated invoice
   * in this batch (e.g., "Annual picnic — voluntary"). Capped at 10 per
   * batch; each amount ≥ 0; service rejects via Zod.
   */
  customLineItems: z.array(customLineItemSchema).max(10).optional(),
  /**
   * Sprint C Phase 1 — when true, the bulk worker drops any student whose
   * computed invoice total is exactly 0 (e.g., full-discount edge cases).
   * Skip is counted in the response's `skipped` total (alongside duplicates)
   * so operators see a single skip number.
   */
  skipZeroTotal: z.boolean().optional(),
  /**
   * Whether the issued invoice states the balance brought forward. Defaults
   * to true; send false to print this invoice's charges only.
   */
  includeBalanceBroughtForward: z.boolean().optional(),
  feeAmounts: feeAmountsSchema,
};

export const bulkGenerateInvoiceSchema = z.object({
  selectionMode: z.enum(['students', 'grades']).optional(),
  studentIds: z.array(uuidSchema).max(5000).optional(),
  /**
   * Either canonical grade codes (e.g. ['4','5']) or the single literal
   * `['ALL']` meaning "every grade level enabled at this school". Resolved
   * at the service boundary (Sprint C.3). Required when selectionMode='grades'.
   */
  gradeLevels: z.array(z.string().min(1).max(20)).optional(),
  ...bulkBaseFields,
}).refine(
  data => {
    if (data.selectionMode === 'grades') {
      return Array.isArray(data.gradeLevels) && data.gradeLevels.length >= 1;
    }
    // 'students' OR legacy (no selectionMode) — studentIds required + non-empty.
    return Array.isArray(data.studentIds) && data.studentIds.length >= 1;
  },
  {
    message:
      "selectionMode='students' (or omitted) requires non-empty studentIds[]; " +
      "selectionMode='grades' requires non-empty gradeLevels[].",
    path: ['selectionMode'],
  },
).refine(billsSomething, BILLS_SOMETHING);

export type BulkGenerateInvoiceDto = z.infer<typeof bulkGenerateInvoiceSchema>;

// ============================================================================
// BULK PDF EXPORT (Sprint F.4)
// ============================================================================

/**
 * Sprint F.4 — `POST /finance/schools/:schoolId/invoices/bulk-pdf-export`
 *
 * Operator-supplied invoice IDs to bundle into a ZIP (or merged PDF in
 * H.3). Worker dispatched via `setImmediate`; controller returns 202 +
 * jobId immediately. Cap (MVP.4 `BULK_EXPORT_CAPS.zip = 2000`) is
 * enforced at the controller boundary as `PayloadTooLargeException`.
 *
 * Format gating:
 *   - `'zip'`         — F.4 (this PR). Supported.
 *   - `'merged_pdf'`  — H.3 (future). Controller returns 501 until then.
 *
 * Dedup: invoiceIds[] is deduped at the schema boundary so the frontend's
 * "select-all" + "row-checkbox" combo can't accidentally pass dups
 * (which would otherwise be wasted render slots).
 *
 * Required `Idempotency-Key` header (Sprint 0.2) is enforced by the
 * `@Idempotent()` interceptor — not by the schema.
 */
/**
 * F.4 PR #360 P2 review fix-up — DELIBERATELY no `.max(2000)` cap.
 *
 * The size cap (`BULK_EXPORT_CAPS.zip = 2000`) is enforced by the
 * controller as `PayloadTooLargeException` with the operator-friendly
 * envelope `{code: 'PAYLOAD_TOO_LARGE', limit, requested}`. If the
 * schema ALSO `.max(2000)`'d, Zod would reject first → Nest would
 * surface its generic 400 ValidationError envelope and the operator
 * would never see the friendly 413 body. The reviewer caught this.
 *
 * Defense-in-depth against absurd inputs (millions of IDs) is handled
 * upstream by Express's body-parser limit (default 100KB JSON, ~3000
 * UUIDs worth) before requests ever reach Zod. The schema's job is
 * shape validation (each id is a UUID), not size enforcement.
 */
export const bulkPdfExportSchema = z.object({
  invoiceIds: z
    .array(uuidSchema)
    .min(1, 'invoiceIds must contain at least 1 invoice')
    .transform((arr) => Array.from(new Set(arr))),
  format: z.enum(['zip', 'merged_pdf']),
});

export type BulkPdfExportDto = z.infer<typeof bulkPdfExportSchema>;

// ============================================================================
// UPDATE
// ============================================================================

export const updateInvoiceSchema = z.object({
  status: invoiceStatusEnum.optional(),
  /**
   * FIN-5.2 — why the status changed (cancel, write-off). Stored in the
   * status-history entry and the audit row; `notes` is left alone.
   */
  reason: z.string().trim().min(1).max(500).optional(),
  notes: z.string().max(500).optional(),
  dueDate: dateSchema.optional(),
  discounts: z.array(z.object({
    lineItemId: uuidSchema,
    amount: moneyAmount(),
    reason: z.string().max(200).optional(),
  })).optional(),
});

export type UpdateInvoiceDto = z.infer<typeof updateInvoiceSchema>;

/**
 * FIN-5.5 — lower an issued charge by `amount` (at most what is still due).
 * The key makes a retry post once; the same key with another amount or
 * reason is refused.
 */
export const createChargeAdjustmentSchema = z.object({
  amount: moneyAmount(),
  reason: z.string().trim().min(1).max(500),
  idempotencyKey: uuidSchema,
});

export type CreateChargeAdjustmentDto = z.infer<typeof createChargeAdjustmentSchema>;

// ============================================================================
// FILTER
// ============================================================================

export const invoiceFilterSchema = z.object({
  status: z.union([invoiceStatusEnum, z.array(invoiceStatusEnum)]).optional(),
  studentId: uuidSchema.optional(),
  academicYear: z.string().optional(),
  dueDateFrom: dateSchema.optional(),
  dueDateTo: dateSchema.optional(),
  searchTerm: z.string().max(100).optional(),
});

export type InvoiceFilterDto = z.infer<typeof invoiceFilterSchema>;

// ============================================================================
// TOTALS (GET /finance/schools/:schoolId/invoices/totals)
// ============================================================================

export const invoiceTotalsMonthByEnum = z.enum(['due', 'issued']);
export type InvoiceTotalsMonthBy = z.infer<typeof invoiceTotalsMonthByEnum>;

const invoiceStatusList = z.string().refine(
  (value) => value.split(',').map((s) => s.trim()).filter(Boolean)
    .every((s) => invoiceStatusEnum.safeParse(s).success),
  'Each status must be an invoice status',
);

/**
 * Query of `GET …/invoices/totals`: the invoice list's filters, plus
 * `monthBy` (default `due`). The list (`GET …/invoices`) takes the same
 * `status` list and date bounds.
 *
 * - `status`: one status or a comma list (`issued,partially_paid,overdue`).
 *   `overdue` also matches `partially_paid` invoices past their due date.
 * - `dueFrom`/`dueTo`, `issuedFrom`/`issuedTo`: inclusive AD dates on the
 *   invoice's `dueDate` / `issuedDate`. A bad date is a 400 `INVALID_DATE`; a
 *   `from` after its `to`, 400 `INVALID_DATE_RANGE`.
 */
export const invoiceTotalsQuerySchema = z.object({
  status: invoiceStatusList.optional(),
  studentId: uuidSchema.optional(),
  academicYear: z.string().optional(),
  gradeLevel: z.string().optional(),
  billingSource: z.enum(['agreement', 'standard']).optional(),
  invoiceNumber: z.string().optional(),
  search: z.string().optional(),
  agreementChainId: z.string().optional(),
  dueFrom: dateSchema.optional(),
  dueTo: dateSchema.optional(),
  issuedFrom: dateSchema.optional(),
  issuedTo: dateSchema.optional(),
  monthBy: invoiceTotalsMonthByEnum.optional(),
});

export type InvoiceTotalsQuery = z.infer<typeof invoiceTotalsQuerySchema>;

/**
 * - `billed`: Σ `grandTotal`, whatever the status.
 * - `collected`: Σ `amountPaid`.
 * - `owed`: Σ `amountDue` of open invoices (issued, partially_paid,
 *   overdue) only; a draft, paid, cancelled or written-off invoice owes 0.
 */
export const invoiceTotalsFigureSchema = z.object({
  count: z.number().int(),
  billed: z.number(),
  collected: z.number(),
  owed: z.number(),
});

export type InvoiceTotalsFigure = z.infer<typeof invoiceTotalsFigureSchema>;

/**
 * Totals of every invoice the list returns for the same filters.
 *
 * - `byStatus`: by stored status, one row per status (zeros included), so the
 *   rows never overlap and add up to `count`. A past-due `partially_paid`
 *   invoice is under `partially_paid` here, although `status=overdue` lists it.
 * - `open`: issued + partially_paid + overdue.
 * - `late`: open invoices due before `asOf` (the school's today), as the
 *   dashboard's aging report counts them.
 * - `byMonth`: by due month (`monthBy=due`) or issue month (`monthBy=issued`)
 *   in the school's calendar: `month` is `YYYY-MM` in that calendar,
 *   `startDate`/`endDate` its first and last AD days. An invoice the calendar
 *   cannot place is left out.
 * - `byPeriod`: non-cancelled invoices by billing period (normalized label)
 *   and grade. `invoices` counts drafts too; `drafts` is how many of them are
 *   still drafts. Invoices with no billing period are left out.
 * - `truncated`: the read stopped at its budget, so every figure is partial.
 */
export const invoiceTotalsResponseSchema = invoiceTotalsFigureSchema.extend({
  schoolId: z.string(),
  asOf: dateSchema,
  calendarSystem: z.enum(['bikram_sambat', 'gregorian']),
  monthBy: invoiceTotalsMonthByEnum,
  byStatus: z.array(invoiceTotalsFigureSchema.extend({ status: invoiceStatusEnum })),
  open: invoiceTotalsFigureSchema,
  late: invoiceTotalsFigureSchema,
  byMonth: z.array(invoiceTotalsFigureSchema.extend({
    month: z.string().regex(/^\d{4}-\d{2}$/),
    startDate: dateSchema,
    endDate: dateSchema,
  })),
  byPeriod: z.array(z.object({
    billingPeriodKey: z.string(),
    gradeLevel: z.string().optional(),
    invoices: z.number().int(),
    students: z.number().int(),
    drafts: z.number().int(),
  })),
  truncated: z.boolean(),
});

export type InvoiceTotalsResponse = z.infer<typeof invoiceTotalsResponseSchema>;

/** #1506 — `GET …/invoices/due?from=&to=`: open money by due date (school days). */
export const invoicesDueResponseSchema = z.object({
  schoolId: z.string(),
  from: dateSchema,
  to: dateSchema,
  asOf: dateSchema,
  items: z.array(z.object({
    dueDate: dateSchema,
    openAmount: z.number(),
    invoiceCount: z.number().int(),
    studentCount: z.number().int(),
  })),
  totalOpen: z.number(),
  truncated: z.boolean(),
});

export type InvoicesDueResponse = z.infer<typeof invoicesDueResponseSchema>;
