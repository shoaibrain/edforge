/**
 * Billing Agreement Schemas — EPIC-FB Sprint FB-2.1
 *
 * A BillingAgreement records a negotiated deal ("the Adhikari family pays
 * NPR 40,000 total for three children") that REPLACES the standard fee
 * structures for the covered feeTypes over a term. It is the ONE agreement
 * entity (FB-2.0 owner decision): PR-CA's per-student Custom Yearly Fee
 * Agreement is exactly `agreementType: 'per_student'` with a single student
 * and no `familyId` — there is no separate StudentFeeAgreement.
 *
 * Adopted PR-CA conventions (epic §3.0):
 *   - `status` + `isActive` are orthogonal axes; `isActive` is OMITTED from
 *     response DTOs (P1d)
 *   - optimistic-concurrency `version` travels in the PATCH body, not an
 *     If-Match header
 *   - invoices snapshot `agreementId` + `agreementVersion` at generation
 *     time (see invoice.schema.ts), so later supersede/cancel never orphans
 *     invoice provenance
 *
 * Lifecycle: draft → active → expired | cancelled (+ superseded via
 * versioning — financial-term changes on an ACTIVE agreement create a new
 * version and supersede the old, mirroring fee-structure versioning).
 *
 * @see docs/family-billing/family-billing-agreements-epic.md §3.2
 */

import { z } from 'zod';
import { feeTypeEnum, feeFrequencyEnum, currencyEnum, invoiceStatusEnum } from './common';
import { statusHistoryEntrySchema } from './invoice.schema';
import { uuidSchema, dateSchema } from '../common';
import { gregorianToBs } from '../../utils/bikram-sambat';

// ============================================================================
// ENUMS
// ============================================================================

export const agreementStatusEnum = z.enum([
  'draft',
  'active',
  'expired',
  'cancelled',
  'superseded',
]);
export type AgreementStatus = z.infer<typeof agreementStatusEnum>;

export const agreementTypeEnum = z.enum(['fixed_total', 'per_student']);
export type AgreementType = z.infer<typeof agreementTypeEnum>;

// ============================================================================
// PAYER
// ============================================================================

/**
 * The negotiating payer — a display snapshot captured at agreement time,
 * NOT a foreign key to an identity User or a guardian record.
 */
export const agreementPayerSchema = z.object({
  name: z.string().min(1).max(120),
  phone: z.string().max(20).optional(),
  email: z.string().email().optional(),
});

export type AgreementPayer = z.infer<typeof agreementPayerSchema>;

// ============================================================================
// TERMS (discriminated union on agreementType)
// ============================================================================

export const agreementAllocationEntrySchema = z.object({
  studentId: uuidSchema,
  amount: z.number().positive().max(10_000_000),
});

export type AgreementAllocationEntry = z.infer<typeof agreementAllocationEntrySchema>;

/**
 * `fixed_total` — one negotiated family total, split per student. The
 * per-student `allocation` is what invoice generation prices each covered
 * sibling at (invoices stay per-student; agreements change amounts, not
 * structure). Cross-field invariants (allocation sums to totalAmount,
 * allocation students ≡ studentIds) live on the parent schemas — zod v3
 * discriminated-union members must stay plain ZodObjects.
 */
export const fixedTotalTermsSchema = z.object({
  agreementType: z.literal('fixed_total'),
  /**
   * PER-TERM negotiated total (owner decision 2026-07-05, review F4):
   * `totalAmount` — and likewise the per_student line amounts — is the
   * full negotiated price for the whole effectiveFrom..effectiveTo term,
   * NOT a per-billingFrequency installment. An agreement prices ONCE per
   * term per student; the invoice duplicate-billing guard blocks any
   * second agreement-priced invoice regardless of billingPeriod label.
   */
  totalAmount: z.number().positive().max(10_000_000),
  allocation: z.array(agreementAllocationEntrySchema).min(1).max(30),
});

export type FixedTotalTerms = z.infer<typeof fixedTotalTermsSchema>;

export const agreementTermLineSchema = z.object({
  studentId: uuidSchema,
  /**
   * Which standard feeType this line replaces. Effectively REQUIRED —
   * agreementTermsInvariants rejects feeType-less lines until a lump-sum
   * pricing rule exists (review P2-1); kept optional in the field type so
   * a future lump-sum release is non-breaking.
   */
  feeType: feeTypeEnum.optional(),
  /** Optional pin to the specific fee structure being overridden. */
  feeStructureId: uuidSchema.optional(),
  /**
   * PER-TERM negotiated amount for this (studentId, feeType) — see the
   * review-F4 note on `totalAmount`. Floor 0.01 (round-3 C2): sub-cent
   * amounts round to a zero-total line at generation.
   */
  amount: z.number().positive().min(0.01).max(10_000_000),
});

