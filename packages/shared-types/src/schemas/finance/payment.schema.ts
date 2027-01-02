/**
 * Payment & Receipt Schemas
 *
 * Gateway-agnostic payment types supporting eSewa, Khalti, and manual methods.
 * The frontend NEVER handles gateway credentials — all secrets stay server-side.
 *
 * Payment lifecycle: pending → processing → completed | failed | cancelled → refunded
 */

import { z } from 'zod';
import { paymentStatusEnum, paymentGatewayEnum, manualPaymentGatewayEnum, currencyEnum, moneyAmount } from './common';
import { uuidSchema } from '../common';
import { refundBillSchema, refundReturnMethodEnum } from './refund.schema';

/** True for a `YYYY-MM-DD` string naming a date that exists (rejects 2026-02-30). */
function isRealIsoDate(value: string): boolean {
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

// ============================================================================
// REFUND
// ============================================================================

export const refundResponseSchema = z.object({
  id: uuidSchema,
  paymentId: uuidSchema,
  amount: z.number().positive(),
  reason: z.string(),
  gatewayRefundId: z.string().optional(),
  status: z.enum(['pending', 'completed', 'failed']),
  refundedAt: z.string().nullable(),
  createdAt: z.string(),
  /** #2672 — how a direct refund went back; absent when none was named. */
  returnMethod: refundReturnMethodEnum.optional(),
});

export type Refund = z.infer<typeof refundResponseSchema>;

// ============================================================================
// PAYMENT RESPONSE
// ============================================================================

/**
 * Pilot Onboarding Hardening Sprint PD.2.1 — per-target allocation
 * breakdown. Discriminated union: an invoice application carries an
 * invoiceId; an opening-balance application doesn't. Sum of
 * `applications[].amount` MUST equal the parent payment's `amount`.
 *
 * EPIC-FB FB-4.2 invariants (widened from PD.2's single-invoice contract
 * so one payment can settle multiple siblings' invoices; enforced by the
 * response superRefine below):
 *   - applications.length ≥ 1 (when present at all)
 *   - 0..20 'invoice' entries, each referencing a DISTINCT invoice
 *     (20 = DDB transactWrite ceiling, ~3 transact items per target)
 *   - at most 1 'opening_balance' entry
 *   - every invoice entry appears BEFORE the opening_balance entry
 *     (ledger ordering contract: invoice debt first, opening balance last)
 *   - sum invariant (±0.01 tolerance)
 *   - top-level `invoiceId`/`studentAccountId` mirror the applications —
 *     representation consistency, FB-4.1 (see superRefine)
 *
 * Pre-PD payments omit `applications` entirely.
 */
export const paymentApplicationSchema = z.discriminatedUnion('targetType', [
  z.object({
    targetType: z.literal('invoice'),
    invoiceId: uuidSchema,
    amount: z.number().positive().max(10_000_000),
  }),
  z.object({
    targetType: z.literal('opening_balance'),
    amount: z.number().positive().max(10_000_000),
    // Whose opening balance the leg settled. Absent on payments recorded
    // before a payment could settle more than one account's balance; there
    // the payment's own `studentAccountId` identifies the account.
    studentId: uuidSchema.optional(),
  }),
]);

export type PaymentApplication = z.infer<typeof paymentApplicationSchema>;

/**
 * What a payment went to, resolved by the server for display: an invoice, or
 * a student's previous (carried-forward) balance. Response-only; never stored.
 * Labels are the client's to format from `kind` and `asOf`.
 */
export const paymentTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('invoice'),
    invoiceId: uuidSchema,
    invoiceNumber: z.string(),
    studentId: uuidSchema,
    studentName: z.string(),
    amount: z.number(),
  }),
  z.object({
    kind: z.literal('previous_balance'),
    studentId: uuidSchema,
    /** Empty only when the student's billing account is gone. */
    studentName: z.string(),
    /** The account's opening-balance effective date (YYYY-MM-DD), when it has one. */
    asOf: z.string().optional(),
    amount: z.number(),
  }),
]);

export type PaymentTarget = z.infer<typeof paymentTargetSchema>;

export const paymentDiscountSchema = z.object({
  invoiceId: uuidSchema,
  /** Whose invoice it is. */
  studentId: z.string().optional(),
  lineItemId: z.string(),
  description: z.string(),
  amount: z.number(),
  reduction: z.number(),
  reason: z.string(),
});

export type PaymentDiscount = z.infer<typeof paymentDiscountSchema>;

