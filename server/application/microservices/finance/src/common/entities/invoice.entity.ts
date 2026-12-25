/**
 * Invoice Entity
 *
 * Represents a bill sent to a student/parent.
 * Lifecycle: draft → issued → partially_paid → paid → overdue → cancelled → written_off
 *
 * PK: tenantId
 * SK: INVOICE#{schoolId}#{invoiceId}
 * GSI1PK: TENANT#{tid}#SCHOOL#{schoolId}
 * GSI1SK: INVOICE#{status}#{dueDate}
 * GSI2PK: TENANT#{tid}#STUDENT#{studentId}
 * GSI2SK: INVOICE#{issuedDate}
 * GSI3PK: TENANT#{tid}#SCHOOL#{schoolId}
 * GSI3SK: INVNUM#{invoiceNumber}
 */

import { v4 as uuid } from 'uuid';
import { normaliseBillingPeriod } from '../utils/billing-period';
import { BaseEntity, EntityKeyBuilder, GSIKeyBuilder } from './base.entity';
import { PAYMENT_IDEMPOTENCY_TTL_HOURS } from './payment.entity';
import type { InvoiceAdjustment, InvoiceStatus } from '@aibrains/shared-types';

export interface InvoiceLineItemData {
  id: string;
  feeStructureId: string;
  feeStructureVersion?: number;
  description: string;
  amount: number;
  quantity: number;
  discount: number;
  discountReason?: string;
  /** The part of `discount` that pro-rates a mid-term joiner (FIN-2.3). */
  proRateDiscount?: number;
  taxRate: number;
  taxType?: string;
  taxAmount: number;
  total: number;
  feeType?: string;
  /**
   * Sprint C Phase 1 — true when this line came from operator-supplied
   * ad-hoc input (wizard Step 2 "Custom line items"). `feeStructureId` is
   * a synthetic UUID that resolves to nothing. Consumers use this flag to
   * skip fee-structure-name lookups and render `description` verbatim.
   */
  isCustom?: boolean;
  /**
   * EPIC-FB FB-3.2 — agreement provenance, snapshotted at generation time.
   * Present only on lines priced by a BillingAgreement (the line REPLACES
   * the suppressed standard fee structures; `feeStructureId` is a
   * synthetic non-resolvable UUID, same convention as custom lines). A
   * later supersede/cancel of the agreement never orphans this snapshot.
   */
  agreementId?: string;
  /** EPIC-FB FB-3.2 — companion to `agreementId`; pins the agreement version. */
  agreementVersion?: number;
  /**
   * EPIC-FB FB-3.2 — the standard fee structures this agreement line
   * suppressed (feeType ∈ the agreement's coveredFeeTypes). Feeds the
   * invoice "why" trace (FB-5.4).
   */
  suppressedFeeStructureIds?: string[];
  /**
   * EPIC-FB FB-5.2 (reserved) — the DiscountRule that produced an
   * auto-applied discount on this line. Absent on manual discounts
   * (those carry `discountReason` only). Not written by any FB-3 path.
   */
  discountRuleId?: string;
}

export interface CounterDiscountEntry {
  paymentId: string;
  lineItemId: string;
  /** Added to the line's `discount` (before tax). */
  discount: number;
  /** Change to the line's `taxAmount` (0 or negative). */
  tax: number;
  /** Change to the line's `total` (negative): what came off the invoice. */
  total: number;
  reason: string;
  grantedBy: string;
  at: string;
  /**
   * `grandTotal − Σ line totals` the invoice already carried, when not 0.
   * Discounts move both together, so reconcile allows for it.
   */
  headerDrift?: number;
  /** The invoice's status when the discount was given; a void of a discount-only entry restores `overdue`. */
  statusBefore?: string;
}

export interface TaxSummaryItem {
  taxType: string;
  taxableAmount: number;
  taxRate: number;
  taxAmount: number;
}

export interface StatusHistoryEntry {
  from: string;
  to: string;
  changedAt: string;
  changedBy: string;
  reason?: string;
}