export type AgreementTermLine = z.infer<typeof agreementTermLineSchema>;

/**
 * `per_student` — negotiated per-student amounts (PR-CA's shape). A student
 * may carry multiple lines (e.g. tuition + admission negotiated separately),
 * so line studentIds are NOT required to be distinct — only the
 * (studentId, feeType) PAIR must be distinct across lines (review F6), and
 * the lines must cover the full studentIds × coveredFeeTypes matrix
 * (review F1) — both parent-schema invariants.
 *
 * Note (review F1): a genuinely-FREE covered fee cannot be expressed here —
 * line amounts are strictly positive. Model it with a discount rule, or
 * don't cover that fee type in the agreement.
 */
export const perStudentTermsSchema = z.object({
  agreementType: z.literal('per_student'),
  // 300 = the 30-student cap × the 10-value feeType enum; a valid payload
  // cannot meaningfully exceed it, and it keeps the DDB row bounded (R8).
  lines: z.array(agreementTermLineSchema).min(1).max(300),
});

export type PerStudentTerms = z.infer<typeof perStudentTermsSchema>;

export const agreementTermsSchema = z.discriminatedUnion('agreementType', [
  fixedTotalTermsSchema,
  perStudentTermsSchema,
]);

export type AgreementTerms = z.infer<typeof agreementTermsSchema>;

// ============================================================================
// CROSS-FIELD INVARIANTS (shared by response + create superRefine)
// ============================================================================

const distinct = (values: string[]): boolean => new Set(values).size === values.length;

interface AgreementCrossFields {
  studentIds: string[];
  agreementType: AgreementType;
  terms: AgreementTerms;
  /**
   * Absent only on partial updates that don't carry coveredFeeTypes —
   * the F1 completeness check is then re-validated server-side against
   * the merged entity.
   */
  coveredFeeTypes?: string[];
}

/**
 * Terms ↔ studentIds invariants:
 *   - `terms.agreementType` must mirror the top-level `agreementType`
 *   - fixed_total: Σ(allocation.amount) === totalAmount (±0.01 — same
 *     tolerance as the payment applications sum, SPEC-14); allocation
 *     studentIds distinct AND set-equal to the top-level studentIds
 *   - per_student: every line's studentId ∈ studentIds; (studentId,
 *     feeType) pairs distinct across lines (review F6); every
 *     studentIds × coveredFeeTypes pair carries a line (review F1 —
 *     a covered member with no line would silently bill NOTHING for
 *     that fee type at generation time)
 */
