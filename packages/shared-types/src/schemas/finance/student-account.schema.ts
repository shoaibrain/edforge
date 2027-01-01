/**
 * Student Account & Ledger Schemas
 *
 * Tracks a student's financial ledger within a school.
 * One account per student per school.
 *
 * Pilot Onboarding Hardening Sprint PD.0.4 — added optional
 * opening-balance fields (carry-forward of money owed prior to
 * EdForge) + `setOpeningBalanceSchema` request DTO. All new fields
 * are optional → pre-PD consumers parse unchanged (back-compat).
 */

import { z } from 'zod';
import { ledgerEntryTypeEnum, moneyAmount } from './common';
import { uuidSchema } from '../common';
import { instalmentPlanSchema, reminderSuggestionSchema } from './instalment-plan.schema';

// ============================================================================
// STUDENT ACCOUNT RESPONSE
// ============================================================================

export const payerContactSchema = z.object({
  name: z.string(),
  relationship: z.string().optional(),
  phone: z.string().optional(),
  source: z.enum(['contact', 'guardian']),
});

export type PayerContact = z.infer<typeof payerContactSchema>;

export const billingAccountResponseSchema = z.object({
  id: uuidSchema,
  studentId: uuidSchema,
  schoolId: uuidSchema,
  studentName: z.string(),
  balance: z.number(),
  totalPaid: z.number(),
  lastPaymentDate: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),

  // ──────────────────────────────────────────────────────────────────────────
  // Pilot Onboarding Hardening Sprint PD — opening-balance snapshot
  // ──────────────────────────────────────────────────────────────────────────
  // All four are sparse: pre-PD accounts omit them entirely. The
  // entity stores only the CURRENT effective opening balance; the
  // FULL revision history is reconstructible from the audit trail
  // (`finance.opening_balance.*` events). `openingBalanceRemaining`
  // is server-computed = openingBalance − Σ(payment allocations
  // against opening balance) so consumers don't reinvent the math.
  /** Current effective opening balance (after any revisions). NPR or tenant currency. */
  openingBalance: z.number().nonnegative().optional(),
  /** AD `YYYY-MM-DD` — operator's stated "as of" date. */
  openingBalanceAsOf: z.string().optional(),
  /** Operator-supplied free text (≤ 500 chars). */
  openingBalanceNote: z.string().max(500).optional(),
  /** Server-computed: openingBalance − settledAgainstOpening. */
  openingBalanceRemaining: z.number().nonnegative().optional(),

  /**
   * AD `YYYY-MM-DD`, the last day of the latest billed period paid with
   * nothing owing behind it. Name the month in the reader's calendar. Sent
   * only on a one-account read, and omitted when there is nothing to state.
   */
  paidThrough: z.string().optional(),

  // ──────────────────────────────────────────────────────────────────────────
  // Read-time enrichment from academics — NOT stored on the entity
  // ──────────────────────────────────────────────────────────────────────────
  // `studentName` above is a denormalized snapshot written at account
  // creation as `firstName + ' ' + lastName`, so it drops middle names,
  // and it never changes when the student record is edited. It also backs
  // the GSI1 sort key, so it cannot be corrected without a write.
  //
  // These two are resolved per request from the academics student list and
  // are therefore always current. Both are sparse: they are omitted when
  // academics is unreachable, so consumers must fall back to `studentName`
  // and render grade as unknown rather than assuming presence.
  /** Authoritative full name incl. middle name (academics `fullName`). */
  studentFullName: z.string().optional(),
  /** The class section letter, when `classSectionYear` asked for it (#2673). */
  classSection: z.string().optional(),
  /** Student's current grade level (academics `currentGradeLevel`). */
  gradeLevel: z.string().optional(),
  /**
   * The student's academics `status` (`active`, `graduated`, `withdrawn`, …);
   * list only. Absent when the student is not in the school's roster.
   */
  studentStatus: z.string().optional(),

  // ──────────────────────────────────────────────────────────────────────────
  // Read-time from the school's open invoices (list only) — NOT stored
  // ──────────────────────────────────────────────────────────────────────────
  // `balance` includes amounts not yet due and previous dues. These two
  // cover invoices only: `overdueAmount` is the part of the open invoices
  // past due today (school timezone), `openInvoiceCount` how many invoices
  // still owe money. Previous dues stay in `openingBalanceRemaining`. Both
  // are omitted when the invoices cannot be read.
  overdueAmount: z.number().nonnegative().optional(),
  openInvoiceCount: z.number().int().nonnegative().optional(),
  // Earliest `dueDate` among the open invoices still owing money, and the
  // calendar days from it to today (school day), never below 0. Omitted with
  // `overdueAmount` when the invoices cannot be read, and when nothing is owed.
  oldestDueDate: z.string().optional(),
  daysLate: z.number().int().nonnegative().optional(),
  // `include=payerContact` only: who to call about the account, from the
  // student's primary guardian (else the first one), skipping guardians with
  // a contact restriction. `source: 'contact'` when the linked Contact record
  // supplied the name and phone. Null when no guardian can be contacted;
  // omitted when it could not be read.
  payerContact: payerContactSchema.nullable().optional(),
  // #1495 — row figures on the filtered / re-sorted list (`late`, `over60`, `previousDues`, `gradeLevel`,
  // `familyId`, `onAgreement`, `neverPaid`, or sort `owed` | `name` | `lastPayment`). `overdue` and
  // `oldestDaysLate` repeat `overdueAmount` and `daysLate` under the names the Student accounts screen reads.
  overdue: z.number().nonnegative().optional(),
  oldestDaysLate: z.number().int().nonnegative().optional(),
  // #1875 — on the filtered / re-sorted list: who to follow up first and why (sort `followUp` ranks by `score`).
  followUp: z.object({
    priority: z.enum(['high', 'medium', 'low', 'none']),
    score: z.number().int().nonnegative(),
    reasons: z.array(z.object({
      code: z.enum(['DAYS_LATE', 'NEVER_PAID', 'NO_RECENT_PAYMENT', 'PREVIOUS_DUES', 'HIGH_BALANCE', 'ON_AGREEMENT', 'PROMISE_BROKEN', 'PROMISE_PENDING', 'PLAN_BROKEN', 'ON_PLAN', 'REMINDED_RECENTLY']),
      points: z.number().int(),
      value: z.number().optional(),
    })),
  }).optional(),
  // #1875 — the last reminder recorded for the family and the promise to pay now in force (collection notes).
  lastNotice: z.object({ sentAt: z.string(), channel: z.string() }).optional(),
  promise: z.object({
    id: z.string(),
    amount: z.number(),
    promisedDate: z.string(),
    state: z.enum(['pending', 'kept', 'broken', 'cancelled', 'superseded']),
  }).optional(),
  // #1875 — the live instalment plan, and the reminder to offer now (list view only).
  instalmentPlan: instalmentPlanSchema.optional(),
  reminder: reminderSuggestionSchema.optional(),
  /** Earliest `dueDate` among the open invoices not yet past due. */
  nextDueDate: z.string().optional(),
  studentNumber: z.string().optional(),
  familyId: z.string().optional(),
  familyName: z.string().optional(),
});

