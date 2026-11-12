# EdForge Finance Module — Accounting, Architecture and Integrity Audit

**Date:** 2026-11-12 · **Scope:** `server/application/microservices/finance`, finance contracts in
`packages/shared-types`, the statement template in `packages/pdf-renderer`, the finance MFE in
`edforge-saas-frontend/apps/finance`, and the sample statement PDF dated 2026-11-11.
**Method:** source reading (control flow, not names), independent recomputation of the PDF in integer
paisa, and executable tests that drive the real services against a local DynamoDB.
**Nothing was changed** in service code, data, or infrastructure. One test file was added.

**Round 2 (same day):** live evidence from the internal-dev tenant on the deployed system — see
[§14](#14-round-2--live-evidence-from-the-internal-dev-tenant). It settles U-1, U-3, U-4, U-5 and U-9
and adds F-17 to F-20.

Companion artifact: [`server/application/test/integration/finance-audit-characterization.integration.spec.ts`](../../server/application/test/integration/finance-audit-characterization.integration.spec.ts)
— 20 tests: 12 pin behaviour found sound or policy-dependent, 8 are `it.failing` reproductions of findings below.

Evidence labels used throughout:

| Label | Meaning |
|---|---|
| **Executed** | Reproduced by a test in the companion spec against real DynamoDB Local 3.3.2 |
| **Read** | Traced end to end in source; not executed |
| **PDF** | Established from the sample statement alone; no access to the underlying rows |
| **Unverified** | Hypothesis; needs data or a decision |

Path prefix `F/` = `server/application/microservices/finance/src/`.

---

## 1. Executive summary

**The receivables core is sound and should be kept.** EdForge keeps an append-only, single-entry
student receivables ledger. Every balance movement is one DynamoDB transaction that writes the ledger
row(s), the invoice or payment row, and a version-checked account update together. Reversals are new
rows with negative amounts; nothing posted is edited or deleted. Statements are summed forward from the
ledger and cross-checked against the account. Executed tests confirm that issue, part-payment, payment,
void, cancel and write-off keep three independent figures equal at every step: Σ ledger, account
balance, and Σ open documents. Two cashiers paying one invoice at the same instant produce one payment.

**It is not yet fit for real school money.** Four things stand in the way, in this order:

1. **Identity claims that authorise everything are user-editable in the pool configuration (S-01, Critical).**
   Confirmed in infrastructure code; the deployed pool was not inspected. Details are deliberately not
   in this file.
2. **Parents hold `billing:create`, and four write routes check nothing else (S-02, High).** A parent
   can create an active discount rule that is applied to every later invoice.
3. **There is no way to reduce a charge on a live invoice (F-01, High).** A refund only undoes the
   payment, so "price reduced, refunding the difference" leaves the family owing the refunded amount
   again. This is what the sample statement shows.
4. **Money movements leave no durable audit record (S-04, High)**, and nothing separates the person who
   refunds from the person who approves (S-05).

Billing has two over/under-billing defects read in code but not executed (F-08 negative invoice totals,
F-09 pro-rating erased by a sibling rule). The remaining findings are medium or low.

**The sample statement** is arithmetically exact (38 rows, 0 mismatches) and reconciles to open
documents. Its unusual features are explained in §5: the row order is a defect already fixed in the
repository on 2026-11-12; the 2,000 "carry-forward" is a separate ledger entry from the 20,000 previous
balance; the refunds raise the balance because of F-01.

---

## 2. Architecture discovery

### 2.1 Shape

NestJS on Lambda, one DynamoDB table per tier (`PK tenantId`, `SK entityKey`), 13 GSIs of which finance
uses GSI1 (school scope), GSI2 (student scope), GSI3, GSI14, GSI15. No relational database, no
migrations. Tenant scoping is IAM ABAC: each request assumes a role tagged with the JWT's tenant and
`dynamodb:LeadingKeys` restricts base-table access to that partition.

| Area | Files | Role |
|---|---|---|
| Fee configuration | `F/fee-structures/*`, `F/discount-rules/*` | Fee rows (type, frequency, grades, year); amount edits create a new version |
| Invoicing | `F/invoices/invoices.service.ts` (5,314 lines) | Generate (single, bulk, enrollment), issue, cancel, write-off, PDF |
| Payments | `F/payments/payments.service.ts` (3,117 lines) | Manual payments, allocation, void, refund, receipts, gateway stubs |
| Accounts and ledger | `F/student-accounts/student-accounts.service.ts`, `F/common/entities/ledger-entry.entity.ts` | Billing account, ledger builders, opening balance |
| Statements | `F/statements/*`, `packages/pdf-renderer/src/documents/StatementPdf.tsx` | Statement JSON and PDF |
| Refund requests | `F/refunds/*` | Approval workflow record; moves no money |
| Credit notes | `F/credit-notes/*` | Records only; `apply` is disabled |
| Agreements, family billing | `F/agreements/*`, `F/family-billing/*` | Negotiated pricing, multi-student payment |
| Background | `F/scheduled.ts`, `F/worker.ts`, `F/common/services/*` | Overdue sweep, payment sweep, bulk jobs |
| Reporting | `F/dashboard/*` | Dashboard aggregates (from invoices and payments, not the ledger) |
| Offline checks | `scripts/operations/finance-balance-reconciliation.ts`, `finance-ledger-integrity-check.ts` | Nine reconciliation invariants; run manually |

### 2.2 Data model

```
FeeStructure ──snapshot──▶ Invoice.lineItems        (amounts frozen at generation)
BillingAccount (1 per student per school)
   balance, totalPaid, version                       cached projection of the ledger
   openingBalance, openingBalanceSettled             pre-EdForge dues and how much is paid off
LedgerEntry  LEDGER#{accountId}#{uuid}               append-only: debit, credit, stored balance,
   GSI2SK LEDGER#{date}#{uuid}                       date = school-local posting day, createdAt, seq
Invoice      grandTotal, amountPaid, amountDue, status, statusHistory[]
Payment      amount, applications[] (invoice | opening_balance legs), refunds[], status
```

Ledger entry types and signs, as written by the code:

| Event | Type | Debit | Credit | Balance effect |
|---|---|---|---|---|
| Invoice issued | `invoice` | +total | | up |
| Opening balance set | `opening_balance` | +amount | | up |
| Opening balance revised | `adjustment` | +Δ if up | +\|Δ\| if down | up / down |
| Payment | `payment` | | +amount per leg | down |
| Void | `adjustment` | | −amount | up |
| Refund | `refund` | | −amount | up |
| Cancel | `adjustment` | −amountDue | | down |
| Write-off | `write_off` | −amountDue | | down |
| Void/refund on a dead invoice | both of the above | −amount | −amount | none |

Negative credits (rather than debits) are deliberate: `totalPaid` is Σ credit, so a reversal lowers it.
Negative debits for cancel/write-off are deliberate for the mirror reason: no money changed hands.

### 2.3 Transaction lifecycle (as traced)

| Operation | Entry point | Rows in one `TransactWriteItems` | Guards |
|---|---|---|---|
| Issue | `invoices.service.ts:3425` | invoice status, ledger put, account update | invoice is draft + version; account version; retried up to 5× on account conflict |
| Manual payment | `payments.service.ts:123`, `:503` | payment put, invoice update(s), ledger put per leg, account update per student, idempotency sentinel | invoice payable + version; account version; sentinel `attribute_not_exists` |
| Void | `:2318` → `:2378` | payment → `cancelled`, invoice restore(s), reversing ledger rows, account update | payment version; invoice version + status; settled counter ≥ reversal |
| Refund | `:2621` → `:2754` | payment `refunds[]` + status, same reversal items as void | as void |
| Cancel / write-off | `invoices.service.ts:3216` | invoice status + `amountDue = 0`, negative-debit ledger row, account update | transition table; versions |
| Opening balance | `student-accounts.service.ts:602` | ledger put, account update | account version |

Draft creation is a single unconditional put with no ledger effect. Domain events are published after
commit, fire-and-forget.

### 2.4 Balance calculation

- **Account balance:** read-modify-write of `balance` under an optimistic version check, in the same
  transaction as its ledger rows. `account.balance ≡ Σ(debit − credit)` by construction.
- **Invoice balance:** `amountDue = max(0, grandTotal − amountPaid)`, recomputed on every payment and
  reversal; forced to 0 on cancel/write-off.
- **Statement:** `previousBalance = Σ ledger before from`; `closing = previous + Σ debit − Σ credit`;
  each line's balance recomputed forward; a mismatch with `account.balance` is logged, not hidden
  (`F/statements/statements.service.ts:132-158`).
- **No credit balances.** A payment larger than invoice + remaining opening balance is refused
  (`payments.service.ts:206-224`). There is no advance or unapplied-payment bucket.

---

## 3. Current finance capabilities

| Capability | State | Notes |
|---|---|---|
| Fee structures, versioned amounts | Implemented | Hard delete of an unbilled-looking v1 has no usage check |
| Single, bulk, enrollment invoice generation | Implemented | Dedupe is read-then-write except for agreement invoices |
| Draft → issue with ledger posting | Implemented, atomic | |
| Line snapshots (history preserved) | Implemented | Totals never rewritten after generation |
| Tax per line | Implemented | Agreement and custom lines carry 0 tax |
| Sibling discount rules | Implemented | Scholarship, staff-child, early-payment rules are stored but never applied |
| Manual payments (cash, bank transfer, cheque) | Implemented | Cheque is a label; no clearing or dishonour state |
| Partial payment | Implemented | |
| One payment across invoices / siblings / previous balance | Implemented | Up to 20 legs, one transaction |
| Overpayment, advance, credit on account | **Missing** | Refused by design |
| Void | Implemented, atomic | |
| Refund (full; partial on single-invoice payments) | Implemented, atomic | Re-opens the receivable; see F-01 |
| Refund approval workflow | Partial | Records states; not enforced by the refund itself |
| Credit notes | Partial | Create/list/cancel only; apply disabled by owner decision (2026-11-10) |
| Invoice cancellation | Implemented | Not from `paid` |
| Write-off | Implemented | Only from `overdue` |
| Opening balance (pre-EdForge dues) | Implemented | Revision rules incomplete; see F-04 |
| Statement JSON and PDF, BS and AD dates | Implemented | Ordering fixed 2026-11-12 |
| Online gateways (eSewa, Khalti) | Dormant | Adapters unregistered; sweep schedule off |
| Recurring billing | Stub | Log-only |
| Late fees, period close, cash/bank book, general ledger | **Missing** | |
| Student withdrawal / transfer handling | Partial | Cancels drafts only; issued invoices untouched |

---

## 4. Accounting domain assessment

### 4.1 Billing

- **Source of truth for an amount owed:** the issued invoice (`grandTotal`, frozen lines) and its ledger
  debit. Fee-structure edits never reach existing invoices. This is correct.
- **Totals after issue:** cannot change. Only status, notes and due date are editable, and the status
  transitions that would change what is owed without a ledger row (`→ issued`, `→ paid`) are refused
  (**Executed**).
- **Duplicates:** prevented for the common cases by a read of the student's invoices (same period +
  fee family; annual and one-time once a year). Not atomic, and absent in four paths (F-10).