const agreementTermsInvariants = (a: AgreementCrossFields, ctx: z.RefinementCtx): void => {
  if (a.terms.agreementType !== a.agreementType) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['terms', 'agreementType'],
      message:
        `terms.agreementType (${a.terms.agreementType}) must match the top-level `
        + `agreementType (${a.agreementType}).`,
    });
    return; // the branch checks below would be against the wrong shape
  }

  const studentIdSet = new Set(a.studentIds);

  if (a.terms.agreementType === 'fixed_total') {
    const allocation = a.terms.allocation;

    const sum = allocation.reduce((s, entry) => s + entry.amount, 0);
    if (Math.abs(sum - a.terms.totalAmount) > 0.01) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['terms', 'allocation'],
        message:
          `Sum of allocation[].amount (${sum}) must equal terms.totalAmount `
          + `(${a.terms.totalAmount}). Difference: ${Math.abs(sum - a.terms.totalAmount).toFixed(2)}.`,
      });
    }

    const allocationIds = allocation.map((entry) => entry.studentId);
    if (!distinct(allocationIds)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['terms', 'allocation'],
        message: 'allocation[].studentId entries must be distinct (one allocation per student).',
      });
    }

    const allocationIdSet = new Set(allocationIds);
    const unallocated = a.studentIds.filter((id) => !allocationIdSet.has(id));
    const nonMembers = allocationIds.filter((id) => !studentIdSet.has(id));
    if (unallocated.length > 0 || nonMembers.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['terms', 'allocation'],
        message:
          'allocation[].studentId must cover exactly the top-level studentIds. '
          + (unallocated.length > 0 ? `Missing allocation for: ${unallocated.join(', ')}. ` : '')
          + (nonMembers.length > 0 ? `Not in studentIds: ${nonMembers.join(', ')}.` : ''),
      });
    }
  } else {
    const seenPairs = new Set<string>();
    a.terms.lines.forEach((line, index) => {
      // Review P2-1: generation prices per_student lines by feeType match
      // (planAgreementPricing); a feeType-less "lump-sum" line would
      // suppress covered fees while appending nothing — silent
      // under-billing. Required until a lump-sum pricing rule ships.
      if (line.feeType === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['terms', 'lines', index, 'feeType'],
          message: `lines[${index}].feeType is required (lump-sum lines are not priceable yet).`,
        });
      }
      if (!studentIdSet.has(line.studentId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['terms', 'lines', index, 'studentId'],
          message: `lines[${index}].studentId (${line.studentId}) is not in the top-level studentIds.`,
        });
      }
      // Review F6 — two lines for the same (studentId, feeType) would
      // both match at generation time and double-price the pair.
      if (line.feeType !== undefined) {
        const pairKey = `${line.studentId}|${line.feeType}`;
        if (seenPairs.has(pairKey)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['terms', 'lines', index],
            message: `lines[${index}] duplicates the (studentId, feeType) pair (${line.studentId}, ${line.feeType}) — one line per pair.`,
          });
        }
        seenPairs.add(pairKey);
      }
    });

    // Round-3 C2 — extraneous-line rejection: a line whose feeType is NOT
    // covered never matches at generation (planAgreementPricing prices by
    // feeType ∈ coveredFeeTypes) — a dead line whose negotiated amount
    // silently never bills (negotiated-amount drift). Skipped when
    // coveredFeeTypes is absent from a partial payload; the server-side
    // mirror re-validates against the merged entity.
    if (a.coveredFeeTypes !== undefined) {
      const coveredSet = new Set(a.coveredFeeTypes);
      a.terms.lines.forEach((line, index) => {
        if (line.feeType !== undefined && !coveredSet.has(line.feeType)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['terms', 'lines', index, 'feeType'],
            message:
              `lines[${index}].feeType '${line.feeType}' is not in coveredFeeTypes — `
              + 'the line would never price at generation.',
          });
        }
      });
    }

    // Review F1 — cross-field completeness: every covered member must be
    // priced for every covered fee type; generation would otherwise
    // suppress the standard fee and append nothing (silent under-billing).
    if (a.coveredFeeTypes !== undefined) {
      const missing: string[] = [];
      for (const studentId of a.studentIds) {
        for (const feeType of a.coveredFeeTypes) {
          if (!seenPairs.has(`${studentId}|${feeType}`)) {
            missing.push(`(${studentId}, ${feeType})`);
          }
        }
      }
      if (missing.length > 0) {
        const shown = missing.slice(0, 5);
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['terms', 'lines'],
          message:
            'per_student terms must carry a line for every (studentId, feeType) pair in '
            + `studentIds × coveredFeeTypes. Missing: ${shown.join(', ')}`
            + (missing.length > shown.length ? ` and ${missing.length - shown.length} more.` : '.'),
        });
      }
    }
  }
};

const termDatesInvariant = (
  a: { effectiveFrom: string; effectiveTo: string },
  ctx: z.RefinementCtx,
): void => {
  // YYYY-MM-DD strings compare correctly lexicographically. Strict <:
  // a zero-length term cannot cover any billing date.
  if (a.effectiveFrom >= a.effectiveTo) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['effectiveTo'],
      message: `effectiveFrom (${a.effectiveFrom}) must be strictly before effectiveTo (${a.effectiveTo}).`,
    });
  }
};

// ============================================================================
// AGREEMENT DATE RULES (FIN-AG.1, AG-D8)
// ============================================================================

/** Longest accepted term, both ends counted. Fees are re-approved yearly. */
export const AGREEMENT_MAX_TERM_DAYS = 400;
/** Dates further than this from the school's today need `acknowledgeDateWarning: true`. */
export const AGREEMENT_DATE_WARNING_YEARS = 2;

export type AgreementDateRefusalCode =
  | 'AGREEMENT_DATE_OUT_OF_RANGE'
  | 'AGREEMENT_DATE_ORDER'
  | 'AGREEMENT_TERM_TOO_LONG'
  | 'AGREEMENT_ALREADY_ENDED';