export const paymentResponseSchema = z.object({
  id: uuidSchema,
  /**
   * EPIC-FB FB-4.1 — was required; now nullable so a multi-target family
   * payment (≥2 invoice applications) has a representable identity. The
   * scalar remains populated on single-invoice payments for back-compat
   * with pre-FB readers; the superRefine below ties its presence to the
   * shape of `applications[]`.
   */
  invoiceId: uuidSchema.optional().nullable(),
  /**
   * EPIC-FB FB-4.1 — nullable ⟺ multi-target (a family payment belongs to
   * no single student account; per-student visibility flows through ledger
   * entries, the per-student system of record). Present on single-invoice
   * and opening-balance-only payments.
   */
  studentAccountId: uuidSchema.optional().nullable(),
  /**
   * EPIC-FB FB-4.1 — optional reporting stamp: the academics FamilyGroup a
   * multi-target payment was recorded against. Display/rollup convenience
   * only — never used for money movement.
   */
  familyId: uuidSchema.optional(),
  schoolId: uuidSchema,
  amount: z.number().positive(),
  currency: currencyEnum,
  gateway: paymentGatewayEnum,
  gatewayTransactionId: z.string().optional(),
  gatewaySessionId: z.string().optional(),
  status: paymentStatusEnum,
  paidAt: z.string().nullable(),
  paidBy: z.string().nullable(),
  /** #1507: display name of the staff member who took the payment; absent when unknown. */
  createdByName: z.string().optional(),
  /** The guardian or other person who paid at the counter, when the operator entered one. */
  payerName: z.string().optional(),
  /** #2673: a card payment taken by card or by a phone wallet. */
  paidWith: z.enum(['card', 'phone_wallet']).optional(),
  receiptNumber: z.string().nullable(),
  metadata: z.record(z.unknown()).default({}),
  refunds: z.array(refundResponseSchema).default([]),
  /** The student, when the payment touched exactly one. */
  studentId: uuidSchema.optional(),
  /** Every student the payment touched, joined with ", ". */
  studentName: z.string().optional(),
  /**
   * The invoice number when the payment went to exactly one invoice; null when
   * it went to none or to several (`targets` says what instead).
   */
  invoiceNumber: z.string().nullable().optional(),
  /**
   * What the payment went to, in application order. Absent when the server
   * could not resolve it (a referenced row is missing); clients then fall
   * back to `studentName` / `invoiceNumber`.
   */
  targets: z.array(paymentTargetSchema).optional(),
  /**
   * Sprint A.2 — snapshot from parent invoice's gradeLevel at
   * payment-creation time. Denormalized so list-by-grade queries
   * (Sprint B.2) hit GSI14 without joining back to the invoice row
   * on every read. Snapshot semantics — never updated on student
   * promotion, same as invoice.gradeLevel.
   */
  gradeLevel: z.string().optional(),
  /** #1505 — a cheque payment's clearance; absent on other payments and on cheques recorded before the switch was on. */
  clearance: z.enum(['pending', 'cleared', 'bounced']).optional(),
  clearanceAt: z.string().optional(),
  clearanceBy: z.string().optional(),
  bounceReason: z.string().optional(),
  /**
   * Sprint A.2 — companion to `gradeLevel`. Same semantics as on
   * Invoice (resolved | unresolved | undefined-for-pre-A.2-rows).
   */
  gradeLevelResolutionStatus: z.enum(['resolved', 'unresolved']).optional(),
  /**
   * Pilot PD.2.1 — per-target allocation breakdown (invoice + opening).
   * Sparse: pre-PD payments + V1 single-invoice payments may omit.
   */
  applications: z.array(paymentApplicationSchema).optional(),
  /**
   * FIN-3.5 — the invoice's amount still due once this payment applied
   * (single-invoice manual payments). On a replay it is the invoice's
   * current amount due. Response-only; never stored.
   */
  invoiceAmountDue: z.number().nonnegative().optional(),
  /**
   * FIN-3.5 — per-invoice amount still due once a multi-invoice payment
   * applied. Response-only; never stored.
   */
  invoiceAmountsDue: z.array(z.object({ invoiceId: uuidSchema, amountDue: z.number().nonnegative() })).optional(),
  /**
   * #1484 — fee-line discounts given with this payment. Not money received:
   * `amount` is the pre-tax discount, `reduction` what it took off the line's
   * total (tax included). Absent when the payment carried none.
   */
  discounts: z.array(paymentDiscountSchema).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).superRefine((p, ctx) => {
  // EPIC-FB FB-4.1/FB-4.2 schema-level application invariants.
  //
  // Pre-Phase-C these were enforced ONLY by
  // `PaymentsService.recordManualPayment`'s pre-allocation math; PD.2
  // codified them at the deserialization boundary with a single-invoice
  // cap. FB-4 widens the contract to multi-invoice family payments (one
  // cheque settles several siblings' invoices) — any caller, DDB row, or
  // replayed payload that bypasses the service path is still caught here
  // before downstream readers (mapper, PDF renderer, dashboard,
  // void/refund) can produce inconsistent numbers.
  //
  // The invariants are codified in the JSDoc on `paymentApplicationSchema`
  // + the entity-side `PaymentEntity.applications`.
  if (!p.applications || p.applications.length === 0) return;

  const isAbsent = (v: string | null | undefined): boolean => v === null || v === undefined;

  // SPEC-14 — Σ(applications.amount) === payment.amount.
  // 1-cent tolerance for minor float-precision drift on integer-NPR
  // pilot amounts; tighten to exact equality if/when amounts adopt a
  // decimal type.
  const sum = p.applications.reduce((s, a) => s + a.amount, 0);
  if (Math.abs(sum - p.amount) > 0.01) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['applications'],
      message:
        `Sum of applications[].amount (${sum}) must equal payment.amount (${p.amount}). `
        + `Difference: ${Math.abs(sum - p.amount).toFixed(2)}.`,
    });
  }

  // FB-4.2 #1 — at most 20 'invoice' entries (DDB transactWrite ceiling:
  // payment put + per-invoice update + ledger entries + account updates
  // ≈ 3 items per target against the 100-item limit).
  const invoiceApps = p.applications.filter(a => a.targetType === 'invoice');
  if (invoiceApps.length > 20) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['applications'],
      message:
        `At most 20 'invoice' applications are supported; got ${invoiceApps.length}. `
        + `DDB transactWrite ceiling (FB-4.2).`,
    });
  }

  // FB-4.2 #2 — invoice entries reference DISTINCT invoices.
  const invoiceTargetIds = invoiceApps.map(a => a.invoiceId);
  if (new Set(invoiceTargetIds).size !== invoiceTargetIds.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['applications'],
      message: `'invoice' applications must reference distinct invoiceIds.`,
    });
  }

  // FB-4.2 #3 — an opening balance belongs to exactly one billing account,
  // so a payment carries at most one 'opening_balance' entry PER STUDENT.
  // Several entries are only distinguishable when each names its student.
  const openingApps = p.applications.filter(
    (a): a is Extract<PaymentApplication, { targetType: 'opening_balance' }> =>
      a.targetType === 'opening_balance',
  );
  if (openingApps.length > 1) {
    const students = openingApps.map(a => a.studentId);
    if (students.some(id => id === undefined) || new Set(students).size !== students.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['applications'],
        message:
          `${openingApps.length} 'opening_balance' applications: each must name a `
          + `distinct studentId (one opening balance per billing account).`,
      });
    }
  }

  // FB-4.2 #4 — ordering: every 'invoice' entry appears BEFORE the
  // 'opening_balance' entry (generalizes PD.2.3's "invoice first" rule;
  // ledger ordering contract: invoice debt settled first, opening
  // balance last).
  const firstOpeningIdx = p.applications.findIndex(a => a.targetType === 'opening_balance');
  if (
    firstOpeningIdx !== -1
    && p.applications.slice(firstOpeningIdx + 1).some(a => a.targetType === 'invoice')
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['applications'],
      message:
        `Every 'invoice' application must appear BEFORE the 'opening_balance' `
        + `entry. Codified ledger ordering contract (PD.2.3, generalized by FB-4.2).`,
    });
  }

  // FB-4.1 — representation consistency between the top-level scalars and
  // applications[]. The top-level `invoiceId`/`studentAccountId` exist for
  // back-compat with pre-FB single-target readers and must never lie:
  //   - exactly 1 invoice entry → single-target payment: top-level
  //     invoiceId MUST equal it AND studentAccountId MUST be present.
  //   - ≥2 invoice entries → multi-target family payment: the row belongs
  //     to no single invoice/account — BOTH scalars MUST be null/undefined
  //     (per-student visibility flows through ledger entries).
  //   - 0 invoice entries (opening-balance-only) → invoiceId MUST be
  //     null/undefined. One opening entry: studentAccountId MUST be present.
  //     Several (siblings): it MUST be null/undefined, as for multi-invoice.
  // #531 — one invoice plus previous-balance legs naming other students (a
  // sibling's) is a multi-leg payment: it belongs to no single student, so
  // both scalars are absent, as for several invoices.
  const sharedAcrossStudents =
    invoiceApps.length === 1
    && isAbsent(p.invoiceId)
    && openingApps.length >= 1
    && openingApps.every(a => a.studentId !== undefined);
  if (sharedAcrossStudents) {
    if (!isAbsent(p.studentAccountId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['studentAccountId'],
        message: `Payment across students (one invoice plus other students' previous balances): top-level studentAccountId must be null/undefined.`,
      });
    }
  } else if (invoiceApps.length === 1) {
    if (isAbsent(p.invoiceId) || invoiceApps[0].invoiceId !== p.invoiceId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['invoiceId'],
        message:
          `Single-invoice payment: top-level invoiceId (${p.invoiceId}) must equal `
          + `the sole 'invoice' application's invoiceId (${invoiceApps[0].invoiceId}).`,
      });
    }
    if (isAbsent(p.studentAccountId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['studentAccountId'],
        message: `Single-invoice payment: studentAccountId must be present.`,
      });
    }
  } else if (invoiceApps.length >= 2) {
    if (!isAbsent(p.invoiceId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['invoiceId'],
        message:
          `Multi-invoice payment (${invoiceApps.length} invoice applications): `
          + `top-level invoiceId must be null/undefined.`,
      });
    }
    if (!isAbsent(p.studentAccountId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['studentAccountId'],
        message:
          `Multi-invoice payment (${invoiceApps.length} invoice applications): `
          + `top-level studentAccountId must be null/undefined.`,
      });
    }
  } else {
    if (!isAbsent(p.invoiceId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['invoiceId'],
        message: `Opening-balance-only payment: top-level invoiceId must be null/undefined.`,
      });
    }
    if (openingApps.length === 1 && isAbsent(p.studentAccountId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['studentAccountId'],
        message:
          `Opening-balance-only payment: studentAccountId must be present `
          + `(an opening balance belongs to exactly one account).`,
      });
    }
    if (openingApps.length >= 2 && !isAbsent(p.studentAccountId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['studentAccountId'],
        message:
          `Opening-balance payment across ${openingApps.length} accounts: `
          + `top-level studentAccountId must be null/undefined.`,
      });
    }
  }
});