- **Backdating:** `issuedDate` and `dueDate` are client-supplied; the ledger always uses the posting
  day. Reporting period therefore follows posting, not the printed date.

### 4.2 Payments: received vs allocated vs credit

| Concept | Represented as | Assessment |
|---|---|---|
| Money received | `Payment.amount`, status `completed` | Sound |
| Money allocated | `Payment.applications[]`, mirrored by one ledger credit per leg and `invoice.amountPaid` | Sound; allocation is validated server-side, not trusted from the client |
| Money available as credit | Not represented | Policy decision D-1 |

Receipt numbers are drawn before the transaction, so a rolled-back payment leaves a gap (D-6).

### 4.3 Refunds — the four scenarios

| Scenario | Economically correct result | EdForge today |
|---|---|---|
| 1. Reduce what was billed, hand back the difference | Charge down, cash out, balance unchanged | **Not possible.** Refund raises the balance by the refunded amount (F-01) |
| 2. Return money previously collected, charge stands | Cash out, receivable re-opens | Correct: this is what `refund` does |
| 3. Release an existing credit | Credit down, cash out | Not applicable: no credits exist |
| 4. Correct an erroneous payment | As if never paid | Correct via **void** |

A refund on an invoice that was **cancelled first** nets to zero (negative credit and negative debit),
which is the right outcome for scenario 1 when the *whole* invoice is withdrawn. So a full withdrawal can
be done correctly in two steps (refund in full, then cancel). A partial price reduction cannot.

A refund records no method (cash, bank), no actor field on the payment row (the reversing ledger row's
`createdBy` carries it), and produces no refund voucher. For a gateway payment it would not call the
gateway.

### 4.4 Cancellation, write-off, reversal

Correctly distinguished and correctly signed (**Executed**):

- Cancel of a part-paid invoice forgives only the unpaid remainder; the paid part stays collected.
- Write-off posts under its own entry type, so it can later be classified as an expense.
- Voiding a payment on a cancelled or written-off invoice does not resurrect the invoice or re-bill the
  family.
- A voided payment cannot be voided again; a part-refunded payment cannot be voided.

Gaps: a `paid` invoice cannot be cancelled at all; write-off is reachable only from `overdue`; neither
requires a reason; there is no refund reversal.

### 4.5 Double-entry assessment

EdForge has **no general ledger and no double entry**. It has a single-entry student receivables
subledger. That is a legitimate design for a billing system and is internally sound. It means EdForge
today cannot answer: how much cash is in the till or bank, what revenue was earned in a period, what is
owed back to families, or what was expensed as bad debt.

| Accounting concept | Present in EdForge |
|---|---|
| Student accounts receivable | Yes — the ledger |
| Cash and bank | No — only `payment.gateway` as a label |
| Revenue recognition | No — an invoice debit is the only proxy (accrual at issue) |
| Student advances (liability) | No |
| Write-off expense | Entry type exists; no account |

