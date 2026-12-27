/**
 * Standardized error codes for the Finance service.
 *
 * Frontend can map these codes to i18n translation keys for localized messages.
 * Usage: throw new BadRequestException({ code: FinanceErrors.INVOICE_NOT_PAYABLE, message: '...' })
 */
export const FinanceErrors = {
  // Access: the route needs TenantAdmin or a finance-staff role at the school.
  FINANCE_STAFF_REQUIRED: 'FINANCE_STAFF_REQUIRED',
  // #2366 — a several-bill online payment is the family's own.
  FINANCE_FAMILY_PAYER_REQUIRED: 'FINANCE_FAMILY_PAYER_REQUIRED',
  // The student belongs to another school than the one in the URL (F-19).
  STUDENT_NOT_IN_SCHOOL: 'STUDENT_NOT_IN_SCHOOL',
  // Identity or academics could not be reached; nothing was written. Retry.
  IDENTITY_UNAVAILABLE: 'IDENTITY_UNAVAILABLE',

  // Invoice errors
  INVOICE_NOT_FOUND: 'INVOICE_NOT_FOUND',
  INVOICE_NOT_PAYABLE: 'INVOICE_NOT_PAYABLE',
  INVOICE_ALREADY_PAID: 'INVOICE_ALREADY_PAID',
  INVOICE_CANCELLED: 'INVOICE_CANCELLED',
  INVOICE_STATUS_TRANSITION: 'INVOICE_STATUS_TRANSITION',
  // An ad-hoc line named like a previous balance: arrears already sit in
  // receivables from the invoice that raised them, so billing them again
  // would charge them twice.
  ARREARS_NOT_BILLABLE: 'ARREARS_NOT_BILLABLE',

  // Payment errors
  PAYMENT_NOT_FOUND: 'PAYMENT_NOT_FOUND',
  PAYMENT_EXCEEDS_DUE: 'PAYMENT_EXCEEDS_DUE',
  // Pilot PD.2.3 — supersedes PAYMENT_EXCEEDS_DUE for accounts with an
  // active opening balance. Raised when payment.amount exceeds the SUM of
  // invoice.amountDue + (openingBalance − openingBalanceSettled). Carries
  // `{ invoiceDue, openingRemaining }` in params for the UI to render the
  // breakdown ("you can pay up to NPR X against the invoice or NPR Y
  // against previous dues").
  PAYMENT_EXCEEDS_ALLOCATABLE: 'PAYMENT_EXCEEDS_ALLOCATABLE',
  PAYMENT_CURRENCY_MISMATCH: 'PAYMENT_CURRENCY_MISMATCH',
  PAYMENT_VOID_NOT_COMPLETED: 'PAYMENT_VOID_NOT_COMPLETED',
  // #1505 — clearance applies to a completed cheque payment only.
  PAYMENT_NOT_A_CHEQUE: 'PAYMENT_NOT_A_CHEQUE',
  // #1505 — a cleared or bounced cheque is settled; the bank's answer is not reopened here.
  CHEQUE_ALREADY_SETTLED: 'CHEQUE_ALREADY_SETTLED',
  /** A receipt was asked for a payment that never completed (pending, failed, or cancelled unpaid). */
  RECEIPT_NOT_AVAILABLE: 'RECEIPT_NOT_AVAILABLE',
  PAYMENT_IDEMPOTENCY_KEY_VOIDED: 'PAYMENT_IDEMPOTENCY_KEY_VOIDED',
  /** FIN-3.9 / FIN-3.4 / FIN-3.6: an idempotency key reused for a different request. */
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  /** FIN-3.3 — a payment dated after the school's today. */
  PAYMENT_DATE_IN_FUTURE: 'PAYMENT_DATE_IN_FUTURE',
  PAYMENT_REFUND_NOT_ELIGIBLE: 'PAYMENT_REFUND_NOT_ELIGIBLE',
  PAYMENT_REFUND_EXCEEDS_AMOUNT: 'PAYMENT_REFUND_EXCEEDS_AMOUNT',
  // Pilot PD.2 Phase C SPEC-2 fix — split-payment partial refunds
  // require pro-rata math across invoice + opening allocations that
  // is out of V1 scope. V1 supports FULL refunds on split payments
  // (entire payment reversed; both portions returned). For partial,
  // operator workaround: void + re-record at the desired amount.
  PAYMENT_REFUND_SPLIT_PARTIAL_UNSUPPORTED: 'PAYMENT_REFUND_SPLIT_PARTIAL_UNSUPPORTED',
  // A payment with no invoice of its own that settled a previous (opening)
  // balance can be voided but not refunded: refund reverses invoices only,
  // and would leave the balance marked settled.
  PAYMENT_REFUND_PREVIOUS_BALANCE_UNSUPPORTED: 'PAYMENT_REFUND_PREVIOUS_BALANCE_UNSUPPORTED',
  // Pilot PD.2 Phase C CORR-2 — defensive guard for the impossible-today
  // case where allocation planning produces zero applications. Surfaces
  // as an early 400 instead of a generic runtime Error from the composite
  // ledger helper.
  NO_ALLOCATABLE_TARGETS: 'NO_ALLOCATABLE_TARGETS',
  // Pilot PD.2 Phase C CONC-7 — payment chronology guard. Rejects manual
  // back-dating that would record a payment BEFORE the account's
  // opening-balance effective date (operator-supplied `openingBalanceAsOf`).
  PAYMENT_PAID_DATE_BEFORE_OPENING_AS_OF: 'PAYMENT_PAID_DATE_BEFORE_OPENING_AS_OF',
  // FIN-6.1 (F-04): a previous balance cannot be revised below what has
  // already been collected against it.
  OPENING_BALANCE_BELOW_SETTLED: 'OPENING_BALANCE_BELOW_SETTLED',
  // FIN-6.3 (D-10, F-13): setting a previous balance on an account EdForge has
  // already invoiced or collected on needs confirmExistingHistory and a note.
  OPENING_BALANCE_HAS_HISTORY: 'OPENING_BALANCE_HAS_HISTORY',
  OPENING_BALANCE_NOTE_REQUIRED: 'OPENING_BALANCE_NOTE_REQUIRED',
  PAYMENT_SESSION_NOT_FOUND: 'PAYMENT_SESSION_NOT_FOUND',
  // EPIC-FB FB-4.4 — multi-target amountDue coherence. Raised as a 409
  // when a requested per-invoice allocation exceeds that invoice's
  // CURRENT amountDue (the operator's view is stale — someone else paid
  // in between). Carries { invoiceId, invoiceNumber, allocated, amountDue }.
  PAYMENT_APPLICATION_EXCEEDS_DUE: 'PAYMENT_APPLICATION_EXCEEDS_DUE',
  INVALID_PAYMENT_APPLICATIONS: 'INVALID_PAYMENT_APPLICATIONS',
  AGREEMENT_VERSION_TOO_LARGE: 'AGREEMENT_VERSION_TOO_LARGE',
  // A financial re-version of a billed fixed_total that covers more fee
  // types or raises a student's amount: the term lock would refuse it.
  AGREEMENT_REVERSION_AFTER_BILLING: 'AGREEMENT_REVERSION_AFTER_BILLING',
  // EPIC-FB FB-4.5 — refunds on multi-target family payments are
  // all-or-nothing in V1 (pro-rata partials across N invoices are V1.5).
  PAYMENT_REFUND_MULTI_TARGET_PARTIAL_UNSUPPORTED: 'PAYMENT_REFUND_MULTI_TARGET_PARTIAL_UNSUPPORTED',
  // Review NOTE-B — on a multi-target payment the refund's dto.invoiceId
  // drives studentId attribution (and the credit note); it must be one of
  // THIS payment's target invoiceIds, or the refund silently mis-attributes
  // to an unrelated student.
  INVALID_REFUND_TARGET: 'INVALID_REFUND_TARGET',

  // Family billing — EPIC-FB FB-4.6
  FAMILY_NOT_FOUND: 'FAMILY_NOT_FOUND',
  // The academics member-enumeration API is unavailable (route not yet
  // deployed or academics down). Distinct from FAMILY_NOT_FOUND so the
  // client can tell "no such family" from "can't resolve members".
  FAMILY_MEMBERS_UNAVAILABLE: 'FAMILY_MEMBERS_UNAVAILABLE',
  // A bulk-invoice grade selection could not read a grade's students from
  // academics. Refused (503, retryable) rather than billing a batch that is
  // silently missing that grade.
  STUDENT_ROSTER_UNAVAILABLE: 'STUDENT_ROSTER_UNAVAILABLE',
  // A requested fee is limited to some enrollment types and the students'
  // enrollment types could not be read from academics. Refused (503) rather
  // than billing the fee to every student.
  ENROLLMENT_TYPES_UNAVAILABLE: 'ENROLLMENT_TYPES_UNAVAILABLE',
  // Pro-rating a mid-year joiner needs the academic year and the student's
  // enrollment for it; when either read fails the invoice is refused (503),
  // never billed in full.
  PRO_RATE_LOOKUP_UNAVAILABLE: 'PRO_RATE_LOOKUP_UNAVAILABLE',
  // The billed month or quarter ended before the student joined.
  BILLED_BEFORE_JOINING: 'BILLED_BEFORE_JOINING',
  // The student's enrollment for the year starts after the year ends.
  JOIN_DATE_OUTSIDE_YEAR: 'JOIN_DATE_OUTSIDE_YEAR',
  // A mid-year joiner's monthly or quarterly fee needs a billing period that
  // names a month or a term.
  BILLING_PERIOD_NOT_MAPPED: 'BILLING_PERIOD_NOT_MAPPED',
  // A fee structure identical to an active one (same year, name, type,
  // amount, frequency and grades) already exists. The 409 names it.
  FEE_STRUCTURE_DUPLICATE: 'FEE_STRUCTURE_DUPLICATE',
  DISCOUNT_RULE_TYPE_NOT_SUPPORTED: 'DISCOUNT_RULE_TYPE_NOT_SUPPORTED',
  DISCOUNT_RULE_STUDENT_NOT_IN_SCHOOL: 'DISCOUNT_RULE_STUDENT_NOT_IN_SCHOOL',
  DISCOUNT_RULE_NOT_FOUND: 'DISCOUNT_RULE_NOT_FOUND',
  DISCOUNT_EXCEEDS_LINE: 'DISCOUNT_EXCEEDS_LINE',
  INVOICE_TOTAL_NEGATIVE: 'INVOICE_TOTAL_NEGATIVE',
  BILLING_PERIOD_REQUIRED: 'BILLING_PERIOD_REQUIRED',
  GRADE_LEVEL_REQUIRED: 'GRADE_LEVEL_REQUIRED',
  INVOICE_HAS_PAYMENTS: 'INVOICE_HAS_PAYMENTS',
  DUPLICATE_INVOICE_NUMBER: 'DUPLICATE_INVOICE_NUMBER',

  // Gateway errors
  GATEWAY_NOT_FOUND: 'GATEWAY_NOT_FOUND',
  GATEWAY_NOT_ENABLED: 'GATEWAY_NOT_ENABLED',
  GATEWAY_VERIFICATION_FAILED: 'GATEWAY_VERIFICATION_FAILED',
  GATEWAY_AMOUNT_MISMATCH: 'GATEWAY_AMOUNT_MISMATCH',
  GATEWAY_CONFIG_INVALID: 'GATEWAY_CONFIG_INVALID',
  GATEWAY_CREDENTIALS_MISSING: 'GATEWAY_CREDENTIALS_MISSING',
  // #2358 — a counter payment by a method the school switched off.
  COUNTER_METHOD_DISABLED: 'COUNTER_METHOD_DISABLED',
  // #2358 — a school payment setting only TenantAdmin, Principal or Accountant changes.
  FINANCE_SETTINGS_EDITOR_REQUIRED: 'FINANCE_SETTINGS_EDITOR_REQUIRED',
  MONTH_NOT_BILLED: 'MONTH_NOT_BILLED',
  FEE_AMOUNT_REQUIRED: 'FEE_AMOUNT_REQUIRED',
  FEE_AMOUNT_NOT_ALLOWED: 'FEE_AMOUNT_NOT_ALLOWED',
  VARYING_FEE_OWN_BILL: 'VARYING_FEE_OWN_BILL',
  VARYING_FEE_PERIOD_REQUIRED: 'VARYING_FEE_PERIOD_REQUIRED',
  VARYING_FEE_INVALID: 'VARYING_FEE_INVALID',

  // Fee structure errors
  FEE_STRUCTURE_NOT_FOUND: 'FEE_STRUCTURE_NOT_FOUND',
  FEE_STRUCTURE_NOT_BILLABLE: 'FEE_STRUCTURE_NOT_BILLABLE',
  // #1589 — opt-in fee structures and student fee assignments.
  // Assigning students to a fee that bills by grade.
  FEE_NOT_OPT_IN: 'FEE_NOT_OPT_IN',
  // #1948 — fee targeting by a saved academics group
  FEE_GROUP_NOT_FOUND: 'FEE_GROUP_NOT_FOUND',
  FEE_GROUP_TOO_LARGE: 'FEE_GROUP_TOO_LARGE',
  // An invoice names an opt-in fee the student is not assigned on the billing date.
  FEE_NOT_ASSIGNED: 'FEE_NOT_ASSIGNED',
  FEE_ASSIGNMENT_NOT_FOUND: 'FEE_ASSIGNMENT_NOT_FOUND',
  HOSTEL_FEE_INVALID: 'HOSTEL_FEE_INVALID',
  TRANSPORT_FEE_INVALID: 'TRANSPORT_FEE_INVALID',
  // The fee is retired or replaced, or changed since it was read, so it can't
  // take a price change or be made active again.
  FEE_STRUCTURE_NOT_CURRENT: 'FEE_STRUCTURE_NOT_CURRENT',
  // #1514 — a fee that invoices were billed from is retired, not deleted (409).
  FEE_STRUCTURE_BILLED: 'FEE_STRUCTURE_BILLED',
  // #1518 — no due date typed and none of the billed fees has a dueDateRule (400).
  DUE_DATE_REQUIRED: 'DUE_DATE_REQUIRED',
  BILLING_HISTORY_TOO_LARGE: 'BILLING_HISTORY_TOO_LARGE',
  // #1512 — a price change from a future date while another is still waiting
  // for its date; cancel that one first (409).
  FEE_PRICE_CHANGE_PENDING: 'FEE_PRICE_CHANGE_PENDING',
  // #1512 — the fee was already billed for a period on or after the new
  // price's date, so that bill would keep the old price (409).
  FEE_PRICE_CHANGE_BILLED: 'FEE_PRICE_CHANGE_BILLED',
  // #1512 — the fee's price changes on a date and the billing period does not
  // name a month or term of the year, so the price in force is unknown (400).
  FEE_PRICE_PERIOD_UNKNOWN: 'FEE_PRICE_PERIOD_UNKNOWN',
  // The bill's academic year is not one of the school's dated years, so a named month or term cannot be placed in it.
  FEE_PRICE_YEAR_UNKNOWN: 'FEE_PRICE_YEAR_UNKNOWN',

  // Account errors
  ACCOUNT_NOT_FOUND: 'ACCOUNT_NOT_FOUND',
  ACCOUNT_MISSING_FOR_POSTED_INVOICE: 'ACCOUNT_MISSING_FOR_POSTED_INVOICE',
  STATEMENT_INVALID_PERIOD: 'STATEMENT_INVALID_PERIOD',
  // 422: the period has more lines than one PDF renders inside the gateway
  // timeout. Carries { lineCount, maxLines }; the JSON statement still loads.
  STATEMENT_TOO_LONG: 'STATEMENT_TOO_LONG',
  PAYMENTS_SUMMARY_INVALID_PERIOD: 'PAYMENTS_SUMMARY_INVALID_PERIOD',

  // Credit note errors
  CREDIT_NOTE_NOT_FOUND: 'CREDIT_NOTE_NOT_FOUND',
  // Only an active credit note can be applied.
  CREDIT_NOTE_NOT_ACTIVE: 'CREDIT_NOTE_NOT_ACTIVE',
  // More than the note has left.
  CREDIT_NOTE_BALANCE_EXCEEDED: 'CREDIT_NOTE_BALANCE_EXCEEDED',
  // A credit note applies only to its own student's invoices.
  CREDIT_NOTE_STUDENT_MISMATCH: 'CREDIT_NOTE_STUDENT_MISMATCH',
  // A credit note applies only in the invoice's currency.
  CREDIT_NOTE_CURRENCY_MISMATCH: 'CREDIT_NOTE_CURRENCY_MISMATCH',
  // A bulk issue named more invoices than one request may carry; split the list.
  BULK_ISSUE_TOO_MANY: 'BULK_ISSUE_TOO_MANY',
  // #2212 — the school's currency could not be read; nothing is written in a guessed one.
  TENANT_CURRENCY_UNKNOWN: 'TENANT_CURRENCY_UNKNOWN',
  // A request named a currency other than the school's.
  TENANT_CURRENCY_MISMATCH: 'TENANT_CURRENCY_MISMATCH',
  // Before its effectiveDate, in the school's time zone.
  CREDIT_NOTE_NOT_EFFECTIVE: 'CREDIT_NOTE_NOT_EFFECTIVE',
  // After its expiryDate, in the school's time zone.
  CREDIT_NOTE_EXPIRED: 'CREDIT_NOTE_EXPIRED',
  // V1 applies only scholarship, grant and fee_waiver notes.
  CREDIT_NOTE_TYPE_NOT_APPLICABLE: 'CREDIT_NOTE_TYPE_NOT_APPLICABLE',
  // FIN-5.5 — charge adjustments are off (FINANCE_CHARGE_ADJUSTMENTS_ENABLED).
  CHARGE_ADJUSTMENTS_DISABLED: 'CHARGE_ADJUSTMENTS_DISABLED',
  // Only an issued, partially paid or overdue invoice's charge can be lowered.
  INVOICE_NOT_ADJUSTABLE: 'INVOICE_NOT_ADJUSTABLE',
  // An adjustment may lower the charge by at most what is still due.
  ADJUSTMENT_EXCEEDS_AMOUNT_DUE: 'ADJUSTMENT_EXCEEDS_AMOUNT_DUE',
  // #1484 — counter discounts are off (FINANCE_COUNTER_DISCOUNTS_ENABLED).
  COUNTER_DISCOUNTS_DISABLED: 'COUNTER_DISCOUNTS_DISABLED',
  // A counter discount names a line the invoice does not have.
  DISCOUNT_LINE_NOT_FOUND: 'DISCOUNT_LINE_NOT_FOUND',
  // Only fee-structure lines take a counter discount (not custom or agreement lines).
  DISCOUNT_LINE_NOT_ELIGIBLE: 'DISCOUNT_LINE_NOT_ELIGIBLE',
  // Counter discounts on an invoice may take off at most what is still due.
  DISCOUNT_EXCEEDS_AMOUNT_DUE: 'DISCOUNT_EXCEEDS_AMOUNT_DUE',
  // Only an issued, partially paid or overdue invoice takes a counter discount.
  INVOICE_NOT_DISCOUNTABLE: 'INVOICE_NOT_DISCOUNTABLE',
  // FIN-5.7 — a "price reduced" refund needs a payment that went to one invoice.
  REFUND_ADJUSTMENT_SINGLE_INVOICE_ONLY: 'REFUND_ADJUSTMENT_SINGLE_INVOICE_ONLY',
  // A cancel or write-off that must say why (FIN-5.10 part-paid write-off; FIN-5.3 all).
  STATUS_CHANGE_REASON_REQUIRED: 'STATUS_CHANGE_REASON_REQUIRED',
  // Concessions (write-off, overdue cancel, charge adjustment, price-reduced
  // refund, credit-note create, reversal on a written-off invoice) need a
  // Principal (or a TenantAdmin while finMoneyApprovals is off); `params.action` names which one.
  APPROVER_REQUIRED: 'APPROVER_REQUIRED',
  // A refund request is completed only after its payment was refunded.
  REFUND_REQUEST_EXCEEDS_REFUNDABLE: 'REFUND_REQUEST_EXCEEDS_REFUNDABLE',
  REFUND_REQUEST_PAYMENT_NOT_REFUNDED: 'REFUND_REQUEST_PAYMENT_NOT_REFUNDED',
  /** #655 — a direct refund is refused while a refund request is open on the payment. */
  REFUND_REQUEST_OPEN: 'REFUND_REQUEST_OPEN',
  /** #655 — completing would pay again: a refund after the request was raised names no request. */
  REFUND_REQUEST_UNTIED_REFUND: 'REFUND_REQUEST_UNTIED_REFUND',
  /** #655 — the money for this request was already returned, so it is completed, not closed. */
  REFUND_REQUEST_ALREADY_PAID: 'REFUND_REQUEST_ALREADY_PAID',
  // #2363 — one bill on a refund request asks more than that bill can still give back.
  REFUND_REQUEST_BILL_EXCEEDS: 'REFUND_REQUEST_BILL_EXCEEDS',
  // #2363 — a refund request names one bill (invoiceId + amount) or several (bills + returnMethod), never a mix.
  REFUND_REQUEST_SHAPE_INVALID: 'REFUND_REQUEST_SHAPE_INVALID',
  // #2363 — refund legs named for a payment do not match its bills or add up to the refund.
  PAYMENT_REFUND_LEGS_INVALID: 'PAYMENT_REFUND_LEGS_INVALID',
  // FIN-7.1 — the user who asked for a refund cannot approve it.
  SELF_APPROVAL: 'SELF_APPROVAL',

  // Billing agreement errors — EPIC-FB Sprint FB-2/FB-3
  AGREEMENT_NOT_FOUND: 'AGREEMENT_NOT_FOUND',
  AGREEMENT_INVALID_TRANSITION: 'AGREEMENT_INVALID_TRANSITION',
  AGREEMENT_STUDENT_NOT_ENROLLED: 'AGREEMENT_STUDENT_NOT_ENROLLED',
  AGREEMENT_STUDENT_NOT_IN_FAMILY: 'AGREEMENT_STUDENT_NOT_IN_FAMILY',
  // FIN-AG.1 (AG-D8) — refused agreement dates, on create, amend, version and activate.
  AGREEMENT_DATE_OUT_OF_RANGE: 'AGREEMENT_DATE_OUT_OF_RANGE',
  AGREEMENT_DATE_ORDER: 'AGREEMENT_DATE_ORDER',
  AGREEMENT_TERM_TOO_LONG: 'AGREEMENT_TERM_TOO_LONG',
  AGREEMENT_ALREADY_ENDED: 'AGREEMENT_ALREADY_ENDED',
  // A date more than two years from the school's today: re-submit with
  // acknowledgeDateWarning: true (warning-with-acknowledgement, not a refusal).
  AGREEMENT_DATE_WARNING: 'AGREEMENT_DATE_WARNING',
  // Raised (a) advisorily at draft-create when a member student already has
  // a non-terminal agreement with an overlapping window (FB-2.5), and
  // (b) bindingly at activation when a lock conditional put fails (FB-3.5).
  AGREEMENT_OVERLAP: 'AGREEMENT_OVERLAP',
  // Activation found open standard invoices covering the agreement's
  // coveredFeeTypes; operator must acknowledge (FB-3.5 warning-with-listing).
  CONFLICTING_OPEN_INVOICES: 'CONFLICTING_OPEN_INVOICES',
  // FB-3.4 generation-time guard: this agreement already priced an
  // invoice for the student this term. Agreements bill ONCE per term per
  // student (owner decision 2026-07-05, review F4) — ANY live
  // (non-cancelled / non-written-off) invoice carrying the agreementId
  // conflicts, regardless of billingPeriod label. Pass overrideAgreement
  // to bill standard fees anyway (billing:manage).
  AGREEMENT_ACTIVE: 'AGREEMENT_ACTIVE',
  // FIN-AG.6 (AG-D4) — an override once the chain priced the fee this term
  // would bill it twice; and every override needs a typed reason.
  AGREEMENT_ALREADY_PRICED: 'AGREEMENT_ALREADY_PRICED',
  AGREEMENT_OVERRIDE_REASON_REQUIRED: 'AGREEMENT_OVERRIDE_REASON_REQUIRED',
  // FIN-AG.7 — issuing a catalog-priced draft whose fee types an active agreement covers.
  AGREEMENT_COVERS_DRAFT: 'AGREEMENT_COVERS_DRAFT',
  // FIN-AG.8 (AG-D3) — a live agreement invoice already covers the fee for the
  // year (or period); it is not billed again at catalog, even after a cancel.
  FEE_PRICED_BY_AGREEMENT: 'FEE_PRICED_BY_AGREEMENT',
  // AG-D11 — the agreement covers a fee type the school taxes (400).
  AGREEMENT_COVERS_TAXED_FEE: 'AGREEMENT_COVERS_TAXED_FEE',
  // Review F2 — the per-student GSI2 invoice scan hit the pagination
  // safety cap (25 pages × 100 rows) before exhausting the partition;
  // automated conflict/duplicate checking cannot be trusted, so the
  // operation aborts for manual staff review instead of silently passing.
  INVOICE_SCAN_LIMIT_EXCEEDED: 'INVOICE_SCAN_LIMIT_EXCEEDED',

  // Concurrency
  CONCURRENT_UPDATE: 'CONCURRENT_UPDATE',
  // A list cursor that does not belong to the list it was sent to.
  INVALID_CURSOR: 'INVALID_CURSOR',
  // A list date bound that is not a YYYY-MM-DD date, or a `from` after its `to`.
  INVALID_DATE: 'INVALID_DATE',
  INVALID_DATE_RANGE: 'INVALID_DATE_RANGE',
  INVALID_ACTION: 'INVALID_ACTION',
  // A value of an invoice `status` list that is not an invoice status.
  INVALID_INVOICE_STATUS: 'INVALID_INVOICE_STATUS',
  // A fee-structure usage request without its year, or with a year id the school does not have.
  ACADEMIC_YEAR_REQUIRED: 'ACADEMIC_YEAR_REQUIRED',
  ACADEMIC_YEAR_NOT_FOUND: 'ACADEMIC_YEAR_NOT_FOUND',
  // A student-accounts `enrollment` filter other than `active`.
  INVALID_ENROLLMENT_FILTER: 'INVALID_ENROLLMENT_FILTER',
  INVALID_YEAR_COPY: 'INVALID_YEAR_COPY',
  INVALID_VIEW: 'INVALID_VIEW',
  DRAWER_ALREADY_CLOSED: 'DRAWER_ALREADY_CLOSED',
  DRAWER_DAY_IN_FUTURE: 'DRAWER_DAY_IN_FUTURE',
  STANDARD_FEES_UNAVAILABLE: 'STANDARD_FEES_UNAVAILABLE',
  AGREEMENT_HAS_OPEN_BALANCE: 'AGREEMENT_HAS_OPEN_BALANCE',
  AGREEMENT_MISTAKE_AFTER_BILLING: 'AGREEMENT_MISTAKE_AFTER_BILLING',
  PAID_AHEAD_DECISION_REQUIRED: 'PAID_AHEAD_DECISION_REQUIRED',
  // #1489 — an agreement change dated on or before a bill the chain already priced.
  CHANGE_BEFORE_LAST_BILL: 'CHANGE_BEFORE_LAST_BILL',
  AGREEMENT_CHANGE_REASON_REQUIRED: 'AGREEMENT_CHANGE_REASON_REQUIRED',
  // The pricing agreement row changed between the read and the invoice's transaction.
  AGREEMENT_CHANGED_DURING_BILLING: 'AGREEMENT_CHANGED_DURING_BILLING',
  // A payment list given more than one of studentId, familyId and search.
  PAYMENT_FILTER_CONFLICT: 'PAYMENT_FILTER_CONFLICT',
  INVALID_TARGET_KIND: 'INVALID_TARGET_KIND',
  // One change would touch more records than a single DynamoDB transaction holds (100).
  TRANSACTION_TOO_LARGE: 'TRANSACTION_TOO_LARGE',
  // A route behind a finance runtime switch that is off for the tenant (404).
  FEATURE_DISABLED: 'FEATURE_DISABLED',
  // GET /finance/flags/my from a family member, or a user with no staff role at the school (403).
  SWITCHES_STAFF_ONLY: 'SWITCHES_STAFF_ONLY',
  // #2362 — the billed-twice decisions need Accountant or TenantAdmin to write, and Principal to read; never VicePrincipal.
  BILLED_TWICE_ROLE_REQUIRED: 'BILLED_TWICE_ROLE_REQUIRED',
  // #2362 — the invoices named are not one fee repeated for one student on live invoices.
  BILLED_TWICE_NOT_A_PAIR: 'BILLED_TWICE_NOT_A_PAIR',
  BILLED_TWICE_REQUEST_WAITING: 'BILLED_TWICE_REQUEST_WAITING',

  // #2357 (finMoneyApprovals) — money that lowers what a family owes or
  // reverses a payment. `params.kind` names the kind.
  // The caller may ask, not act: send a request (`params.ask` names the route).
  MONEY_APPROVAL_REQUIRED: 'MONEY_APPROVAL_REQUIRED',
  // The caller's role has no path to this kind (a vice principal, except plans).
  MONEY_ACTION_NOT_ALLOWED: 'MONEY_ACTION_NOT_ALLOWED',
  // Only the person who asked can withdraw a request.
  MONEY_REQUEST_NOT_REQUESTER: 'MONEY_REQUEST_NOT_REQUESTER',
  MONEY_REQUEST_NOT_FOUND: 'MONEY_REQUEST_NOT_FOUND',
  // The request is no longer waiting (approved, declined, withdrawn or being approved).
  MONEY_REQUEST_NOT_PENDING: 'MONEY_REQUEST_NOT_PENDING',
  // Another request for the same invoice or payment is still waiting.
  MONEY_REQUEST_ALREADY_OPEN: 'MONEY_REQUEST_ALREADY_OPEN',
  // An idempotency key reused with a different body.
  MONEY_REQUEST_KEY_REUSED: 'MONEY_REQUEST_KEY_REUSED',
  // The request cannot act on this target (draft invoice, paid invoice, payment not completed...).
  MONEY_REQUEST_TARGET_INVALID: 'MONEY_REQUEST_TARGET_INVALID',
  // A payment from today, before the day's close, is voided directly; no request is needed.
  PAYMENT_VOID_NEEDS_NO_APPROVAL: 'PAYMENT_VOID_NEEDS_NO_APPROVAL',
  DISCOUNT_RULE_CHANGE_NEEDS_NO_APPROVAL: 'DISCOUNT_RULE_CHANGE_NEEDS_NO_APPROVAL',
  // The plan waits for the family's agreement, or was already agreed.
  INSTALMENT_PLAN_NOT_AWAITING_FAMILY: 'INSTALMENT_PLAN_NOT_AWAITING_FAMILY',
} as const;

export type FinanceErrorCode = typeof FinanceErrors[keyof typeof FinanceErrors];