export type Payment = z.infer<typeof paymentResponseSchema>;

// ============================================================================
// INITIATE PAYMENT (gateway redirect flow)
// ============================================================================

/**
 * Frontend sends this to initiate a gateway payment.
 *
 * `currency` is optional. The backend always copies the currency from the
 * referenced invoice (the invariant source of truth — invoice currency was
 * set from `WorkspaceSettings.regional.defaultCurrency` at invoice create
 * time). If the client passes `currency`, it MUST match the invoice's;
 * otherwise the backend rejects with `PAYMENT_CURRENCY_MISMATCH` (Sprint
 * C2.T2). Most clients should omit it.
 */
export const initiatePaymentSchema = z.object({
  invoiceId: uuidSchema,
  gateway: paymentGatewayEnum,
  amount: moneyAmount(),
  currency: currencyEnum.optional(),
  returnUrl: z.string().url(),
  cancelUrl: z.string().url(),
});

export type InitiatePaymentRequest = z.infer<typeof initiatePaymentSchema>;

/** Backend responds with redirect URL to gateway payment page */
export const initiatePaymentResponseSchema = z.object({
  paymentSessionId: z.string(),
  redirectUrl: z.string(),
  expiresAt: z.string(),
  /** For form_post gateways (eSewa), the form fields to auto-submit */
  formData: z.record(z.string()).optional(),
  /** 'redirect' for simple URL redirect, 'form_post' for hidden form auto-submit */
  method: z.enum(['redirect', 'form_post']).default('redirect'),
});