export interface AgreementDateRefusal {
  code: AgreementDateRefusalCode;
  field: 'effectiveFrom' | 'effectiveTo';
  message: string;
  /** AGREEMENT_TERM_TOO_LONG only: the term's length, both ends counted. */
  termDays?: number;
}

export interface AgreementDateWarning {
  code: 'AGREEMENT_DATE_FAR_FROM_TODAY';
  field: 'effectiveFrom' | 'effectiveTo';
  date: string;
  /** The school's today the date was compared with. */
  today: string;
  message: string;
}

const DAY_MS = 86_400_000;

function utcDay(date: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  const [y, m, d] = date.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d);
  const back = new Date(t);
  return back.getUTCFullYear() === y && back.getUTCMonth() === m - 1 && back.getUTCDate() === d ? t : undefined;
}

function convertsToBs(date: string): boolean {
  try {
    gregorianToBs(date);
    return true;
  } catch {
    return false;
  }
}

function shiftYears(date: string, years: number): string {
  const t = new Date(utcDay(date)!);
  t.setUTCFullYear(t.getUTCFullYear() + years);
  return t.toISOString().slice(0, 10);
}

/**
 * The first hard date rule an agreement term breaks, or undefined. `today`
 * (the school's calendar day) enables the "already ended" rule; without it
 * only the rules that need no clock run (the schema refinement).
 *
 * A date must be a real calendar day the BS converter supports: that is what
 * catches a BS date typed into the AD field (BS 2083 read as AD 2083).
 */
export function agreementDateRefusal(
  a: { effectiveFrom?: string; effectiveTo?: string },
  today?: string,
): AgreementDateRefusal | undefined {
  for (const field of ['effectiveFrom', 'effectiveTo'] as const) {
    const date = a[field];
    if (date === undefined) continue;
    if (utcDay(date) === undefined || !convertsToBs(date)) {
      return {
        code: 'AGREEMENT_DATE_OUT_OF_RANGE',
        field,
        message:
          `${field} ${date} is not a date the school calendar supports. ` +
          'Dates are AD (Gregorian); a Bikram Sambat date must be converted first.',
      };
    }
  }
  const { effectiveFrom, effectiveTo } = a;
  if (effectiveFrom === undefined || effectiveTo === undefined) return undefined;
  if (effectiveFrom >= effectiveTo) {
    return {
      code: 'AGREEMENT_DATE_ORDER',
      field: 'effectiveTo',
      message: `effectiveFrom (${effectiveFrom}) must be strictly before effectiveTo (${effectiveTo}).`,
    };
  }
  const termDays = (utcDay(effectiveTo)! - utcDay(effectiveFrom)!) / DAY_MS + 1;
  if (termDays > AGREEMENT_MAX_TERM_DAYS) {
    return {
      code: 'AGREEMENT_TERM_TOO_LONG',
      field: 'effectiveTo',
      termDays,
      message: `The term is ${termDays} days; an agreement covers at most ${AGREEMENT_MAX_TERM_DAYS} days.`,
    };
  }
  if (today !== undefined && effectiveTo < today) {
    return {
      code: 'AGREEMENT_ALREADY_ENDED',
      field: 'effectiveTo',
      message: `The term ended on ${effectiveTo}, before today (${today}).`,
    };
  }
  return undefined;
}

/** Dates more than AGREEMENT_DATE_WARNING_YEARS from the school's today. Not a refusal. */
export function agreementDateWarnings(
  a: { effectiveFrom: string; effectiveTo: string },
  today: string,
): AgreementDateWarning[] {
  const earliest = shiftYears(today, -AGREEMENT_DATE_WARNING_YEARS);
  const latest = shiftYears(today, AGREEMENT_DATE_WARNING_YEARS);
  return (['effectiveFrom', 'effectiveTo'] as const)
    .filter((field) => a[field] < earliest || a[field] > latest)
    .map((field) => ({
      code: 'AGREEMENT_DATE_FAR_FROM_TODAY' as const,
      field,
      date: a[field],
      today,
      message: `${field} ${a[field]} is more than ${AGREEMENT_DATE_WARNING_YEARS} years from today (${today}).`,
    }));
}