export type BillingAccount = z.infer<typeof billingAccountResponseSchema>;

// ============================================================================
// STUDENT ACCOUNT SUMMARY — school-wide aggregates
// ============================================================================

/**
 * School-wide totals for the Student Accounts page header.
 *
 * The list endpoint is cursor-paginated and returns `{ items, hasMore,
 * lastEvaluatedKey }` with no count, so a client that counts rows can only
 * ever report the page it has loaded — which is why the header used to read
 * "50+ students" and climb as the operator paged. These aggregates are
 * computed server-side over every account in the school so the figures are
 * stable on first paint.
 *
 * `totalOutstanding` sums `max(0, balance)`. Account `balance` already
 * includes any opening balance (previous dues), so a student carried over
 * from paper with no invoice still counts — unlike the invoice-derived
 * figure on the finance dashboard.
 */
export const studentAccountSummarySchema = z.object({
  /** Every billing account at the school. */
  totalAccounts: z.number().int().nonnegative(),
  /** Accounts owing money (`balance > 0`). */
  accountsWithBalance: z.number().int().nonnegative(),
  /**
   * Accounts that settled AFTER paying something (`balance <= 0` AND
   * `totalPaid > 0`). A never-invoiced student also has a zero balance,
   * so this deliberately excludes them — otherwise an onboarding school
   * would read as fully collected on day one. `totalAccounts` is
   * therefore NOT `accountsWithBalance + accountsFullyPaid`.
   */
  accountsFullyPaid: z.number().int().nonnegative(),
  /** Σ max(0, balance) across the school. */
  totalOutstanding: z.number().nonnegative(),
  /** Σ totalPaid across the school. */
  totalPaid: z.number().nonnegative(),
  /**
   * True when the scan hit its page ceiling and the figures above cover
   * only part of the school. Clients should mark the numbers as partial
   * rather than presenting them as exact.
   */
  truncated: z.boolean(),
  // #1494 / #1502 — from the open invoices and account balances, in the school's time zone. Absent
  // when the invoices could not be read in full. Invoice ages count only accounts that owe
  // (`balance > 0`); `owed.total` is the sum of those balances, so it also holds previous dues.
  owed: z.object({
    total: z.number(), notDue: z.number(), d1_30: z.number(), d31_60: z.number(), d61_90: z.number().optional(), d90plus: z.number().optional(), d60plus: z.number(), previousDues: z.number(),
  }).optional(),
  age: z.object({ notDue: z.number(), d1_30: z.number(), d31_60: z.number(), d61_90: z.number().optional(), d90plus: z.number().optional(), d60plus: z.number() }).optional(),
  previousDues: z.number().optional(),
  byGrade: z.array(z.object({ gradeLevel: z.string(), owed: z.number(), late: z.number() })).optional(),
  /** Money held for families whose balance is below zero. */
  advances: z.object({ amount: z.number(), accounts: z.number().int() }).optional(),
  accounts: z.object({
    total: z.number().int(), owes: z.number().int(), late: z.number().int(), previousDues: z.number().int(),
    onAgreement: z.number().int(), nothingOwed: z.number().int(), neverBilled: z.number().int(),
    owesNeverPaid: z.number().int(), over60: z.number().int(),
  }).optional(),
  /** Children sharing a name and grade with another child. Fee billed twice: `fee-structures/usage?view=duplicates`. */
  possibleDuplicates: z.number().int().optional(),
});