To support a real GL or an ERP export later, each ledger event already carries enough to derive a
balanced journal (e.g. invoice: Dr AR / Cr Fee income; payment: Dr Cash / Cr AR; write-off: Dr Bad debt /
Cr AR). What is missing is a chart of accounts, a cash/bank dimension on payments and refunds, fee type →
income account mapping, and period close. Assumptions made here (accrual basis, VAT treatment of school
fees, write-off classification) are decisions for the owner — §12.

---

## 5. Student statement audit

### 5.1 Which document was audited

The attached file is `statement-…-2026-11-11.pdf`: period 2026-11-01 to 2026-11-11, created
2026-11-12 05:19 UTC. Its totals are **previous 20,000.00 · charges 151,900.00 · payments 139,002.00 ·
total due 32,898.00 · carried forward 2,000.00**.

The brief quotes a different statement (`…-2026-11-12.pdf`: charges 222,400, payments 203,502, due
38,898, refunds of 8,000). That file was not supplied. It is consistent with the same account one day
later, but **none of its figures were verified**. Everything below is about the attached file, and is
PDF-only: no database rows were available, so no transaction was traced to its originating record.

### 5.2 Mathematical verification (**PDF**, integer paisa)

| Check | Result |
|---|---|
| 38 running balances, recomputed from 20,000.00 | 0 mismatches |
| Σ Charges column | 151,900.00 = printed |
| Σ Payments column | 139,002.00 = printed |
| 20,000.00 + 151,900.00 − 139,002.00 | 32,898.00 = printed |

Decomposition of the two printed totals:

| Component | Amount | Printed under |
|---|---|---|
| Invoices issued (14) | 152,900.00 | Charges |
| Opening balance entry | 2,000.00 | Charges |
| Write-offs (2) | −3,000.00 | Charges |
| **Charges this period** | **151,900.00** | |
| Gross receipts (16) | 144,103.00 | Payments |
| Voids (3) | −3,100.00 | Payments |
| Refunds (3) | −2,001.00 | Payments |
| **Payments received** | **139,002.00** | |

### 5.3 Reconciliation to open items (**PDF**)

Position of each invoice implied by the period's rows:

| Invoice | Issued | Net paid | Written off | Implied due |
|---|---|---|---|---|
| …2611-0019 | 900 | 1 | | 899 |
| …2611-0045 | 4,000 | 1 | | 3,999 |
| …2611-0046 | 4,000 | 0 | | 4,000 |
| …2611-0059 | 4,000 | 3,000 | | **1,000** |
| …2611-0072 | 4,000 | 3,000 | | **1,000** |
| …2611-0054, -0067 | 1,500 each | 0 | 1,500 each | 0 |
| …0052, -0053, -0055, -0065, -0066, -0068 | 136,000 | 136,000 | | 0 |
| …2605-0029 (issued before the period) | — | 0 (two cheques, both voided) | | no period effect |

Σ implied due 10,898 + opening balance 2,000 + previous balance 20,000 = **32,898** = printed total due.
So the closing balance is fully explained by open documents, *provided* the 20,000 previous balance is
itself made of open pre-November items — **Unverified**.

### 5.4 The questions the brief asks

**1. The 20,000 previous balance and the 2,000 carry-forward.** They are different things in the code,
despite both being labelled "carry-forward":

- "Previous balance (carry-forward) 20,000" is `Σ(debit − credit)` of every ledger entry dated before
  2026-11-01 (`statements.service.ts:399-444`). It is EdForge activity, e.g. the May invoice
  `…2605-0029`.
- "Opening balance — carry-forward as of 2026-10-29 (Previous due) 2,000" is one `opening_balance`
  ledger entry: money owed from before EdForge, keyed by an operator. It is dated the day it was
  **keyed** (2026-11-11), not its as-of date, so it appears as a charge of the current period
  (**Executed**).
- "Carried forward from prior records 2,000" in the footer is `openingBalance − openingBalanceSettled`,
  the unpaid part of that same entry. It is information, not an addition to the total.

Within the ledger the 2,000 is counted once. Whether it *economically* duplicates dues already inside
the 20,000 cannot be told from the PDF. Nothing in the system would prevent that: an opening balance can
be added to an account that already has EdForge invoices (**Executed**, F-13). Here the account had an
invoice from May 2026 and received a "previous due as of 2026-10-29" in November, which for a real
school would deserve a question.

**2. Refunds "price reduced by supplier — refunding difference".** In this file there are two, 1,000
each, on receipts …0056 and …0069. Each receipt paid a 4,000 invoice in full. No row in the period
reduces either invoice. Under the code, each refund lowered `amountPaid` by 1,000, returned the invoice
to part-paid with 1,000 due, and raised the account balance by 1,000 (**Executed**, F-01). **2,000 of
the 32,898 is therefore owed only because the refund was recorded**, unless those invoices were
cancelled or written off after 2026-11-11. No credit, existing adjustment or prior credit balance
explains them: the system has none. The brief's 8,000 figure would be the same effect in the later
statement — **Unverified**.

**3. The 1.00 full refund.** Receipt …0010 paid 1.00 against invoice …0019 and was refunded in full. The
invoice's paid amount returned by 1.00; a later receipt …0025 paid 1.00. Net paid 1.00, due 899.00.
Consistent. Its description lacks the "› invoice" suffix the other refunds carry, which indicates it was
written by an earlier build.

**4. Payment reversals.** Three voids (100; 1,500; 1,500), each equal to its receipt, each a negative
entry in the Payments column. Cash is reversed once: the void lowers `totalPaid` and raises the balance
by the same amount in one transaction, and a second void is refused (**Executed**).

**5. Write-offs.** Two invoices of 1,500, each unpaid, each written off for exactly 1,500. No linked
payments, nothing adjusted twice. No cancellations appear in this file.

**6. Ordering.** The rows are not chronological: "…0054 written off" (row 19) precedes "…0054 issued"
(row 35), and the balance column swings between −32,502 and +31,999. Every row has the same date, and
the ledger index sorts a day by random uuid. This was a defect. It was fixed in the repository on
2026-11-12 (commits `623527d`, `0487fe6`, `f759f17`): lines are now sorted by date, `createdAt`, an
in-transaction `seq`, and for older rows by chaining stored balances (`F/common/utils/ledger-order.util.ts`).
The fix landed about two hours **after** this PDF was created. An executed test confirms the current
code emits lines in write order. The totals were never affected, only the running column.

---

## 6. Confirmed defects

Severity reflects impact on money, records and auditability if the module were live with real schools.

### F-01 — A refund cannot reduce a charge; "price reduced" refunds leave the family owing · High · Executed

- **Impact:** receivable overstated by the refunded amount. The family is shown, and may be chased
  for, money it does not owe. In the sample: 2,000.
- **Where:** `payments.service.ts:2730-2732` (refund leg), `invoices.service.ts:3704-3788` (invoice
  re-derived from payments only), `credit-notes.service.ts:183-202` (apply disabled),
  `invoices.service.ts:5287-5296` (`paid: []`).