const termDatePlausibility = (
  a: { effectiveFrom?: string; effectiveTo?: string },
  ctx: z.RefinementCtx,
): void => {
  const refusal = agreementDateRefusal(a);
  if (refusal) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [refusal.field],
      message: refusal.message,
      params: { code: refusal.code },
    });
  }
};

/** Re-submit with `true` after showing the operator the `AGREEMENT_DATE_WARNING` list. */
const acknowledgeDateWarningSchema = z.boolean().optional();

// ============================================================================
// SHARED FIELD SCHEMAS
// ============================================================================

/** ≤30 students per agreement — DDB transactWrite ceiling bound (R8). */
const studentIdsSchema = z
  .array(uuidSchema)
  .min(1)
  .max(30)
  .refine(distinct, { message: 'studentIds must be distinct.' });

/** Which standard feeTypes the agreement REPLACES; others bill normally. */
const coveredFeeTypesSchema = z
  .array(feeTypeEnum)
  .min(1)
  .refine(distinct, { message: 'coveredFeeTypes must be distinct.' });

/**
 * Descriptive payment-plan metadata ONLY (owner decision 2026-07-05,
 * review F4): `billingFrequency` never multiplies or splits the negotiated
 * PER-TERM amounts (`terms.totalAmount` / per_student line amounts). The
 * agreement prices ONCE per term per student; installments happen via
 * partial payments against that one invoice, and the duplicate-billing
 * guard blocks any second agreement-priced invoice for the same
 * (agreementId, studentId) regardless of billingPeriod label.
 * Not `term` (#1515): agreements do not bill per school term.
 */
const agreementBillingFrequencySchema = feeFrequencyEnum.exclude(['term']);

// ============================================================================
// RESPONSE
// ============================================================================