export type StudentAccountSummary = z.infer<typeof studentAccountSummarySchema>;

// ============================================================================
// SET OPENING BALANCE — PUT request DTO (PD.1.5)
// ============================================================================

/**
 * Request body for `PUT /finance/schools/:schoolId/billing-accounts/:accountId/opening-balance`.
 *
 * IMPORTANT (CLAUDE.md zod-pin rule): use `z.string().date()` here. The
 * `z.iso.date()` API is v4-only and this repo is pinned to zod 3.24.4
 * for AdminWeb webpack-bundle reasons. Do NOT "modernize" to z.iso.
 *
 * Validation:
 *   - amount must be non-negative (V1; advance credits use credit-note flow)
 *   - asOf must parse as YYYY-MM-DD; "≤ the school's today" is checked
 *     by the service (FIN-3.16)
 *   - note ≤ 500 chars
 *   - confirmExistingHistory (FIN-6.3, D-10): required, with a note, when the
 *     account already has EdForge invoices or payments
 */
export const setOpeningBalanceSchema = z.object({
  /**
   * The previous balance the page showed, null when it showed none. A balance
   * changed since then is refused (409 OPENING_BALANCE_CHANGED).
   */
  expectedAmount: moneyAmount({ allowZero: true }).nullable().optional(),
  amount: moneyAmount({ allowZero: true }),
  asOf: z.string().date(),
  note: z.string().max(500).optional(),
  confirmExistingHistory: z.boolean().optional(),
});
// FIN-3.16 — "asOf must not be in the future" moved to the service: only
// the server knows the tenant's time zone, and the UTC day refused the
// school's own today between 00:00 and 05:45 in Kathmandu (F-07).

export type SetOpeningBalanceDto = z.infer<typeof setOpeningBalanceSchema>;