export type InitiatePaymentResponse = z.infer<typeof initiatePaymentResponseSchema>;

/**
 * #2366 — one gateway payment for several bills (a parent's children at one
 * school). Each entry is the amount that bill takes; `amount` is their sum to
 * the paisa. The single-bill `initiatePaymentSchema` is unchanged.
 */
export const initiateMultiPaymentSchema = z
  .object({
    gateway: paymentGatewayEnum,
    amount: moneyAmount(),
    currency: currencyEnum.optional(),
    applications: z
      .array(z.object({ invoiceId: uuidSchema, amount: moneyAmount() }))
      .min(2)
      .max(20),
    returnUrl: z.string().url(),
    cancelUrl: z.string().url(),
  })
  .superRefine((dto, ctx) => {
    if (new Set(dto.applications.map((a) => a.invoiceId)).size !== dto.applications.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['applications'], message: 'Each bill may appear once.' });
    }
    const paisa = dto.applications.reduce((s, a) => s + Math.round(a.amount * 100), 0);
    if (paisa !== Math.round(dto.amount * 100)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['amount'], message: 'amount must equal the sum of the bill amounts.' });
    }
  });

export type InitiateMultiPaymentRequest = z.infer<typeof initiateMultiPaymentSchema>;

export const initiateMultiPaymentResponseSchema = initiatePaymentResponseSchema.extend({
  paymentId: uuidSchema,
  amount: z.number(),
  /** The split, oldest due date first: what each bill takes on success. */
  applications: z.array(z.object({ targetType: z.literal('invoice'), invoiceId: uuidSchema, amount: z.number() })),
});

export type InitiateMultiPaymentResponse = z.infer<typeof initiateMultiPaymentResponseSchema>;

// ============================================================================
// RECORD MANUAL PAYMENT (cash, bank_transfer, cheque, record-only wallets)
// ============================================================================