export const billingAgreementResponseSchema = z
  .object({
    id: uuidSchema,
    schoolId: uuidSchema,
    /** Academics FamilyGroup reference. Absent for standalone per-student deals. */
    familyId: uuidSchema.optional(),
    title: z.string().min(1).max(160),
    payer: agreementPayerSchema,
    /**
     * Snapshot of the covered students. The agreement OWNS this list —
     * later family edits never silently change billing (epic §3.2).
     */
    studentIds: studentIdsSchema,
    agreementType: agreementTypeEnum,
    terms: agreementTermsSchema,
    coveredFeeTypes: coveredFeeTypesSchema,
    billingFrequency: agreementBillingFrequencySchema,
    currency: currencyEnum,
    /** AD ISO YYYY-MM-DD; BS is display-only. */
    effectiveFrom: z.string(),
    effectiveTo: z.string(),
    status: agreementStatusEnum,
    /** Financial-term changes on an ACTIVE agreement create a new version. */
    version: z.number().int().min(1),
    versionParentId: uuidSchema.optional(),
    approvedBy: z.string().optional(),
    /** FIN-AG.9 — when `approvedBy` approved these terms. */
    approvedAt: z.string().optional(),
    /** FIN-AG.9 — chain position of the terms: 1 at activation, +1 per financial re-version; a title edit keeps it. */
    termsVersion: z.number().int().min(1).optional(),
    notes: z.string().optional(),
    /** #1489 — a version replaced by a change from a later date still prices bills up to this day. */
    pricesUntil: z.string().optional(),
    /** #1489 — the earlier version that prices bills up to `predecessorPricesUntil`, before this one starts. */
    predecessorId: uuidSchema.optional(),
    predecessorPricesUntil: z.string().optional(),

    // P1d — `isActive` (soft-delete flag) is intentionally NOT in the
    // response DTO. It stays on the entity + filter schemas; soft-deleted
    // rows are filtered server-side. See CLAUDE.md "Two orthogonal axes".
    statusHistory: z.array(statusHistoryEntrySchema),
    createdBy: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .superRefine((agreement, ctx) => {
    termDatesInvariant(agreement, ctx);
    agreementTermsInvariants(agreement, ctx);
  });

export type BillingAgreement = z.infer<typeof billingAgreementResponseSchema>;

// ============================================================================
// CREATE
// ============================================================================

/**
 * Create-agreement DTO (`POST /finance/schools/{schoolId}/agreements` —
 * schoolId from the route). `status`, `version`, `statusHistory`,
 * `approvedBy`, and `createdBy` are server-assigned (agreements are born
 * `draft`, version 1). Service-layer additionally validates: school exists,
 * currency matches the school's, every studentId enrolled (academics API),
 * and optional familyId membership (FB-2.3).
 */
export const createBillingAgreementSchema = z
  .object({
    familyId: uuidSchema.optional(),
    title: z.string().min(1).max(160),
    payer: agreementPayerSchema,
    studentIds: studentIdsSchema,
    agreementType: agreementTypeEnum,
    terms: agreementTermsSchema,
    coveredFeeTypes: coveredFeeTypesSchema,
    billingFrequency: agreementBillingFrequencySchema,
    currency: currencyEnum.default('NPR'),
    effectiveFrom: dateSchema,
    effectiveTo: dateSchema,
    notes: z.string().max(500).optional(),
    acknowledgeDateWarning: acknowledgeDateWarningSchema,
  })
  .superRefine((dto, ctx) => {
    termDatePlausibility(dto, ctx);
    agreementTermsInvariants(dto, ctx);
  });

export type CreateBillingAgreementDto = z.infer<typeof createBillingAgreementSchema>;

// ============================================================================
// UPDATE
// ============================================================================

/**
 * Partial update (draft edits — FB-2.4; active-agreement changes go through
 * versioning, FB-3.6). Identity fields (`id`, `schoolId`) come from the
 * route, never the body.
 *
 * `version` is REQUIRED — optimistic concurrency travels in the body, not
 * an If-Match header (PR-CA locked convention). Stale version → 409.
 *
 * `agreementType` and `terms` must travel together (either both present or
 * both absent) so a payload can never leave the stored type and terms shape
 * inconsistent. Invariants that span fields absent from a partial payload
 * (e.g. new terms against unchanged studentIds) are re-validated server-side
 * against the merged entity.
 */
export const updateBillingAgreementSchema = z
  .object({
    /** `null` clears the family linkage (standalone agreement). */
    familyId: uuidSchema.nullable().optional(),
    title: z.string().min(1).max(160).optional(),
    payer: agreementPayerSchema.optional(),
    studentIds: studentIdsSchema.optional(),
    agreementType: agreementTypeEnum.optional(),
    terms: agreementTermsSchema.optional(),
    coveredFeeTypes: coveredFeeTypesSchema.optional(),
    billingFrequency: agreementBillingFrequencySchema.optional(),
    currency: currencyEnum.optional(),
    effectiveFrom: dateSchema.optional(),
    effectiveTo: dateSchema.optional(),
    notes: z.string().max(500).optional(),
    /** #1489 — required when an in-force agreement's new terms start on a later `effectiveFrom`; kept in the audit trail. */
    reason: z.string().trim().min(1).max(500).optional(),
    version: z.number().int().min(1),
    acknowledgeDateWarning: acknowledgeDateWarningSchema,
  })
  .superRefine((dto, ctx) => {
    termDatePlausibility(dto, ctx);

    if ((dto.agreementType === undefined) !== (dto.terms === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [dto.terms === undefined ? 'terms' : 'agreementType'],
        message: 'agreementType and terms must be updated together.',
      });
      return;
    }

    if (dto.terms !== undefined && dto.agreementType !== undefined) {
      agreementTermsInvariants(
        {
          // When studentIds is absent from the partial payload, validate the
          // terms-internal invariants only against the terms' own students;
          // the merged-entity check happens server-side.
          studentIds: dto.studentIds
            ?? (dto.terms.agreementType === 'fixed_total'
              ? dto.terms.allocation.map((entry) => entry.studentId)
              : Array.from(new Set(dto.terms.lines.map((line) => line.studentId)))),
          agreementType: dto.agreementType,
          terms: dto.terms,
          // Absent coveredFeeTypes → the F1 completeness check is skipped
          // here and re-validated server-side against the merged entity.
          coveredFeeTypes: dto.coveredFeeTypes,
        },
        ctx,
      );
    }
  });

export type UpdateBillingAgreementDto = z.infer<typeof updateBillingAgreementSchema>;

// ============================================================================
// FILTER
// ============================================================================

export const billingAgreementFilterSchema = z.object({
  status: agreementStatusEnum.optional(),
  studentId: uuidSchema.optional(),
  familyId: uuidSchema.optional(),
});

export type BillingAgreementFilterDto = z.infer<typeof billingAgreementFilterSchema>;

// ============================================================================
// FIN-AG.12 — durable lifecycle audit
// ============================================================================

export const agreementAuditActionEnum = z.enum([
  'created',
  'activated',
  'versioned',
  /** An in-place edit: a draft's fields, or an active agreement's title, payer, notes or family. */
  'updated',
  'cancelled',
  /** An operator billed standard fees on a covered student despite this agreement. */
  'overridden',
]);
export type AgreementAuditAction = z.infer<typeof agreementAuditActionEnum>;

export const agreementAuditEntrySchema = z.object({
  id: z.string(),
  action: agreementAuditActionEnum,
  /** The version row the action concerns (a version mints a new id). */
  agreementId: z.string(),
  agreementChainId: z.string(),
  /** Display name, resolved at read time (the recorded email when identity cannot name the user). */
  actor: z.string(),
  actorId: z.string(),
  actorRole: z.string().optional(),
  /** ISO timestamp. */
  at: z.string(),
  reason: z.string().optional(),
  /** sha256 of the financial terms in force after the action. */
  termsHash: z.string(),
  termsVersion: z.number().int().min(1).optional(),
  /** `overridden` only. */
  studentId: z.string().optional(),
  invoiceId: z.string().optional(),
});
export type AgreementAuditEntry = z.infer<typeof agreementAuditEntrySchema>;

// ============================================================================
// FIN-AG.15 — agreement detail (resolved students, related invoices, audit)
// ============================================================================

/**
 * A covered student's share of this agreement and what its chain has billed
 * them, with the same arithmetic as the student summary
 * (`studentAgreementSummaryItemSchema`): paid and outstanding are each
 * invoice's figures pro-rated to its agreement lines.
 */
export const agreementStudentProgressSchema = z.object({
  allocation: z.number(),
  billed: z.number(),
  paid: z.number(),
  outstanding: z.number(),
  notYetBilled: z.number(),
  invoiceCount: z.number().int().min(0),
});
export type AgreementStudentProgress = z.infer<typeof agreementStudentProgressSchema>;

export const agreementDetailStudentSchema = z.object({
  studentId: z.string(),
  /** false: neither the school roster nor a billing account names the student; no name is shown. */
  resolved: z.boolean(),
  /** true when the school roster lists the student today. */
  atSchool: z.boolean(),
  name: z.string().optional(),
  studentNumber: z.string().optional(),
  gradeLevel: z.string().optional(),
  progress: agreementStudentProgressSchema.optional(),
});
export type AgreementDetailStudent = z.infer<typeof agreementDetailStudentSchema>;

export const agreementRelatedInvoiceSchema = z.object({
  invoiceId: z.string(),
  invoiceNumber: z.string(),
  studentId: z.string(),
  status: invoiceStatusEnum,
  /** Read-side: `dueDate < today` and not settled. */
  isOverdue: z.boolean(),
  /** The invoice's grand total. */
  amount: z.number(),
  issuedDate: z.string(),
  dueDate: z.string().optional(),
  /** What the invoice still owes, all of its lines. */
  amountDue: z.number().optional(),
  /** The total of the invoice lines this agreement priced; the rest bills at standard rates. */
  agreementShare: z.number().optional(),
  /** The version of the chain that priced it. */
  agreementId: z.string().optional(),
  agreementTermsVersion: z.number().int().optional(),
});
export type AgreementRelatedInvoice = z.infer<typeof agreementRelatedInvoiceSchema>;

// ============================================================================
// #1488 — what Fee Structures would bill for the term, against what was agreed
// ============================================================================

/**
 * `total`: the standard fees of the covered fee types for each child over the
 * term (grade, enrollment type; opt-in fees and taxed fees left out; one-time
 * and annual fees already billed this year left out). `agreed`: the
 * agreement's own total; `off = total - agreed`, `offPercent` its share of
 * `total` (0 when `total` is 0).
 */
export const agreementStandardSchema = z.object({
  total: z.number(),
  agreed: z.number(),
  off: z.number(),
  offPercent: z.number(),
  students: z.array(z.object({
    studentId: z.string(),
    total: z.number(),
    lines: z.array(z.object({
      feeType: z.string(),
      feeStructureId: z.string(),
      rate: z.number(),
      frequency: z.string(),
      cycles: z.number().int(),
      amount: z.number(),
    })),
  })),
});
export type AgreementStandard = z.infer<typeof agreementStandardSchema>;

/** `POST agreements?preview=true` — no write. */
export const previewAgreementStandardSchema = z.object({
  studentIds: z.array(z.string()).min(1).max(30),
  coveredFeeTypes: z.array(feeTypeEnum).min(1),
  effectiveFrom: z.string().date(),
  effectiveTo: z.string().date(),
  terms: agreementTermsSchema.optional(),
});
export type PreviewAgreementStandardDto = z.infer<typeof previewAgreementStandardSchema>;

export const billingAgreementDetailExtrasSchema = z.object({
  /** The version chain id (`versionParentId ?? id`). */
  agreementChainId: z.string(),
  students: z.array(agreementDetailStudentSchema),
  /** Invoices priced by any version of this chain, newest first. */
  relatedInvoices: z.array(agreementRelatedInvoiceSchema),
  /** Lifecycle audit of the chain, oldest first. */
  auditTrail: z.array(agreementAuditEntrySchema),
  /**
   * Display names for the user ids on this row (`createdBy`, `approvedBy`,
   * `statusHistory[].changedBy`). An id identity cannot name is left out.
   */
  actorNames: z.record(z.string()).optional(),
  /** #1488 — absent when the standard fees could not be read. */
  standard: agreementStandardSchema.optional(),
});
export type BillingAgreementDetail = BillingAgreement & z.infer<typeof billingAgreementDetailExtrasSchema>;

// ============================================================================
// FIN-AG.14 — school list counts
// ============================================================================

export const billingAgreementListCountsSchema = z.object({
  /** Unique students on ACTIVE agreements in effect on `asOf` (cancelled and superseded excluded). */
  studentsCovered: z.number().int().min(0),
  /** Agreements `status=active` lists on `asOf`: stored active and not lapsed (may start later). */
  activeCount: z.number().int().min(0),
  draftCount: z.number().int().min(0),
  /** The school's day the counts are for (YYYY-MM-DD). */
  asOf: z.string(),
});
export type BillingAgreementListCounts = z.infer<typeof billingAgreementListCountsSchema>;

/**
 * A list row's extras: the covered students' names (roster, else billing
 * account; absent when neither names them) and, for an agreement that has
 * priced invoices, the agreement's share of them billed, collected and still
 * owed, with how many of those invoices are overdue.
 */
export const billingAgreementListItemExtrasSchema = z.object({
  studentNames: z.array(z.object({ studentId: z.string(), name: z.string().optional() })).optional(),
  figures: z
    .object({
      billed: z.number(),
      collected: z.number(),
      outstanding: z.number(),
      lateInvoiceCount: z.number().int().min(0),
      /** Outstanding on the overdue invoices (#1509). */
      arrears: z.number().optional(),
    })
    .optional(),
  /** #1488 — absent when the standard fees could not be read. */
  standard: agreementStandardSchema.optional(),
});
export type BillingAgreementListItem = BillingAgreement & z.infer<typeof billingAgreementListItemExtrasSchema>;

// ============================================================================
// FIN-AG.10 — student agreement summary (finance staff + billing:view, AG-D7)
// ============================================================================

export const studentAgreementSummaryItemSchema = z.object({
  agreementId: z.string(),
  agreementChainId: z.string(),
  title: z.string(),
  status: agreementStatusEnum,
  agreementType: agreementTypeEnum,
  termsVersion: z.number().int().min(1),
  effectiveFrom: z.string(),
  effectiveTo: z.string(),
  coveredFeeTypes: z.array(feeTypeEnum),
  currency: currencyEnum,
  /** This student's share only: the whole allocation (fixed_total) or the sum of their lines. */
  allocation: z.number(),
  /** per_student only: this student's lines. */
  lines: z.array(z.object({ feeType: feeTypeEnum.optional(), amount: z.number() })).optional(),
  /** Agreement-priced line totals on this student's issued (non-draft, non-cancelled) invoices of the chain. */
  billed: z.number(),
  /** The part of `billed` paid: each invoice's amountPaid pro-rated to its agreement lines. */
  paid: z.number(),
  /** The part of `billed` still owed: each invoice's amountDue pro-rated the same way; 0 once written off. */
  outstanding: z.number(),
  notYetBilled: z.number(),
  invoiceCount: z.number().int().min(0),
});
export type StudentAgreementSummaryItem = z.infer<typeof studentAgreementSummaryItemSchema>;

export const studentAgreementSummaryResponseSchema = z.object({
  studentId: z.string(),
  schoolId: z.string(),
  items: z.array(studentAgreementSummaryItemSchema),
});
export type StudentAgreementSummaryResponse = z.infer<typeof studentAgreementSummaryResponseSchema>;