- **Reproduce:** issue 4,000 → pay 4,000 → refund 1,000. Invoice becomes `partially_paid`, due 1,000;
  account balance 1,000. Test `F-01`.
- **Root cause:** the only instruments that lower a charge are cancel and write-off, and both end the
  whole invoice. The owner's plan already names the missing piece (`amountCredited`,
  `billing-collection-sprint-plan.md`, Sprint 4 parking lot).
- **Correction:** a charge adjustment on a live invoice (`amountCredited`), posted as a negative debit,
  respected by every `amountDue` computation; then a "refund with adjustment" that does both in one
  transaction. Until then, the refund dialog should say that the amount becomes due again.
- **Regression tests:** `F-01`; plus the reconciliation's `CREDIT_NOT_REFLECTED` and
  `INVOICE_IDENTITY` on a credited, part-paid, then cancelled invoice.

### F-02 — A gateway payment confirmed by the sweep is receipted but never posted · High when gateways are enabled (latent today) · Executed

- **Impact:** money received and receipted; invoice still unpaid; balance unchanged; no ledger row.
- **Where:** `F/common/services/payment-sweep.service.ts:289-326` marks the payment `completed` and
  leaves posting to "the admin reconciliation endpoint"; `payments.service.ts:2868-2870` returns
  `action: 'none'` for any `completed` payment.
- **Reproduce:** test `F-02`. Voiding such a payment would then post a reversal for a credit that was
  never posted.
- **Related (Read):** `completePayment` refuses when the invoice is no longer payable
  (`invoices.service.ts:3599-3604`), so a gateway payment that lands after a manual one cannot be
  recorded at all — there is no unapplied bucket to put it in.
- **Status:** adapters are unregistered and the schedule is off, so this cannot occur today.
- **Correction:** the sweep must call the same transactional completion as the callback. Blocker for
  enabling any gateway.

### F-03 — Statement rows out of write order · Medium · PDF; fixed in repo, deployment unverified

See §5.4 item 6. **Action:** regenerate the sample statement on a build containing `f759f17` and
confirm row order. `ledger-order.util.ts` has no direct unit spec.

### F-04 — Opening-balance revision rules · Medium · Executed / Read

- **Executed:** a previous balance can be revised below what has been collected against it. 2,000 set,
  1,500 collected, revised to 1,000 → `openingBalanceSettled` 1,500 > `openingBalance` 1,000, account
  balance −500, documents say 0. Test `F-04`. No guard in `student-accounts.service.ts:714-802`.
- **Read:** a downward revision is posted as a positive **credit** (`:762-769`), which adds to
  `totalPaid` and stamps `lastPaymentDate` (`:1058-1071`). Correcting 50,000 to 5,000 reports 45,000
  as paid. Cancel avoids exactly this by using a negative debit.
- **Correction:** refuse a revision below the settled amount (or define the credit); post downward
  revisions as negative debits.

### F-05 — Money is IEEE floating point, accumulated without rounding · Medium · Executed

- **Where:** `student-accounts.service.ts:896-897, 1020-1059` (balance and `totalPaid`),
  `payments.service.ts:2651-2652` (refund ceiling), `:202-206` (leftover).
- **Reproduce:** invoices of 0.10 and 0.20, both paid → stored balance `2.78e-17`, so the account
  matches `balance > 0` filters. A payment of 100.30 cannot be refunded as 50.10 then 50.20
  ("exceeds refundable amount 50.199999999999996"). Tests `F-05`.
- **Exposure:** nil while every amount is whole rupees; real once any fee, tax or pro-rated line has
  paisa.
- **Correction:** store and compute integer minor units, or round at every accumulation and compare in
  paisa (the multi-target path already does, `:621-634`).

### F-06 — Request contracts accept invalid money and dates · Medium · Executed

- `amount: z.number().positive().max(10_000_000)` everywhere: 10.005 and 0.001 pass.
- `paidDate: z.string().optional()` (`payment.schema.ts:419`): any string, including a future date, is
  stored as `paidAt` and embedded in two index sort keys (`payments.service.ts:305-314`). The frontend
  date input has no upper bound.
- Tests `F-06`. **Correction:** two-decimal refinement on all amounts; `paidDate` as a date not after
  the school's today.

### F-07 — "Today" is UTC in three places · Low · Executed

`setOpeningBalance` and its schema compare `asOf` with the UTC day
(`student-accounts.service.ts:629`, `student-account.schema.ts:142`). Between 00:00 and 05:45 in
Kathmandu, the school's own today is rejected as "future". This occurred live during the audit run.
The statement's printed "Statement Date" is also the UTC day (`StatementPdf.tsx`, `generatedAt.slice`),
and overdue detection flips on the UTC date. Test `F-07`.

### F-08 — A manual discount larger than the fee produces a negative invoice · High · Read

`discounts[].amount` is only `positive()`; the line total is `subtotal − discount` with no floor
(`invoices.service.ts:1841-1863`). Fee 1,000 with discount 5,000 yields `grandTotal −4,000`; issuing
posts a −4,000 debit and the balance falls with no payment. Sibling-rule discounts are capped at the
base (`:1373`); manual ones are not. **Correction:** cap at the line subtotal in schema and service.

### F-09 — Pro-rating is erased when a sibling rule matches · High · Read

Enrollment billing expresses pro-rating as a manual discount; the sibling evaluator then overwrites
`li.discount` (`invoices.service.ts:1379`) rather than combining. Annual tuition 12,000, mid-year entry
(discount 6,000), 10% sibling rule → billed 10,800 instead of at most 6,000, and enrollment invoices
auto-issue. The overwrite was verified directly; the enrollment side was traced by a delegated review
(`F/webhooks/enrollment-billing.service.ts:141-191`). **Correction:** pro-rate the base amount, then
apply rules.

### F-10 — Duplicate-billing paths · Medium · Read

1. Monthly/quarterly fees with a blank `billingPeriod` have no duplicate guard; the field is optional.
2. `POST invoices` has no idempotency key and the guard is read-then-write: a double submit creates two.
3. Deleting a billed v1 fee structure and recreating it defeats the fee-family match.
4. Enrollment invoices store the academic-year **id** where the yearly guards compare the **label**, so
   an admission fee billed at enrollment is not seen when billed again by an operator.
5. A bulk job that crosses a UTC month boundary can format reserved sequence numbers under the new
   month, which that month's counter later reissues. Invoice numbers have no uniqueness condition.

### F-11 — Refund and void are not idempotent; the drawer can misreport a payment · Medium · Read

- Refund carries no key. A retry after a timeout posts a second partial refund, bounded only by the
  payment amount.
- The invoice drawer reuses one idempotency key after the cashier edits the amount; the server replays
  the first payment without comparing payloads (`payments.service.ts:131-134`), and the success panel
  is built from local state. Result: "3,000 recorded" on screen, 5,000 on the books.
- The shared idempotency interceptor likewise has no body hash, and a validation error leaves the key
  locked for 24 hours.