/**
 * Request-side allocation entry that pays part (or all) of ONE invoice.
 * `targetType` may be omitted: an entry with an `invoiceId` is an invoice
 * entry (the pre-existing shape).
 */
/**
 * #1484 — a discount on one fee line of an invoice, given while the payment
 * is taken. Before tax: at most the line's `amount × quantity − discount`;
 * the line's tax is recomputed on what is left.
 */
export const counterDiscountInputSchema = z.object({
  lineItemId: z.string().min(1).max(100),
  amount: moneyAmount(),
});

export type CounterDiscountInput = z.infer<typeof counterDiscountInputSchema>;

const counterDiscountFields = {
  discounts: z.array(counterDiscountInputSchema).min(1).max(50).optional(),
  /** Required with `discounts`. */
  discountReason: z.string().trim().min(3).max(200).optional(),
};

/**
 * `amount` may be 0 only when the entry carries `discounts`
 * (superRefine on `recordManualPaymentSchema`).
 */
export const manualPaymentInvoiceApplicationInputSchema = z.object({
  targetType: z.literal('invoice').optional(),
  invoiceId: uuidSchema,
  amount: moneyAmount({ allowZero: true }),
  ...counterDiscountFields,
});

/**
 * Request-side allocation entry that pays toward ONE student's previous
 * (opening) balance. Strict, so an entry that names both an invoice and a
 * previous balance is rejected rather than read as one of them.
 */
export const manualPaymentOpeningBalanceApplicationInputSchema = z
  .object({
    targetType: z.literal('opening_balance'),
    studentId: uuidSchema,
    amount: moneyAmount(),
  })
  .strict();

export const manualPaymentApplicationInputSchema = z.union([
  manualPaymentOpeningBalanceApplicationInputSchema,
  manualPaymentInvoiceApplicationInputSchema,
]);

export type ManualPaymentApplicationInput = z.infer<typeof manualPaymentApplicationInputSchema>;

/**
 * Record an offline payment (cash, bank_transfer, cheque). Two shapes:
 *
 *   - SINGLE-TARGET (pre-FB shape, valid unchanged): `invoiceId` set,
 *     `applications` absent. Service allocates min(amount, amountDue) to
 *     the invoice and any remainder to the account's opening balance;
 *     unallocatable leftover rejected (`PAYMENT_EXCEEDS_ALLOCATABLE`).
 *
 *   - EXPLICIT ALLOCATION: `applications` set, `invoiceId` absent. Each
 *     entry pays an invoice or a student's previous (opening) balance, and
 *     the amounts must add up to `amount` exactly (the service rejects a
 *     difference: nothing is allocated implicitly). Up to 20 entries;
 *     distinct invoices; one previous-balance entry per student. Valid
 *     combinations: two or more invoices, or at least one previous-balance
 *     entry with any number of invoices. `familyId` may stamp the family for
 *     reporting.
 *
 * Exactly ONE of `invoiceId` / `applications` must be provided
 * (superRefine below).
 */
export const cardPaidWithEnum = z.enum(['card', 'phone_wallet']);

