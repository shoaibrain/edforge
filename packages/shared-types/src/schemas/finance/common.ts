/**
 * Finance Domain — Common Enums & Base Types
 *
 * Shared across fee-structure, invoice, payment, student-account,
 * and payment-gateway schemas.
 */

import { z } from 'zod';

// ============================================================================
// FEE ENUMS
// ============================================================================

/** Fee categories aligned with Nepal school fee taxonomy */
export const feeTypeEnum = z.enum([
  'tuition',
  'admission',
  'exam',
  'transport',
  'library',
  'lab',
  'hostel',
  'uniform',
  'miscellaneous',
  'custom',
]);
export type FeeType = z.infer<typeof feeTypeEnum>;

/** How often the fee is charged */
export const feeFrequencyEnum = z.enum([
  'one_time',
  'monthly',
  'quarterly',
  'annual',
  /** #1515: once per term (grading period) of the school's own academic year. Needs the next shared-types publish before the frontend can send it. */
  'term',
]);
export type FeeFrequency = z.infer<typeof feeFrequencyEnum>;

// ============================================================================
// ENROLLMENT ENUMS
// ============================================================================

/** Enrollment types for fee applicability filtering */
export const enrollmentTypeEnum = z.enum(['new_admission', 'transfer', 'returning', 're_enrollment']);
export type FeeEnrollmentType = z.infer<typeof enrollmentTypeEnum>;

// ============================================================================
// TAX ENUMS
// ============================================================================

/** Nepal tax registration types */
export const taxTypeEnum = z.enum(['PAN', 'VAT', 'none']);
export type TaxType = z.infer<typeof taxTypeEnum>;

// ============================================================================
// INVOICE ENUMS
// ============================================================================

/** Invoice lifecycle: draft → issued → partially_paid → paid → overdue → cancelled → written_off */
export const invoiceStatusEnum = z.enum([
  'draft',
  'issued',
  'partially_paid',
  'paid',
  'overdue',
  'cancelled',
  'written_off',
]);
export type InvoiceStatus = z.infer<typeof invoiceStatusEnum>;

// ============================================================================
// PAYMENT ENUMS
// ============================================================================

/** Payment lifecycle: pending → processing → completed | failed | cancelled → refunded */
export const paymentStatusEnum = z.enum([
  'pending',
  'processing',
  'completed',
  'failed',
  'cancelled',
  'refunded',
  'partially_refunded',
]);
export type PaymentStatus = z.infer<typeof paymentStatusEnum>;

/** Supported payment gateways */
export const paymentGatewayEnum = z.enum([
  'esewa',
  'khalti',
  'fonepay',
  'connectips',
  'stripe',
  'cash',
  'bank_transfer',
  'cheque',
  'card',
]);
export type PaymentGateway = z.infer<typeof paymentGatewayEnum>;

/** Manual (offline) payment methods that don't require gateway redirect */
export const OFFLINE_GATEWAYS: ReadonlySet<PaymentGateway> = new Set([
  'cash',
  'bank_transfer',
  'cheque',
  'card',
]);

/**
 * FIT-6 — methods a cashier may record by hand: the offline ones plus the
 * Nepal wallets, recorded after the money arrived (no gateway redirect or
 * verification; `referenceNumber` carries the wallet's transaction id).
 */
export const manualPaymentGatewayEnum = z.enum([
  'cash',
  'bank_transfer',
  'cheque',
  'esewa',
  'khalti',
  'fonepay',
  'connectips',
  'card',
]);
export type ManualPaymentGateway = z.infer<typeof manualPaymentGatewayEnum>;

// ============================================================================
// LEDGER ENUMS
// ============================================================================

/**
 * `opening_balance` — carry-forward of money owed prior to EdForge.
 * Set once via `StudentAccountsService.setOpeningBalance` at BillingAccount
 * setup (Pilot Onboarding Hardening Sprint PD.1). Revisions emit `'adjustment'`
 * entries; never overwritten. Preserves append-only ledger semantics.
 */
export const ledgerEntryTypeEnum = z.enum([
  'invoice',
  'payment',
  'refund',
  'adjustment',
  'write_off',
  'opening_balance',
  // #1484 — a fee-line discount given with a payment: a negative debit, not money received.
  'discount',
]);
export type LedgerEntryType = z.infer<typeof ledgerEntryTypeEnum>;

// ============================================================================
// CURRENCY
// ============================================================================

/** Supported currencies (extensible without breaking change) */
export const currencyEnum = z.enum(['NPR', 'USD', 'INR', 'GBP', 'AUD', 'CAD']);
export type Currency = z.infer<typeof currencyEnum>;

/**
 * FIN-3.13 — true when `value` is a whole number of paisa (at most two
 * decimals). Float noise from `x * 100` is tolerated; 10.005 is not.
 */
export function isTwoDecimalAmount(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(Number((value * 100).toPrecision(12)));
}

/**
 * FIN-3.13 — a request money amount: positive (or non-negative with
 * `allowZero`), at most 10 million, at most two decimals. For REQUEST
 * schemas only; response schemas accept what is already stored.
 */
export function moneyAmount(opts: { allowZero?: boolean } = {}) {
  const base = opts.allowZero ? z.number().nonnegative() : z.number().positive();
  return base
    .max(10_000_000)
    .refine(isTwoDecimalAmount, 'Amounts can have at most two decimal places (whole paisa).')
    // Float noise passes the refine (0.1 + 0.2), so store the paisa value.
    .transform((value) => Math.round(Number((value * 100).toPrecision(12))) / 100);
}

/** Positive monetary amount (NPR, max 10 million) */
export const amountSchema = z.number().min(0).max(10_000_000);

/** Monetary amount that can be zero (max 10 million) */
export const amountOrZeroSchema = z.number().min(0).max(10_000_000);

/** Tax rate as percentage (0–100) */
export const taxRateSchema = z.number().min(0).max(100).default(0);

/** Discount amount (non-negative, max 10 million) */
export const discountAmountSchema = z.number().min(0).max(10_000_000).default(0);