### F-12 — Statement wording can mislead even when the arithmetic is right · Medium · PDF + Read

| Printed | What it is | Risk |
|---|---|---|
| "Payments received 139,002" | Receipts net of voids and refunds | Reads as cash received; gross was 144,103 |
| "Charges this period 151,900" | Invoices net of write-offs, plus the opening balance | Hides 3,000 of write-offs |
| "Previous balance (carry-forward)" and "Carried forward from prior records" | Two unrelated figures | Looks like 22,000 brought forward |
| Opening-balance row dated today, text "as of 2026-10-29" | Posting date vs effective date | Looks like a new charge |
| "Total due" | Closing balance, even if negative | A credit would print as a negative due |
| Refund rows | Negative payment, balance rises | Unexplained to a parent; see F-01 |

No gross/net split, no refund or adjustment subtotal, no separation of posting and effective dates.

### F-13 — An opening balance can be stacked on existing EdForge history · Medium · Executed

Nothing checks whether the account already carries EdForge invoices dated before `asOf`, and it can be
set at any time, by anyone with `billing:manage`, with a best-effort audit event. This is the one
place a historical due can be counted twice without the ledger showing it.

### F-14 — Figures that legitimately or accidentally disagree · Medium · Read

- Dashboard "outstanding" is Σ invoice `amountDue`; the accounts header is Σ account balance (includes
  opening balances). Documented, but both are labelled as outstanding.
- The dashboard reads at most 10,000 rows, newest sort key first, and logs rather than flags the
  truncation; draft, issued and cancelled rows fall off first.
- The payments-list "Collected" tile sums only `completed` rows on loaded pages and drops
  `partially_refunded` payments entirely.
- Monthly "invoiced" uses the draft-time `issuedDate`, which can fall in a different month from the
  ledger debit.
- The bulk-generate preview ignores tax and sibling discounts, so its grand total differs from what is
  invoiced. "Amount in words" rounds paisa away (1,250.50 → "…Fifty One Rupees Only").

### F-15 — An invoice can be issued with no ledger entry · Medium · Read

`issueDraft` reads the account without a consistent read and treats "not found" as "issue without
ledger" (`invoices.service.ts:3433-3437, 3488-3500`). Most exposed at first enrollment, when the account
was created milliseconds earlier. The reconciliation's `INVOICE_NOT_POSTED` would detect it afterwards.
The same pattern silently skips the reversal on cancel if the account row is missing (`:3299`).

### F-16 — Background jobs report success when they fail · Medium · Read

Overdue detection, payment sweep and "billing reconciliation" swallow errors and return `ran: true`.
"Billing reconciliation" only lists accounts with no invoices; it reconciles no balance. Recurring
billing is log-only. The real reconciliation is a manually run script.

### T-01 — The tests that would catch these are not run · Medium · Executed

- 137 finance suites, 1,885 tests pass locally in 45 s. **No CI workflow runs them.**
- They mock DynamoDB entirely and assert the shape of transaction items. None runs service output
  through a books invariant.
- The only real-database suites (`test/integration/finance-*.integration.spec.ts`) are also outside
  CI, and two of three **fail today, 19 of 19 tests**: their identity stub lacks `getTenantTimezone`,
  added on 2026-11-12. A real-DynamoDB test is what caught the invalid-expression bug that kept
  invoice-plus-arrears payments failing in production (sprint plan, Sprint 2).

---

## 7. Potential risks and unverified hypotheses

| # | Hypothesis | What would settle it |
|---|---|---|
| U-1 | The 20,000 previous balance is made of open pre-November documents | The account's ledger and invoices |
| U-2 | The 2,000 opening balance duplicates dues already invoiced | Same, plus the operator's intent |
| U-3 | Invoices …0059 and …0072 still show 1,000 due each | The two invoice rows |
| U-4 | The brief's 38,898 statement has the same structure, with 8,000 of refunds re-opened | That PDF |
| U-5 | The deployed build contains the ordering fix | Regenerate the statement |
| U-6 | A user holding both a staff role and Parent passes staff checks via a single `role` field | Trace how multi-role rows populate `role` |
| U-7 | Per-student agreement lines for fee types not in the first request can never be billed | Execute the agreement path |
| U-8 | A long bulk job outlives the operator JWT it carries | Run one past token expiry |
| U-9 | Another school's student can be invoiced | Check school membership in the academics lookup |

---

## 8. Data integrity and security findings

### S-01 — Authorisation claims are not protected against self-modification · Critical · Read (IaC); deployed state not inspected

The claims that select the tenant partition and grant the role that bypasses all permission checks are
configured as user-writable through the public app client. The mechanism and the one-line check of the
deployed pool were given to the owner directly and are intentionally omitted here, because this file is
committed. If the deployed pool matches the code, every control in this report can be bypassed by any
signed-in user, across tenants. **Fix before anything else.**

### S-02 — Parents can create discount rules, fee structures, credit notes and refund requests · High · Read

The default Parent role includes `billing:create`
(`identity/src/common/entities/role-assignment.entity.ts:250-251`). Invoice and payment routes add a
staff check for that reason (`F/invoices/invoices.controller.ts:133-145`); these four controllers do not
(`F/discount-rules/discount-rules.controller.ts:22-33`, `F/fee-structures/…:22-33`,
`F/credit-notes/…:22-33`, `F/refunds/…:21-32`). Discount rules are created active and auto-applied to
later invoices. **Correction:** staff gate on every write route; reconsider why Parent holds
`billing:create` at all.

### S-03 — School-wide finance data is readable with `billing:view` alone · High · Read

Account list and summary, invoice CSV export, dashboard, credit-note and refund lists and the finance
audit trail have no ownership or staff check. Parent, Student and Staff hold `billing:view`. The
per-account statement and ledger routes *do* enforce ownership.

### S-04 — No durable audit record for money movements · High · Read

`payments.service.ts` emits no audit event for record, void, refund or reconcile; cancel and write-off
leave only `statusHistory` on a mutable row. Durable audit rows exist only for bulk export, opening
balance and agreement bypass, and the first two are written best-effort after commit. Other audit lines
are CloudWatch logs with one-month retention. Audit rows are ordinary items the tenant role may update
or delete. The ledger's own `createdBy` and `createdAt` are the strongest trail today, and it is
append-only by code convention, not by permission.

### S-05 — The refund approval workflow gates nothing; no segregation of duties · Medium · Read

`PaymentsService.refund` never reads a refund request. `approve()` does not compare approver with
requester. `complete()` only checks a refund already happened. One accountant can record, void, refund
and approve. No amount thresholds exist anywhere.

### S-06 — Cancel and write-off need only `billing:edit` and no reason · Medium · Read

A plain `PATCH invoices/:id {status}`. The frontend sends the cancel reason as `notes`, overwriting the
invoice's existing notes; the status history records no reason.

### S-07 — No period close · Medium · Read

Any date can be posted into any period at any time; nothing locks a month or year once reported.

### Tenant isolation — what holds