// ============================================================================
// STUDENT ACCOUNT FILTER
// ============================================================================

export const studentAccountFilterSchema = z.object({
  studentId: uuidSchema.optional(),
  hasOutstandingBalance: z.coerce.boolean().optional(),
  searchTerm: z.string().max(100).optional(),
  /**
   * `active`: only accounts of students the school's roster has as `active`.
   * On the list and the summary; a student missing from the roster is left out.
   */
  enrollment: z.enum(['active']).optional(),
});

export type StudentAccountFilterDto = z.infer<typeof studentAccountFilterSchema>;

export const studentAccountsSortEnum = z.enum(['overdueAmount', 'daysLate', 'owed', 'name', 'lastPayment', 'followUp', 'lastName']);
export type StudentAccountsSort = z.infer<typeof studentAccountsSortEnum>;

/**
 * Query of `GET /finance/schools/{schoolId}/student-accounts`. The first six
 * keep their behaviour; the server validates `sort`, `minDaysLate` and
 * `include` with this schema.
 */
export const studentAccountsListQuerySchema = z.object({
  studentId: z.string().optional(),
  hasOutstandingBalance: z.string().optional(),
  limit: z.string().optional(),
  cursor: z.string().optional(),
  search: z.string().optional(),
  enrollment: z.string().optional(),
  sort: studentAccountsSortEnum.optional().describe(
    'overdueAmount | daysLate: rank the accounts with overdue invoices, highest first (tie: the other key, then studentId). '
      + 'owed | name | lastName | lastPayment | followUp (the follow-up score, see `followUp` on each row), or any filter: every account matching all filters, sorted, paged with `cursor`. '
      + 'The overdueAmount / daysLate ranking is one page only: `limit` defaults to 20 (max 100), `hasMore` is false and no cursor is returned. '
      + 'Accounts with nothing past due are left out; `enrollment` applies, `studentId`, `search`, `cursor` and `hasOutstandingBalance` do not. `partial: true` (and no items) when the open invoices cannot be read in full.',
  ),
  minDaysLate: z.coerce.number().int().min(0).optional().describe('With `sort`: only accounts at least this many days late.'),
  include: z.enum(['payerContact']).optional().describe('`payerContact`: add each row\'s payer contact.'),
  late: z.enum(['true']).optional(),
  over60: z.enum(['true']).optional(),
  previousDues: z.enum(['true']).optional(),
  gradeLevel: z.string().max(40).optional(),
  familyId: z.string().max(80).optional(),
  onAgreement: z.enum(['true']).optional(),
  neverPaid: z.enum(['true']).optional(),
  view: z.enum(['families']).optional().describe('`families`: families with their members\' balances (#1496).'),
  classSectionYear: z.string().max(80).optional().describe('An academic year id: add each row\'s class section letter in that year. Flag `finPageReads`.'),
});

export type StudentAccountsListQuery = z.infer<typeof studentAccountsListQuerySchema>;

// ============================================================================
// LEDGER ENTRY
// ============================================================================

/**
 * `debit` raises the balance and `credit` lowers it. A reversal is written as
 * a negative amount on the side it reverses: a refund or a voided payment is a
 * negative `credit`, a write-off or a cancelled invoice a negative `debit`.
 * Read `debit − credit` as the entry's effect on the balance.
 */
export const studentLedgerEntrySchema = z.object({
  id: uuidSchema,
  studentAccountId: uuidSchema,
  entryType: ledgerEntryTypeEnum,
  referenceId: z.string(),
  description: z.string(),
  debit: z.number(),
  credit: z.number(),
  balance: z.number(),
  date: z.string(),
  createdAt: z.string(),
});

export type StudentLedgerEntry = z.infer<typeof studentLedgerEntrySchema>;

// ============================================================================
// STATEMENT OF ACCOUNT
// ============================================================================

