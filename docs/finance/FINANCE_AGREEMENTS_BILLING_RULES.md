# Family Financial Agreements — billing rules

The rules **as implemented** on `main` `fb88eefb`, followed by the open policy questions. Where behaviour is
undefined, this document records a decision for the owner (AG-D*). It does not invent a rule.

## 1. Accounting basis (unchanged, confirmed)

1. **An agreement is a contract, not a receivable.** Activating, editing, versioning or cancelling one writes
   no ledger entry and does not move any balance ([repro S1]).
2. **A receivable exists only when an agreement-priced invoice is issued.** `issueDraft` posts its debit,
   accrual at issue (D-8). This matches the pilot's rule.
3. **Payments, receipts and statements are unaffected.** They act on invoices. An agreement's billed /
   paid / outstanding figures are derived from its invoices.
4. **Financial responsibility stays per student.** Invoices are per student. The payer is a contact snapshot
   only. Family payments split one payment across invoices (FB-4).

## 2. Eligibility: when an agreement prices a line

All conditions must hold (`planAgreementPricing`, `invoices.service.ts:934`; resolver `:66-153`):

| Criterion | Rule today |
|---|---|
| Feature flag | `BILLING_AGREEMENTS_ENABLED !== 'false'` |
| Tenant / school | Same tenant (key prefix); same `schoolId` (row SK and pointer filter) |
| Student | Listed in the agreement's `studentIds` snapshot |
| Status | Stored `active` (draft, cancelled and superseded never price) |
| Date | `effectiveFrom ≤ D ≤ effectiveTo`, closed interval, where **D = invoice `issuedDate`, or UTC today** |
| Fee type | The requested fee structure's `feeType ∈ coveredFeeTypes` |
| Billing period, academic year | **Not consulted** by the agreement hook |
| Currency | Checked against the tenant currency at create; amounts are used as-is |
| Competing agreements | Prevented: one activation lock per (school, student). If legacy data has several, the earliest `effectiveFrom` wins, with a WARN |
| Existing invoices | Once-per-term guard: any live invoice of the same **version chain** for this student → 409 `AGREEMENT_ACTIVE` |
| Version | The version resolved on D. An invoice pins `agreementId`, `agreementVersion` and `agreementChainId` |

## 3. Precedence matrix (one invoice, one student)

| # | Source | Applies to | Order / interaction |
|---|---|---|---|
| 1 | **Active agreement** | Covered fee types | Replaces the fee-structure line(s) with agreement line(s). Highest precedence |
| 2 | Fee structure (grade override before template) | Uncovered fee types | Standard line |
| 3 | Pro-rating (mid-term entry) | Standard lines only | Lowers the base. **Agreement lines are never pro-rated**: they are per-term totals |
| 4 | Sibling discount rule | Standard lines only | Replaces the manual discount on that line. Never touches agreement lines |
| 5 | Manual discount | Standard lines (keyed by fee structure id) | Cannot reach agreement lines (they carry a generated id) |
| 6 | Tax | Standard lines per fee structure | **Agreement lines carry 0% tax** (D-8) |
| 7 | Custom ad-hoc lines | Non-receivable lines only | Appended |
| 8 | `overrideAgreement` (`billing:manage`) | Whole request | Ignores the agreement **and skips the period and annual duplicate guards** (AG-03) |
| 9 | Charge adjustment, credit note, write-off | Issued invoice | Later corrections; unchanged by agreements |

Every generation path uses the same hook: single, preview, bulk preview, bulk worker and enrollment webhook.
Issuing a draft does **not** re-apply it (AG-04).

## 4. Amount semantics

- `fixed_total`:
  - The student's allocation is **one line, priced once per term**, on the first invoice that requests any
    covered fee type.
  - Later requests for covered types are refused (409) while that invoice is live.
- `per_student`:
  - Each (student, feeType) line prices when that fee type is requested.
  - After the first agreement invoice, other covered types are refused too. This is **#753 / AG-02**.
- `billingFrequency` is descriptive only. Instalments are partial payments.

## 5. Worked example

Internal-dev two-student agreement:
- fixed_total 20,000; `<student-A1>` 12,000, `<student-A2>` 8,000;
- covers tuition; 2026-09-01..2027-06-30; annual.

Catalog, as in the repro: tuition annual 18,000 (taxed 0), transport monthly 900. All figures are in paisa.