export const recordManualPaymentSchema = z.object({
  /** Single-target shape. Mutually exclusive with `applications`. */
  invoiceId: uuidSchema.optional(),
  /**
   * Explicit allocation. Mutually exclusive with `invoiceId`. ONE invoice on
   * its own MUST use the single `invoiceId` shape (review P1-1); see the
   * superRefine for the combinations allowed. The 20-entry cap keeps the
   * write inside one DynamoDB transaction.
   */
  applications: z.array(manualPaymentApplicationInputSchema).min(1).max(20).optional(),
  /** EPIC-FB FB-4.1 — optional family stamp for reporting/rollups. */
  familyId: uuidSchema.optional(),
  gateway: manualPaymentGatewayEnum,
  amount: moneyAmount(),
  /**
   * Optional. Always inherited from the referenced invoice(s); when
   * supplied, MUST match `invoice.currency` or backend rejects with
   * `PAYMENT_CURRENCY_MISMATCH` (Sprint C2.T2).
   */
  currency: currencyEnum.optional(),
  referenceNumber: z.string().max(100).optional(),
  notes: z.string().max(500).optional(),
  /** #1507: who handed over the money at the counter (a guardian), free text; echoed as `payerName`. */
  payerName: z.string().trim().min(1).max(100).optional(),
  /** #2673: with `gateway: card` only: the card itself, or a wallet on a phone. */
  paidWith: cardPaidWithEnum.optional(),
  /**
   * FIN-3.3 — a calendar date, `YYYY-MM-DD`, that exists. Anything else
   * (including '' and 'not-a-date') is a 400. Not after the school's
   * today: checked by the service, which knows the tenant time zone.
   */
  paidDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'paidDate must be a date (YYYY-MM-DD)')
    .refine(isRealIsoDate, 'paidDate is not a real calendar date')
    .optional(),
  idempotencyKey: z.string().uuid().optional(),
  /** #1484 — single-invoice shape only; on `applications` they ride each invoice entry. */
  ...counterDiscountFields,
}).superRefine((dto, ctx) => {
  const hasSingle = dto.invoiceId !== undefined;
  const hasMulti = dto.applications !== undefined;

  if (dto.paidWith !== undefined && dto.gateway !== 'card') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'paidWith goes with a card payment only', path: ['paidWith'] });
  }

  const checkDiscounts = (
    entry: { discounts?: CounterDiscountInput[]; discountReason?: string },
    path: (string | number)[],
  ): boolean => {
    if (entry.discounts === undefined) {
      if (entry.discountReason !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'discountReason'], message: 'discountReason needs discounts.' });
      }
      return false;
    }
    if (entry.discountReason === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'discountReason'], message: 'discountReason is required with discounts.' });
    }
    const lineIds = entry.discounts.map(d => d.lineItemId);
    if (new Set(lineIds).size !== lineIds.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, 'discounts'], message: 'discounts[] must name each fee line once.' });
    }
    return true;
  };

  let anyDiscount = checkDiscounts(dto, []);
  if (anyDiscount && hasMulti) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['discounts'],
      message: "With 'applications', put discounts on the invoice entry they belong to.",
    });
  }
  for (const [i, app] of (dto.applications ?? []).entries()) {
    if (!('invoiceId' in app)) continue;
    const discounted = checkDiscounts(app, ['applications', i]);
    anyDiscount = anyDiscount || discounted;
    if (app.amount === 0 && !discounted) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['applications', i, 'amount'],
        message: 'An invoice entry may pay 0 only when it carries discounts.',
      });
    }
  }
  if (anyDiscount && dto.idempotencyKey === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['idempotencyKey'],
      message: 'idempotencyKey is required when the payment carries a discount.',
    });
  }

  if (hasSingle === hasMulti) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['invoiceId'],
      message:
        `Provide exactly one of 'invoiceId' (single-target) or 'applications' `
        + `(multi-target); got ${hasSingle ? 'both' : 'neither'}.`,
    });
    return;
  }

  if (dto.applications) {
    const targetIds = dto.applications.flatMap(a => ('invoiceId' in a ? [a.invoiceId] : []));
    if (new Set(targetIds).size !== targetIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['applications'],
        message: `applications[] must reference distinct invoiceIds.`,
      });
    }

    const openingStudentIds = dto.applications.flatMap(a => ('studentId' in a ? [a.studentId] : []));
    if (new Set(openingStudentIds).size !== openingStudentIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['applications'],
        message: `applications[] may carry at most one 'opening_balance' entry per student.`,
      });
    }

    if (targetIds.length < 2 && openingStudentIds.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['applications'],
        message:
          `applications[] needs at least two invoices, or an 'opening_balance' entry; `
          + `use 'invoiceId' to pay a single invoice.`,
      });
    }

    // A payment that settles a previous balance may have no invoice to anchor
    // a duplicate check on, so a retried request must be recognisable by key.
    if (openingStudentIds.length > 0 && dto.idempotencyKey === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['idempotencyKey'],
        message: `idempotencyKey is required when applications[] includes an 'opening_balance' entry.`,
      });
    }

    // Over-allocation is always invalid. Under-allocation is also refused,
    // by the service (PAYMENT_EXCEEDS_ALLOCATABLE): the entries must add up to
    // `amount`, and nothing is allocated implicitly.
    // Same ±0.01 tolerance as the response-side sum invariant (SPEC-14).
    const allocated = dto.applications.reduce((s, a) => s + a.amount, 0);
    if (allocated - dto.amount > 0.01) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['applications'],
        message:
          `Sum of applications[].amount (${allocated}) cannot exceed the payment `
          + `amount (${dto.amount}).`,
      });
    }
  }
});

export type RecordManualPaymentDto = z.infer<typeof recordManualPaymentSchema>;

// ============================================================================
// VERIFY PAYMENT (gateway callback)
// ============================================================================

export const verifyPaymentResponseSchema = z.object({
  payment: paymentResponseSchema,
  invoice: z.object({
    id: uuidSchema,
    invoiceNumber: z.string(),
    status: z.string(),
    amountDue: z.number(),
    grandTotal: z.number(),
  }),
  /**
   * #2366 — a payment for several bills: one entry per bill, in the
   * payment's `applications` order; `invoice` is the first of them.
   * Absent for a single-bill payment.
   */
  invoices: z.array(z.object({
    id: uuidSchema,
    invoiceNumber: z.string(),
    status: z.string(),
    amountDue: z.number(),
    grandTotal: z.number(),
  })).optional(),
  receipt: z.lazy(() => receiptSchema).nullable(),
  status: z.enum(['completed', 'failed', 'cancelled']),
});