- Tenant id comes only from the token; no header, path or body value is read on authenticated routes.
- Base-table access is bound by IAM to the tenant partition; S3 is bound to the tenant prefix with
  15-minute presigned URLs.
- Index queries are not bound by IAM; isolation there depends on key construction. Every request-path
  query inspected builds the key from the token's tenant.
- Background jobs use an unrestricted role by design (scheduled entry points only).
- Cross-school access inside a tenant is checked on account, statement and opening-balance routes.

### Concurrency — what holds

- Every balance mutation is version-checked; a lost race is a 409 with nothing written (**Executed**).
- Manual-payment idempotency is a sentinel row inside the payment transaction (**Executed**).
- Invoice status is asserted inside payment and reversal transactions, so a payment cannot land on an
  invoice cancelled a moment earlier.

---

## 9. Financial test coverage

### 9.1 Scenario matrix

Expected postings use the sign convention of §2.2. "Spec" refers to the companion file.

| Scenario | Expected | Current handling | Existing test | Gap |
|---|---|---|---|---|
| Invoice issued, no payment | Dr +total; due = total | Correct | golden spec; **Spec** | — |
| Fully paid | Cr +total; due 0; `paid` | Correct | golden spec; **Spec** | — |
| Partial payment | Cr +part; `partially_paid` | Correct | openingBalance spec; **Spec** | — |
| Overpayment | Credit or refusal | Refused | planner spec; **Spec** | Policy D-1 |
| Advance payment | Liability until invoiced | Not supported | none | Policy D-1 |
| One payment, many invoices | Cr per leg; one transaction | Correct | multiTarget spec | Real-DB run broken (T-01) |
| Cancel before payment | Dr −total | Correct | cancelReversal spec | — |
| Cancel part-paid | Dr −remaining | Correct | cancelReversal; **Spec** | — |
| Cancel paid | Defined disposition of the cash | Refused | **Spec** (new) | Policy D-2 |
| Partial refund | Cash out; receivable per scenario | Re-opens receivable | previousBalance spec | F-01 |
| Full refund | As above | Re-opens receivable | previousBalance spec | F-01 |
| Fee reduction after payment | Charge down + cash out | Impossible | **none before; Spec F-01** | F-01 |
| Payment void | Cr −amount; due restored | Correct | void.atomic; **Spec** | — |
| Duplicate request | One posting | Correct with key; key optional | idempotency spec; **Spec** | F-11 |
| Write-off | Dr −remaining under `write_off` | Correct from `overdue` | cancelReversal; **Spec** | Part-paid write-off untested |
| Opening balance | One debit, no duplicate | One debit | setOpeningBalance spec; **Spec** | F-04, F-13 |
| Concurrent payments | One lands | Correct | mocked only; **Spec** (real parallel) | — |
| Failed transaction | Nothing posted | Correct | void.atomic | Real-DB run broken |
| Backdated transaction | Defined period treatment | Posts on keying day | **Spec** (new) | Policy D-4 |
| Negative balance | Credit representation | Not representable except via F-04 | listAndSummary spec | Policy D-1 |
| Statement regeneration | Identical | Correct | statements spec; **Spec** | — |
| Rounding / precision | Exact to the paisa | Float drift | partial | F-05 |
| Cheque clearing / dishonour | Pending → cleared / bounced | Not modelled; void is the workaround | none | Policy D-5 |
| Refund authorisation | Approval enforced | Not enforced | none | S-05 |
| Period close | Locked periods | Absent | none | S-07 |
| Withdrawal / transfer | Defined treatment of issued invoices | Drafts cancelled only | none | Policy D-7 |
| Year transition | Balance carries; fees re-keyed | Balance carries on the account | none | — |
| Tenant isolation at data layer | No cross-tenant read | IAM-enforced | none for finance rows | Add |
| Deleted student | Records retained | No finance hook found | none | Unverified |

### 9.2 Could not be tested here