| Event | Expected (current policy) | Repro |
|---|---|---|
| Activate | No posting; balances unchanged | ✔ |
| Kartik: tuition + transport, A1 | 1,200,000 (agreement, v2) + 90,000 = **1,290,000** on issue | ✔ S1 |
| Kartik: same, A2 | 800,000 + 90,000 = **890,000** | ✔ S1 |
| Σ agreement lines A1 + A2 | **2,000,000 = totalAmount**, billed once | ✔ |
| Mangsir: tuition + transport, A1 | **Expected after FIN-AG.5:** transport 90,000 only, tuition dropped as already priced. Today: 409, nothing billed | ✗ S2 (AG-02) |
| Mangsir: transport only, A1 | 90,000 | ✔ |
| Override tuition for A2 after it was priced | **Expected after FIN-AG.6:** refused. Today: +1,800,000 | ✗ S2b (AG-03) |
| Year-end balance if nothing is paid | A1: 1,200,000 + 10 × 90,000; A2: 800,000 + 10 × 90,000 (10 transport months) | depends on AG-02 |

Reconciliation invariants for every step:
- `assertBooks()`.
- Σ live agreement-line amounts per (chain, student, term) ≤ the allocation (fixed_total) or Σ lines
  (per_student).
- No live catalog line for a covered fee type in the term, unless an audited override exists and the
  agreement invoice for that term is dead.

## 6. Versions and amendments

- Financial terms are immutable per `agreementId` once active. A financial change mints a new id in the same
  chain, and the old row becomes `superseded`.
- Invoices keep their original lines. Nothing re-prices historical invoices.
- **The term is already priced by the chain.** A new version does not re-bill it. To re-price, the operator
  cancels the old invoice (FIN-2.22 forbids this with payments; use a charge adjustment, FIN-5.5) and then
  generates under the new version.
- **Cancellation** does not touch issued invoices. Correcting them is a separate, explicit act: cancel if
  unpaid, otherwise charge adjustment or refund (Sprint 5).

## 7. Open policy decisions (owner)

**Pending policy review:** see [FINANCE_AGREEMENTS_POLICY_DECISION_REVIEW.md](FINANCE_AGREEMENTS_POLICY_DECISION_REVIEW.md),
which recommends approving, modifying or validating each row (proposed, not approved).

| ID | Question | Today | Proposed default |
|---|---|---|---|
| AG-D1 | Is the agreement amount a per-term total billed once (2026-07-05 decision), or split by `billingFrequency`? | Once per term | Keep "once per term". Show "billed / not yet billed" (FIN-AG.10) |
| AG-D2 | For `fixed_total` covering several fee types: one line on the first covered request, or split per fee type? | One line, full allocation | Keep one line. Later covered requests are dropped, not refused (FIN-AG.5) |
| AG-D3 | After cancelling an agreement that already priced the term, may the covered fees be billed again at catalog? | Yes, silently (S4) | Refuse while a live agreement invoice covers the fee type and term; correction goes through charge adjustment or cancel first (FIN-AG.8) |
| AG-D4 | Can `overrideAgreement` be used when the chain already priced the term? | Yes, and it skips the guards (S2b) | No: 409 `AGREEMENT_ALREADY_PRICED`; the override still runs the duplicate guards (FIN-AG.6) |
| AG-D5 | What does "version" mean to operators? | Concurrency counter | Add `termsVersion` (chain position); invoices pin it; UI shows "Terms v{n}" (ADR-AG-2) |
| AG-D6 | Maker-checker: may the creator activate? Does a financial version need re-approval? | Yes; no | Activation and financial versioning by a different `billing:manage` user, or by a Principal, per the Concessions policy |
| AG-D7 | Who may see an agreement summary on the Student Account? | Agreement reads need `billing:manage` | A redacted summary (title, status, covered types, this student's allocation, billed to date) at `billing:view`; full terms stay `billing:manage` |
| AG-D8 | Valid effective-date window | 1900–2100 | Within BS-convertible range **and** within ±2 years of the school's today **and** term ≤ 400 days; or within a configured academic year |
| AG-D9 | Authorise read-only pilot checks to size AG-01's impact | — | Owner decides |
| AG-D10 | One active agreement per student per school, whatever the fee type? Pre-activating next term? | Yes; no | Keep for V1; document it |
| AG-D11 | Tax on agreement lines | 0% (D-8) | Unchanged |