export interface InvoiceEntity extends BaseEntity {
  entityType: 'INVOICE';
  /** The last online payment started for this bill; a new start must have seen it. */
  onlinePaymentId?: string;
  invoiceId: string;
  invoiceNumber: string;
  studentAccountId: string;
  studentId: string;
  studentName: string;
  schoolId: string;
  schoolName: string;
  academicYear: string;
  /** The year's id: its identity, where `academicYear` is its name when billed. Absent on older rows. */
  academicYearId?: string;
  billingPeriod?: string;
  /** `normaliseBillingPeriod(billingPeriod)`: what the duplicate guard compares. */
  billingPeriodKey?: string;
  /** The days the period covers ("YYYY-MM-DD..YYYY-MM-DD"), when the label names a month, quarter or term of the year: what period claims are keyed on. */
  billingPeriodRange?: string;
  /** The INVOICE_PERIOD claim rows written with this invoice; released when it is cancelled or written off. */
  periodClaimKeys?: string[];
  /** FIN-AG.5 — the AGREEMENT_TERM_LOCK rows written with this invoice; absent = the legacy chain-wide key only. */
  agreementLockKeys?: string[];
  lineItems: InvoiceLineItemData[];
  subtotal: number;
  taxTotal: number;
  discountTotal: number;
  grandTotal: number;
  amountPaid: number;
  /**
   * FIN-5.4 — what the charge was lowered by after issue. Absent on rows
   * written before it existed; read as 0 (`invoiceAmountCredited`).
   */
  amountCredited?: number;
  amountDue: number;
  /**
   * ISO-4217 currency code, sourced from `WorkspaceSettings.regional.defaultCurrency`.
   * Sprint C2.T1 closed the prior `'NPR'` default — `createInvoiceEntity` now
   * requires the caller to pass `currency` explicitly, and the service call
   * sites resolve it via `TenantSettingsService.getCurrency(context)`.
   */
  currency: string;
  dueDate: string;
  /** The billing date chosen when the invoice was created; a draft carries it too. */
  issuedDate: string;
  /**
   * FIN-8.14: the school's day (tenant timezone) the invoice was issued,
   * the same as the date of its ledger debit. Written by issuing; absent on
   * drafts and on invoices issued before FIN-8.14, which keep `issuedDate`.
   */
  postedDate?: string;
  status: InvoiceStatus;
  notes?: string;
  taxSummary?: TaxSummaryItem[];

  // MVP fields — enrollment traceability & audit
  enrollmentId?: string;
  /**
   * Sprint A.1 — snapshot grade level at issue time.
   *
   * Populated by `InvoicesService.generate()` from one of:
   *   1. `dto.gradeLevel` (admin override path — wins if supplied)
   *   2. `studentInfo.gradeLevel` (default — captured from the student's
   *      current grade at the moment of invoice creation; survives
   *      promotion so historical filtering stays stable for accounting)
   *
   * Snapshot semantics: written once on `generate()`, NEVER updated when
   * the student promotes. The pair `gradeLevelResolutionStatus` records
   * whether resolution succeeded so the listing UI can surface
   * unresolved rows in a separate "Unknown" bucket (Sprint B.1+).
   */
  gradeLevel?: string;
  /**
   * Sprint A.1 — companion to `gradeLevel`.
   *
   *   - `'resolved'`   — gradeLevel snapshot succeeded (dto or studentInfo)
   *   - `'unresolved'` — both sources empty; gradeLevel undefined; row
   *                      is sparse on the upcoming GSI14 (Sprint A.3)
   *                      and visible only via the "Unknown" UI bucket
   *
   * Older rows (pre-A.1) carry neither field; the backfill script in
   * Sprint A.5 fills both in lockstep.
   */
  gradeLevelResolutionStatus?: 'resolved' | 'unresolved';
  /**
   * Stored only as `false`: the operator asked for this invoice to state its
   * own charges only. Chosen at generate, read at issue.
   */
  includeBalanceBroughtForward?: false;
  /**
   * The account balance read immediately before this invoice's debit posted,
   * written by the issuing transaction. A printed snapshot: never part of
   * the totals, never a ledger entry.
   */
  balanceBroughtForward?: number;
  balanceBroughtForwardAsOf?: string;
  /**
   * EPIC-FB FB-3.2 (PR-CA convention) — how this invoice was priced.
   * `'agreement'` when one or more lines were priced by a BillingAgreement.
   * The standard path NEVER stamps `'catalog'` — absence IS catalog
   * (back-compat: pre-agreement rows carry nothing; the golden spec pins
   * that no-agreement output stays byte-identical).
   */
  feeOverrideMode?: 'catalog' | 'agreement';
  /**
   * EPIC-FB FB-3.2 — the BillingAgreement that priced this invoice,
   * snapshotted at generation time (never re-resolved).
   */
  agreementId?: string;
  /** EPIC-FB FB-3.2 — companion to `agreementId`; the agreement version applied. */
  agreementVersion?: number;
  /** FIN-AG.9 — the pricing agreement's terms version (chain position), hash and approval, pinned at generation. */
  agreementTermsVersion?: number;
  agreementTermsHash?: string;
  agreementApprovedBy?: string;
  agreementApprovedAt?: string;
  /**
   * Round-3 fix A (review F4 residual) — the agreement version CHAIN that
   * priced this invoice: `versionParentId || agreementId` of the RESOLVED
   * agreement at generation time. FB-3.6 versioning mints a NEW
   * agreementId per version, so a guard keyed on `agreementId` alone lets
   * a v1-priced live invoice coexist with a v2-priced invoice in the same
   * term; the per-term duplicate-billing guard keys on this chain id
   * instead (agreementId equality kept as belt-and-braces OR).
   *
   * INTERNAL guard concern only — deliberately NOT in the response
   * schema/mapper (P1d spirit: carries no operator-facing information the
   * header agreementId doesn't). Nothing is deployed anywhere, so no
   * legacy agreement-priced rows lacking this field exist.
   */
  agreementChainId?: string;
  statusHistory?: StatusHistoryEntry[];
  /** FIN-5.5 — every lowering of the charge, oldest first; Σ amount = `amountCredited`. */
  adjustments?: InvoiceAdjustment[];
  /**
   * #1484 — fee-line discounts given while a payment was taken, oldest
   * first. Each records what it changed on its line, so voiding the payment
   * takes exactly that back off.
   */
  counterDiscounts?: CounterDiscountEntry[];