Anything requiring AWS (deployed pool configuration, IAM evaluation, the live tenant's rows), the
frontend in a browser, PDF rendering of a regenerated statement, and the billing-generation findings
F-08 to F-10, which were read but not executed.

### 9.3 Recommended tests, in priority order

1. Put the companion spec and the three existing integration suites in CI with DynamoDB Local; fix
   the two stale stubs.
2. A books-invariant helper asserted after every step of every multi-step test: Σ ledger = balance =
   Σ open documents + opening remaining.
3. A seeded random-sequence test (issue, pay, void, refund, cancel, write-off, revise opening) checking
   that invariant after each operation.
4. Run `finance-balance-reconciliation.ts` on a schedule against non-production and alarm on any row.
5. Boundary tests for every amount and date field (two decimals, future dates, local midnight).
6. Billing: negative-discount, pro-rate + sibling rule, blank billing period, tax in bulk preview.
7. Authorisation: each write route called as Parent and as Student.

---

## 10. Recommended improvements

**Preserve (do not rewrite):** the append-only ledger with negative-amount reversals; one transaction
per balance movement with version checks; line-item snapshots; the forward-summed statement and its
cross-check; the in-transaction idempotency sentinel; the lifecycle rule that dead invoices are never
resurrected; the nine-invariant reconciliation script; LeadingKeys tenant isolation.

| Priority | Change | Finding |
|---|---|---|
| 1 | Make authorisation claims immutable to users; verify the deployed pool | S-01 |
| 1 | Staff gate on discount-rule, fee-structure, credit-note and refund-request writes; ownership on school-wide reads | S-02, S-03 |
| 1 | Cap manual discounts at the line subtotal; pro-rate before rules | F-08, F-09 |
| 2 | Charge adjustment on live invoices (`amountCredited`) and a combined adjust-and-refund | F-01 |
| 2 | Durable, in-transaction audit rows for payment, void, refund, cancel, write-off; deny update/delete on ledger and audit items in IAM | S-04 |
| 2 | Refund requires an approved request by a different user above a threshold; reason required on cancel/write-off | S-05, S-06 |
| 2 | Integer minor units (or rounding at every accumulation); two-decimal and date validation | F-05, F-06 |
| 2 | CI for finance unit and integration tests | T-01 |
| 3 | Opening-balance rules: floor at settled, negative-debit revisions, warn on existing history | F-04, F-13 |
| 3 | Idempotency keys on refund and single invoice create; payload hash on replay | F-10, F-11 |
| 3 | Statement: gross receipts, voids, refunds, adjustments and write-offs as separate totals; one meaning for "carry-forward"; effective date shown | F-12 |
| 3 | School-local "today" everywhere | F-07 |
| 3 | Consistent read on the account at issue; fail rather than issue without a ledger row | F-15 |
| 4 | Sweep completes transactionally; unapplied bucket — before any gateway is enabled | F-02 |
| 4 | Scheduled jobs surface failures; scheduled reconciliation | F-16 |
| 4 | Reconcile dashboard and account figures or label them differently | F-14 |

---

## 11. Proposed implementation roadmap

| Phase | Goal | Contents | Exit evidence |
|---|---|---|---|
| 0 — Close the doors | No unauthorised party can move or see money | S-01, S-02, S-03 | Pool client inspected; Parent/Student calls to every write route return 403 |
| 1 — Stop wrong numbers at the source | No path creates an incorrect charge | F-08, F-09, F-06, F-07, F-15 | New tests green; reconciliation clean on non-production |
| 2 — Safety net | Defects are caught before deploy | T-01, books-invariant helper, scheduled reconciliation, F-16 | CI runs finance unit + integration; alarm wired |
| 3 — Charge adjustments | Fee reductions are representable | F-01 (`amountCredited`, re-enable credit-note apply), F-04, F-13 | `F-01`, `F-04` tests pass without `it.failing` |
| 4 — Controls | Actions are attributable and approved | S-04, S-05, S-06, F-11 | Audit row exists for every ledger row; self-approval refused |
| 5 — Precision and reporting | Paisa-exact, unambiguous documents | F-05, F-12, F-14 | Random-sequence invariant test; statement reviewed by a school accountant |
| 6 — Policy-driven features | As decided in §12 | Credit on account, cheque lifecycle, period close, withdrawal rules | Per decision |
| 7 — Before online payments | Gateways safe to enable | F-02, gateway callback binding, refund through gateway | `F-02` passes; end-to-end test with a sandbox gateway |
| Later | GL / ERP export | Chart of accounts, cash/bank dimension, income mapping | Balanced journal derived from the ledger |

Phases 0–2 are urgent correctness. Phases 3–5 are needed before a school relies on balances. Phase 6
onward is design.

---

## 12. Open accounting policy decisions

| # | Decision | Why it matters |
|---|---|---|
| D-1 | Are overpayments and advance payments accepted, and held as a credit (liability)? | Today they are refused; parents commonly pay ahead |
| D-2 | When a paid invoice is withdrawn, is the money refunded, held as credit, or moved to another invoice? | Determines the cancel-paid workflow |
| D-3 | Is a refund allowed without a charge adjustment (i.e. the amount becomes due again)? When? | Defines F-01's two modes |
| D-4 | Which date governs reporting: posting date or effective (paid/issued) date? May closed periods be posted to? | Statement periods, backdating, period close |
| D-5 | Is a cheque money received on the day it is taken, or on clearing? What happens on dishonour? | Cheque lifecycle; today "void" stands in |
| D-6 | Must invoice and receipt numbers be gapless? | Numbers are consumed by drafts and rolled-back payments; relevant if VAT invoices are issued |
| D-7 | On withdrawal or transfer: are issued invoices pro-rated, cancelled or left? Who approves? | Only drafts are handled today |
| D-8 | Accounting basis and tax: is fee income recognised at issue; do agreement-priced lines carry VAT? | Agreement lines replace taxed fees with 0% tax |
| D-9 | Is a write-off a bad-debt expense, a concession, or both, and who may approve what amount? | Classification and thresholds |
| D-10 | Should setting an opening balance be limited to onboarding, or to accounts with no prior history? | F-13 |
| D-11 | Should a statement show gross receipts and refunds separately to parents? | F-12 |
| D-12 | Retention period and immutability requirements for financial records and audit logs | S-04 |

---

## 13. Next engineering steps

**Five most significant verified risks**

1. S-01 — authorisation claims editable by users (Read in IaC).
2. S-02 — parents can create auto-applied discount rules (Read).
3. F-01 — fee-reduction refunds overstate what families owe (Executed; visible in the sample).
4. F-08 / F-09 — negative and over-billed invoices (Read).
5. S-04 / S-05 — no durable audit trail or segregation of duties for money movements (Read).

**Invariants EdForge must always enforce**

1. `account.balance = Σ(ledger debit − credit)` for the account.
2. `account.balance = Σ amountDue(live posted invoices) + (openingBalance − openingBalanceSettled)`
   (plus any credit balance once D-1 is decided).
3. `invoice.amountDue = max(0, grandTotal − amountPaid − amountCredited)`; 0 when cancelled or written off.
4. `0 ≤ openingBalanceSettled ≤ openingBalance`, and the counter equals Σ previous-balance legs of
   completed payments.
5. `payment.amount = Σ applications`; `Σ completed refunds ≤ payment.amount`.
6. `account.totalPaid = Σ completed payments − voids − refunds`; never moved by a non-cash event.
7. Every live issued invoice has exactly one `invoice` debit; every dead posted invoice has its reversal.
8. Ledger rows are never updated or deleted; every reversal references what it reverses.
9. Every amount is a whole number of paisa; every line and invoice total is ≥ 0.
10. A statement's closing balance equals invariant 1 as of its end date, and regenerating it gives the
    same figures.
11. Every ledger row has an audit record naming the actor; no financial row is readable or writable
    outside its tenant.

**Genuinely necessary architectural changes:** a charge-adjustment field on invoices; integer money;
durable audit rows; (if D-1 is yes) a credit balance. Nothing else in the architecture needs replacing.

**Evidence required before declaring the module ready for real school money**

- Deployed identity configuration inspected and S-01 closed.
- All `it.failing` markers in the companion spec removed with the tests passing.
- Finance unit and integration suites green in CI on every change.
- Reconciliation script returning zero rows on non-production for a sustained period, with a recorded
  explanation for every historical row.
- A full term's cycle rehearsed on a non-production tenant (bill, collect, refund, adjust, write off,
  year-end), with statements checked by a school accountant against an independent spreadsheet.
- Written answers to D-1 to D-12.

---

## 14. Round 2 — live evidence from the internal-dev tenant

**When / where:** 2026-11-12, tenant `dev-pabson-primary` (`tenantTag = internal-dev`, verified from its
identity `METADATA` row before any write), school "Scoggins Middle School". This tenant lives on the
**production** stack (same account, table and API as the pilot school), isolated by tenant id only.

**Access used, with the owner's explicit approval in the session:**

| Channel | Scope | Guard |
|---|---|---|
| Deployed API and web app (`www.edforge.app`) | The dev school user's ID token, injected by the session proxy | Writes refused by the client until the tenant tag read `internal-dev` |
| DynamoDB | `GetItem`/`Query` with `tenantId` = the dev tenant only | Wrapper throws on any other call or table; no `Scan` |
| CloudWatch Logs | Finance Lambda log groups, events containing the dev tenant id, last 7 days | Read only |
| Browser | Headless Chromium on the live web app, through the same proxy | Dev school only |

Scripts and raw outputs stay outside the repository (they contain identifiers); this section records
sanitized results only.

### 14.1 Whole-tenant reconciliation

The repository's own `reconcile()` (`scripts/operations/finance-balance-reconciliation.ts`) run over a
consistent-read snapshot of the tenant's 3,750 finance rows (398 accounts, 1,667 invoices, 652 ledger
entries, 152 payments):

| Check | Violations |
|---|---|
| LEDGER_VS_BALANCE | **0** (every account balance equals its ledger) |
| INVOICE_IDENTITY | 6 |
| CANCELLED_STILL_OWED | 2 |
| DOCUMENTS_VS_BALANCE | 1 |
| All others | 0 |