/**
 * A statement of account is the document that answers "what does this
 * family owe in total?" — previous balance, the period's activity, and
 * the closing balance.
 *
 * **It restates; it does not re-charge.** EdForge bills open-item: every
 * invoice is its own collectible, payments are allocated to a named
 * invoice, and the duplicate guard is scoped per (student, period, fee).
 * Folding arrears into a new *invoice* would post a second ledger debit
 * for money already debited and leave two documents demanding the same
 * rupees. The statement reports the balance; the underlying invoices stay
 * the things that are actually owed.
 *
 * `previousBalance` is the ledger's running balance immediately before
 * `periodFrom`, so `previousBalance + periodCharges − periodPayments`
 * reconciles to `closingBalance` by construction.
 */
export const statementLineSchema = z.object({
  /** The day the entry was posted; statement periods select on it. */
  date: z.string(),
  /** FIN-6.4: the day the charge belongs to when it differs, e.g. a previous balance's as-of date. */
  effectiveDate: z.string().optional(),
  /**
   * The day a payment was received, on its payment and discount lines, when it
   * is not `date` (the day it was recorded, which orders the lines).
   */
  receivedDate: z.string().optional(),
  entryType: ledgerEntryTypeEnum,
  referenceId: z.string(),
  description: z.string(),
  /** Signed, as on the ledger entry — see `studentLedgerEntrySchema`. */
  debit: z.number(),
  credit: z.number(),
  /** Running account balance AFTER this entry. */
  balance: z.number(),
  /** The ledger entry; lines are in the order entries were written. */
  entryId: z.string().optional(),
  createdAt: z.string().optional(),
});

export type StatementLine = z.infer<typeof statementLineSchema>;

export const accountStatementResponseSchema = z.object({
  accountId: uuidSchema,
  studentId: uuidSchema,
  schoolId: uuidSchema,
  studentName: z.string(),
  /** Authoritative full name from academics; absent when enrollment data is missing. */
  studentFullName: z.string().optional(),
  /** The class section letter, when `classSectionYear` asked for it (#2673). */
  classSection: z.string().optional(),
  gradeLevel: z.string().optional(),

  /** Tenant's default currency, from WorkspaceSettings. */
  currency: z.string(),

  periodFrom: z.string(),
  periodTo: z.string(),

  /** Ledger running balance immediately before `periodFrom`. */
  previousBalance: z.number(),
  lines: z.array(statementLineSchema),
  periodCharges: z.number(),
  periodPayments: z.number(),
  closingBalance: z.number(),

  /**
   * FIN-8.1 (D-11): the period totals split by kind, signed as on the ledger
   * (a reversal is negative on the side it reverses), so
   *
   *     periodCharges  = grossCharges  + adjustments + writeOffs
   *     periodPayments = grossReceipts + creditAdjustments + voids + refunds
   *
   * hold to the paisa. `grossCharges` is invoices issued plus any opening
   * balance posted in the period; `adjustments` is every other change to a
   * charge (cancellations, charge reductions, credit notes, opening-balance
   * revisions), usually negative. `creditAdjustments` is a reduction written
   * on the credit side that is not a payment: a downward opening-balance
   * revision from before FIN-6.2. `voids` and `refunds` are zero or negative.
   * Absent from servers older than FIN-8.1.
   */
  grossCharges: z.number().optional(),
  adjustments: z.number().optional(),
  writeOffs: z.number().optional(),
  grossReceipts: z.number().optional(),
  creditAdjustments: z.number().optional(),
  voids: z.number().optional(),
  refunds: z.number().optional(),

  /**
   * How much of the pre-EdForge carry-forward is still unsettled. Sparse —
   * absent on accounts that never had an opening balance set.
   */
  openingBalanceRemaining: z.number().optional(),

  /**
   * The server could not read all the activity it needed.
   *
   * Not merely "`lines` is short": the period walk and the post-period sweep
   * share this flag, and an incomplete post-period sweep shifts
   * `closingBalance` — and therefore `previousBalance` with it. When this is
   * true, treat every figure as provisional, not just the line list.
   */
  truncated: z.boolean(),
  generatedAt: z.string(),
  /**
   * FIN-8.4: the school's calendar day (`YYYY-MM-DD`, tenant timezone) on
   * which the statement was generated — the date a parent should read, where
   * `generatedAt` is a UTC instant. Absent from servers older than FIN-8.4.
   */
  statementDate: z.string().optional(),
});

export type AccountStatement = z.infer<typeof accountStatementResponseSchema>;