  // GSI keys
  gsi1pk: string;
  gsi1sk: string;
  gsi2pk: string;
  gsi2sk: string;
  gsi3pk: string;
  gsi3sk: string;
  /**
   * Sprint A.3 — GSI14 sparse keys for school + gradeLevel scope.
   * Set only when `gradeLevel` is truthy (resolved snapshot path); if
   * gradeLevel is undefined the keys stay absent and the row is
   * invisible to GSI14 queries. The "Unknown" UI bucket reads these
   * absent rows via a separate `gradeLevelResolutionStatus`
   * post-filter (Sprint B.1).
   */
  gsi14pk?: string;
  gsi14sk?: string;
}

export function createInvoiceEntity(
  tenantId: string,
  schoolId: string,
  data: {
    invoiceNumber: string;
    studentAccountId: string;
    studentId: string;
    studentName: string;
    schoolName: string;
    academicYear: string;
    academicYearId?: string;
    billingPeriod?: string;
    billingPeriodRange?: string;
    lineItems: InvoiceLineItemData[];
    subtotal: number;
    taxTotal: number;
    discountTotal: number;
    grandTotal: number;
    dueDate: string;
    issuedDate: string;
    status: InvoiceStatus;
    notes?: string;
    taxSummary?: TaxSummaryItem[];
    enrollmentId?: string;
    gradeLevel?: string;
    gradeLevelResolutionStatus?: 'resolved' | 'unresolved';
    includeBalanceBroughtForward?: boolean;
    feeOverrideMode?: 'catalog' | 'agreement';
    agreementId?: string;
    agreementVersion?: number;
    agreementChainId?: string;
    agreementTermsVersion?: number;
    agreementTermsHash?: string;
    agreementApprovedBy?: string;
    agreementApprovedAt?: string;
    statusHistory?: StatusHistoryEntry[];
    currency: string;
  },
  userId: string,
): InvoiceEntity {
  const invoiceId = uuid();
  const now = new Date().toISOString();

  return {
    tenantId,
    entityKey: EntityKeyBuilder.invoice(schoolId, invoiceId),
    entityType: 'INVOICE',
    invoiceId,
    invoiceNumber: data.invoiceNumber,
    studentAccountId: data.studentAccountId,
    studentId: data.studentId,
    studentName: data.studentName,
    schoolId,
    schoolName: data.schoolName,
    academicYear: data.academicYear,
    ...(data.academicYearId ? { academicYearId: data.academicYearId } : {}),
    billingPeriod: data.billingPeriod,
    ...(data.billingPeriod && normaliseBillingPeriod(data.billingPeriod) ? { billingPeriodKey: normaliseBillingPeriod(data.billingPeriod) } : {}),
    ...(data.billingPeriodRange ? { billingPeriodRange: data.billingPeriodRange } : {}),
    lineItems: data.lineItems,
    subtotal: data.subtotal,
    taxTotal: data.taxTotal,
    discountTotal: data.discountTotal,
    grandTotal: data.grandTotal,
    amountPaid: 0,
    amountDue: data.grandTotal,
    currency: data.currency,
    dueDate: data.dueDate,
    issuedDate: data.issuedDate,
    status: data.status,
    notes: data.notes,
    taxSummary: data.taxSummary,
    enrollmentId: data.enrollmentId,
    gradeLevel: data.gradeLevel,
    gradeLevelResolutionStatus: data.gradeLevelResolutionStatus,
    ...(data.includeBalanceBroughtForward === false
      ? { includeBalanceBroughtForward: false as const }
      : {}),
    // EPIC-FB FB-3.2 — conditional spread (mirror of gsi14 below) so the
    // no-agreement entity carries not even undefined-valued keys; the
    // golden spec pins byte-identical standard output.
    ...(data.feeOverrideMode
      ? {
          feeOverrideMode: data.feeOverrideMode,
          agreementId: data.agreementId,
          agreementVersion: data.agreementVersion,
          agreementChainId: data.agreementChainId,
          ...(data.agreementTermsVersion !== undefined ? { agreementTermsVersion: data.agreementTermsVersion } : {}),
          ...(data.agreementTermsHash ? { agreementTermsHash: data.agreementTermsHash } : {}),
          ...(data.agreementApprovedBy ? { agreementApprovedBy: data.agreementApprovedBy } : {}),
          ...(data.agreementApprovedAt ? { agreementApprovedAt: data.agreementApprovedAt } : {}),
        }
      : {}),
    statusHistory: data.statusHistory ?? [],

    gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId),
    gsi1sk: GSIKeyBuilder.entitySort('INVOICE', `${data.status}#${data.dueDate}`),
    gsi2pk: GSIKeyBuilder.studentScope(tenantId, data.studentId),
    gsi2sk: `INVOICE#${data.issuedDate}`,
    gsi3pk: GSIKeyBuilder.invoiceLookup(tenantId, schoolId),
    gsi3sk: GSIKeyBuilder.invoiceNumber(data.invoiceNumber),
    // Sprint A.3 — sparse GSI14 (school + grade scope). Keys only set
    // when gradeLevel is truthy; rows with undefined gradeLevel are
    // invisible to GSI14 by design.
    ...(data.gradeLevel
      ? {
          gsi14pk: GSIKeyBuilder.schoolGradeScope(tenantId, schoolId, data.gradeLevel),
          gsi14sk: GSIKeyBuilder.entitySort('INVOICE', data.issuedDate),
        }
      : {}),

    createdAt: now,
    createdBy: userId,
    updatedAt: now,
    updatedBy: userId,
    version: 1,
  };
}