export type VerifyPaymentResponse = z.infer<typeof verifyPaymentResponseSchema>;

// ============================================================================
// VOID PAYMENT
// ============================================================================

export const voidPaymentSchema = z.object({
  reason: z.string().min(1).max(500),
});

export type VoidPaymentDto = z.infer<typeof voidPaymentSchema>;

// ============================================================================
// CHEQUE CLEARANCE (#1505)
// ============================================================================

/**
 * Settle a cheque: `cleared` records that the bank paid it; `bounced` reverses
 * the payment (the same reversal as a void) and needs a reason.
 */
export const setChequeClearanceSchema = z
  .object({
    outcome: z.enum(['cleared', 'bounced']),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .refine((v) => v.outcome !== 'bounced' || !!v.reason, { message: 'A bounced cheque needs a reason', path: ['reason'] });

export type SetChequeClearanceDto = z.infer<typeof setChequeClearanceSchema>;

// ============================================================================
// REFUND REQUEST
// ============================================================================

export const createRefundSchema = z.object({
  amount: moneyAmount(),
  reason: z.string().min(1).max(500),
  /**
   * FIN-3.8 — required. One key per refund intent: a retry with the same
   * key and request posts the refund once (FIN-3.6); the same key with a
   * different amount or reason is refused.
   */
  idempotencyKey: uuidSchema,
});

export type CreateRefundDto = z.infer<typeof createRefundSchema>;

/**
 * FIN-5.7 (D-3) — what a refund does to the charge.
 * - `return_money` (default): the charge stands and the amount is due again.
 * - `price_reduced`: the charge is lowered by the amount and it is returned;
 *   the balance is unchanged. Single-invoice payments only, and only while
 *   charge adjustments are enabled.
 */
export const refundModeEnum = z.enum(['return_money', 'price_reduced']);
export type RefundMode = z.infer<typeof refundModeEnum>;

export const createRefundWithModeSchema = createRefundSchema.extend({
  mode: refundModeEnum.optional(),
  /**
   * #2672 — the bills the money comes back from, as on a refund request: with
   * `bills`, `returnMethod` is required, each bill appears once and they add up
   * to `amount`. Both need the school's finMoneyApprovals switch.
   */
  bills: z.array(refundBillSchema).min(1).max(20).optional(),
  returnMethod: refundReturnMethodEnum.optional(),
});

export type CreateRefundWithModeDto = z.infer<typeof createRefundWithModeSchema>;

// ============================================================================
// RECEIPT
// ============================================================================

export const receiptLineItemSchema = z.object({
  description: z.string(),
  amount: z.number(),
  /** The line's discount, before tax (#1484). Absent on older servers. */
  discount: z.number().optional(),
  taxAmount: z.number(),
  total: z.number(),
});

export const receiptSchema = z.object({
  receiptNumber: z.string(),
  paymentId: uuidSchema,
  invoiceNumber: z.string(),
  transactionId: z.string(),
  studentName: z.string(),
  studentId: uuidSchema,
  studentNumber: z.string().optional(),
  emisStudentId: z.string().optional(),
  schoolName: z.string(),
  schoolAddress: z.string().optional(),
  schoolPhone: z.string().optional(),
  paidDate: z.string(),
  amount: z.number(),
  currency: currencyEnum,
  gateway: paymentGatewayEnum,
  gatewayDisplayName: z.string(),
  lineItems: z.array(receiptLineItemSchema),
  subtotal: z.number(),
  taxTotal: z.number(),
  discountTotal: z.number(),
  grandTotal: z.number(),
  /** Taken off the bill by credits and charge adjustments before this receipt was issued. Absent when nothing was. */
  amountCredited: z.number().optional(),
  taxBreakdown: z.object({
    panNumber: z.string().optional(),
    vatNumber: z.string().optional(),
    taxableAmount: z.number(),
    taxAmount: z.number(),
  }),
  paidBy: z.string(),
  notes: z.string().optional(),
  /** The account's balance just after this payment. Absent when it spans several accounts or cannot be read. */
  balanceAfter: z.number().optional(),
  /**
   * The payment's state now. A receipt exists for every payment that
   * completed: `cancelled` is a voided payment, `refunded` /
   * `partially_refunded` one refunded since. Absent on older servers.
   */
  status: z.enum(['completed', 'cancelled', 'refunded', 'partially_refunded']).optional(),
  /** Status `cancelled`: when it was voided and why. */
  voidedAt: z.string().optional(),
  voidReason: z.string().optional(),
  /** Status `refunded` / `partially_refunded`: the refunds that did not fail, summed, and the latest one's date. */
  refundedAmount: z.number().optional(),
  refundedAt: z.string().optional(),
  /** A cheque the bank has not cleared yet. Absent once it clears, and on older servers. */
  clearance: z.enum(['pending']).optional(),
  /** #1484 — fee-line discounts given with this payment. Not money received. */
  discounts: z.array(paymentDiscountSchema).optional(),
});

export type Receipt = z.infer<typeof receiptSchema>;

// ============================================================================
// PAYMENT FILTER
// ============================================================================

export const paymentFilterSchema = z.object({
  status: z.union([paymentStatusEnum, z.array(paymentStatusEnum)]).optional(),
  gateway: paymentGatewayEnum.optional(),
  invoiceId: uuidSchema.optional(),
  studentId: uuidSchema.optional(),
  /** The payments of every member of this family. Not with `studentId` or `search`. */
  familyId: z.string().min(1).optional(),
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
});

export type PaymentFilterDto = z.infer<typeof paymentFilterSchema>;

// ============================================================================
// BULK RECEIPT PDF EXPORT — Sprint G.3
// ============================================================================

/**
 * Sprint G.3 request body for `POST /finance/schools/:schoolId/payments/bulk-pdf-export`.
 * Mirror of `bulkPdfExportSchema` (F.4 invoice-side) with `paymentIds`
 * instead of `invoiceIds`. Dedup applied at the schema boundary; the
 * controller enforces the workload cap separately per `BULK_EXPORT_CAPS.zip`.
 *
 * F.4 P2 review lesson (kept for the receipt-side too): NO `.max(N)` on the
 * array here. That would reject oversized inputs as 400 (Zod) BEFORE the
 * controller's 413 `PayloadTooLargeException` envelope can fire — hiding
 * the intended error shape from operators. The cap enforcement lives in
 * the controller.
 */
export const bulkReceiptPdfExportSchema = z.object({
  paymentIds: z
    .array(uuidSchema)
    .min(1, 'paymentIds must contain at least 1 payment')
    .transform((arr) => Array.from(new Set(arr))),
  format: z.enum(['zip', 'merged_pdf']),
});

export type BulkReceiptPdfExportDto = z.infer<typeof bulkReceiptPdfExportSchema>;

// ============================================================================
// PAYMENTS SUMMARY (FIN-8.7)
// ============================================================================

const paymentsSummaryBucketSchema = z.object({
  count: z.number().int(),
  amount: z.number(),
});

/**
 * School-wide payment totals for `[from, to]`, for the payments page tiles.
 *
 * A payment is in the range by the school's calendar day (tenant timezone)
 * of `paidAt`, or of `createdAt` when it was never paid. Each bucket reports
 * the payment's CURRENT status, so a payment taken in the range and voided
 * later counts under `voided`.
 *
 *   - `completed`: status `completed`, at full amount.
 *   - `partiallyRefunded`: `amount` is the original payments, `refundedAmount`
 *     the completed refunds on them, `netAmount` the difference.
 *   - `refunded`: refunded in full; `amount` is the refunded money.
 *   - `voided`: a completed payment voided afterwards.
 *   - `pending`: `pending` or `processing`.
 *   - `failed`: `failed`, or `cancelled` before it ever completed.
 *   - `netCollected` = `completed.amount + partiallyRefunded.netAmount`: the
 *     money the school still holds from these payments.
 *   - `totalRefunded` = `refunded.amount + partiallyRefunded.refundedAmount`.
 *   - `truncated`: the server stopped at its read budget before every row in
 *     the range was read, so every figure is partial. Narrow the range.
 */
export const paymentsSummaryResponseSchema = z.object({
  schoolId: z.string(),
  from: z.string().optional(),
  to: z.string().optional(),
  completed: paymentsSummaryBucketSchema,
  partiallyRefunded: paymentsSummaryBucketSchema.extend({
    refundedAmount: z.number(),
    netAmount: z.number(),
  }),
  refunded: paymentsSummaryBucketSchema,
  voided: paymentsSummaryBucketSchema,
  pending: paymentsSummaryBucketSchema,
  failed: paymentsSummaryBucketSchema,
  netCollected: z.number(),
  totalRefunded: z.number(),
  totalCount: z.number().int(),
  truncated: z.boolean(),
  generatedAt: z.string(),
});

export type PaymentsSummary = z.infer<typeof paymentsSummaryResponseSchema>;

// ============================================================================
// CURRENCY FORMATTING
// ============================================================================

export const currencyFormatOptionsSchema = z.object({
  locale: z.enum(['en', 'ne']).default('en'),
  showSymbol: z.boolean().default(true),
  decimals: z.number().int().min(0).max(4).default(2),
});

export type CurrencyFormatOptions = z.infer<typeof currencyFormatOptionsSchema>;