These 9 are exactly the pre-#502 cancelled-invoice baseline the sprint plan records; nothing new.
Also: no negative or zero-total invoices, no sub-paisa amounts stored, all opening-balance counters
consistent, no `issued` invoice past due (the overdue job runs). **1,281 of 1,667 invoices are drafts.**
**3 students hold billing accounts at two schools** (see F-19).

### 14.2 Hypotheses settled

| # | Result | Evidence |
|---|---|---|
| U-1 | **Settled.** The 20,000 previous balance is one EdForge invoice, INV-420-2605-0029 (Admission Fee, issued 2026-05-12), still open with 19,900 due. | Ledger: it is the only entry dated before 2026-11-01 |
| U-2 | **Settled as "possible, not prevented".** The 2,000 opening balance ("Previous due, as of 2026-10-29") was keyed on 2026-11-11 by the smoke-test user onto an account that had carried an EdForge invoice since May. Test data, so no real duplication — but nothing stopped it (F-13). | Ledger entry + audit row `finance.opening_balance.set` |
| U-3 | **Settled.** INV-…-0059 shows 1,000 due and INV-…-0072 900 due, each re-opened by a "price reduced" refund (F-01). Ten more invoices of the same student carry 1,000 or 5,000 re-opened by refunds the smoke scripts label "price reduced" or "excess amount". | Invoice rows; payment `refunds[]` |
| U-4 | **Settled.** The brief's 2026-11-12 figures (charges 222,400; payments 203,502; due 38,898) are exactly the ledger as of 2026-11-12 03:26:56 UTC; refunds at that point total 8,001 (the brief's 8,000 plus the 1.00 refund). | Ledger replay by `createdAt` |
| U-5 | **Settled.** The deployed API returns the 1–11 Nov statement in write order with unchanged totals (38 lines; "…0054 issued" immediately before "…0054 written off"). | `GET …/statement` |
| U-9 | **Confirmed defect (F-19).** | Below |
| U-6, U-7, U-8 | Not exercised (needs a multi-role user, an agreement scenario, a long-running bulk job). | — |

### 14.3 Findings confirmed or added live

| ID | Finding | How it was shown |
|---|---|---|
| F-01 | Refund re-opens the receivable; no way to reduce a live charge | Data (§14.2 U-3) |
| F-06 | `paidDate` accepts any string: `"2099-01-01"` and `"not-a-date"` were both recorded and stored as `paidAt` (which also feeds two index sort keys) | API write, row read back |
| F-08 | A 5,000 discount on a 2,000 fee previews a −3,000 invoice with no blocker | `POST …/invoices/preview` (writes nothing) |
| F-10 | Duplicate guard keys on free text: the already-billed period with a trailing space has no blocker; a blank period on a monthly fee has none | Preview |
| F-05 | A 0.005 discount: line total 2,000, header `discountTotal` 0.01, header `total` 2,000 — the header no longer adds up | Preview |
| F-11 | Same idempotency key with a different amount (300) replays the first payment (500); two identical refund requests post two refunds | API |
| F-11 (UI) | **Real browser:** first submit of 1,000 reaches the server but the browser times out; the cashier edits to 600 and retries; the drawer shows "NPR 600.00 recorded · NPR 1,400.00 remains due" with receipt RCP-420-2611-0154, whose real amount is 1,000 | Playwright route interception on the live app |
| S-04 | The tenant has 165 durable audit rows, all opening-balance, bulk-job or agreement-bypass; the payment, refunds, voids, refund approval and cancel made in this round wrote none | Table query before/after |
| S-05 | The same user requested and approved a refund | API |
| S-06 | Cancel replaced the invoice's existing notes with the cancel reason; the status-history entry has no reason | API + row |
| UI | Refund dialog on a part-refunded payment (500 paid, 100 refunded) pre-fills 500 against "Max refundable 400"; submit stays disabled with no message | Real browser |
| UI | Payments page tiles: "Cancelled 0+" with many voided payments on record; "Collected" summed from the loaded page | Real browser |
| UI | Dates render `MM/DD/YYYY` although the tenant's format is `DD/MM/YYYY` | Real browser |
| Ops | Every finance domain event logs "Emitting unregistered eventType … add a schema to EVENT_REGISTRY" (~800 warnings / week for this tenant) | CloudWatch |

### F-17 — The account page's ledger window follows the browser's timezone, not the school's · Medium · Executed (real browser)

Same account, same moment, two browsers:

| Browser timezone | "Balance due" card | Ledger panel balance | Ledger request |
|---|---|---|---|
| America/Chicago | NPR 1,04,698.00 | **NPR 69,698.00** | `to=2026-11-12` |
| Asia/Kathmandu | NPR 1,04,698.00 | NPR 1,04,698.00 | `to=2026-11-13` |

The server dates ledger entries by the school's day (Nepal was already 13 Nov); the page computes
"today" from the browser (`statement-periods.ts` `localIsoDate()`, used by `$studentId.tsx:92` and
`StatementDownload.tsx:64`). Anyone viewing from another timezone — including the operator — sees two
balances on one screen, and downloads a statement that omits the school's latest day. The school
timezone is already available in `useFinanceSettings()`.

### F-18 — Cancelling a part-paid invoice silently keeps the money · High · Executed

INV-420-2611-0195: 2,000 issued, 400 net collected, then cancelled. Result: `amountDue` 0, `amountPaid`
400, account balance unchanged, no credit, no refund, no warning. The family paid 400 against a charge
that no longer exists, and nothing in the system says it is owed back. Round 1 classified this as
"forgives only the unpaid remainder"; that is the arithmetic, but economically the paid part is
stranded. The invoice page offers cancel on `partially_paid` invoices (`invoice-detail-utils.ts:12`).
**Correction:** refuse cancel and write-off while `amountPaid > 0` (void or refund first), until a credit
balance exists (D-1/D-2).

### F-19 — A school can bill another school's student · High · Executed

Academics answers `GET /academics/students/{id}?schoolId=X` with the student even when the student
belongs to school Y (the response carries `schoolId: Y`). Finance uses that lookup as its existence
check and never compares the school, so `POST …/schools/X/invoices/preview` for a school-Y student
returns a normal invoice with no blocker, and 3 students in the tenant already hold billing accounts at
two schools. **Correction:** finance refuses when the returned `schoolId` differs from the URL school;
academics honours the `schoolId` filter.

### F-20 — Live records created by this round

All in the dev school, all on student Aarohi Jaiswal, all carrying "AUDIT" in notes, period or reason:

- Invoices INV-420-2611-0195 (cancelled), -0196, -0197, -0198, -0199 (issued, part-paid by the
  timeout scenario).
- Payments on those invoices (two voided — including the `paidAt: "not-a-date"` and `2099-01-01`
  rows — one part-refunded twice by 50, the rest completed); refund request "AUDIT self-approval
  probe" (approved).

The account's ledger sum equalled its balance before and after the round. The `"not-a-date"` and
`2099-01-01` payment rows are voided but keep their invalid `paidAt`; the data-hygiene task in the plan
covers them.