/**
 * FIN-5.5 — idempotency sentinel for a charge adjustment or a credit-note
 * apply, Put last in its own transaction under attribute_not_exists, so a
 * retry posts once. `ttl` in epoch seconds.
 */
export interface AdjustmentIdempotencySentinel {
  tenantId: string;
  entityKey: string;
  entityType: 'ADJUSTMENT_IDEMPOTENCY';
  schoolId: string;
  idempotencyKey: string;
  invoiceId: string;
  adjustmentId: string;
  /** Set when a credit-note apply wrote the sentinel. */
  creditNoteId?: string;
  /** sha256 of invoiceId, amount and reason (an apply: creditNoteId, invoiceId and amount). */
  requestHash: string;
  createdAt: string;
  createdBy: string;
  ttl: number;
}

export function createAdjustmentIdempotencySentinel(
  tenantId: string,
  schoolId: string,
  data: {
    idempotencyKey: string;
    invoiceId: string;
    adjustmentId: string;
    requestHash: string;
    userId: string;
    creditNoteId?: string;
  },
): AdjustmentIdempotencySentinel {
  const now = new Date();
  return {
    tenantId,
    entityKey: EntityKeyBuilder.adjustmentIdempotency(schoolId, data.idempotencyKey),
    entityType: 'ADJUSTMENT_IDEMPOTENCY',
    schoolId,
    idempotencyKey: data.idempotencyKey,
    invoiceId: data.invoiceId,
    adjustmentId: data.adjustmentId,
    ...(data.creditNoteId ? { creditNoteId: data.creditNoteId } : {}),
    requestHash: data.requestHash,
    createdAt: now.toISOString(),
    createdBy: data.userId,
    ttl: Math.floor(now.getTime() / 1000) + PAYMENT_IDEMPOTENCY_TTL_HOURS * 3600,
  };
}
