# Family Financial Agreements — policy decision review (AG-D1 … AG-D11)

**Status:** review for owner approval. **Nothing here is approved,** and none of it changes Sprint AG or the
rollout plan until the owner decides.
**Reviews:** [billing rules §7](FINANCE_AGREEMENTS_BILLING_RULES.md#7-open-policy-decisions-owner)
(spike #893, PR #895, branch head `f4cd75fc`).
**Draft ADRs:** ADR-AG-1 … AG-4 have been amended in place. ADR-AG-5 ([billing schedule](decisions/agreement-billing-schedule.md))
and ADR-AG-6 ([tax](decisions/agreement-tax-treatment.md)) are new. All are **Proposed**.
**Questionnaire for the pilot school:** [Appendix A](#appendix-a--pilot-school-questionnaire).

Reading key:
- **Fact (code)** is checked against source at the cited file:line (backend `f4cd75fc`).
- **Fact (external)** is a published source, cited with its URL.
- **Inference** is a reasoned conclusion from facts.
- **Assumption** is not verified.
- **Confidence** uses three levels:
  - **Confirmed**: code, repro or an approved owner decision settles it;
  - **Evidence-supported**: facts point one way, but nobody has confirmed it;
  - **Requires validation**: it depends on the school, the owner or a qualified professional.

Paths are relative to `server/application/microservices/finance/src/` unless shown in full.

---

## 1. Decision approval matrix

| ID | Question | Category | Recommended V1 policy (short) | Confidence |
|---|---|---|---|---|
| AG-D1 | Bill once, or split by frequency? | **Requires owner/school validation** (recommend modifying) | The agreement keeps one negotiated total for its window. That total is **billed through an instalment schedule** fixed at activation: 1 instalment for `annual` / `one_time`, else one per month or quarter of the window. Each instalment bills once. Existing agreements keep today's behaviour (1 instalment) | Requires validation |
| AG-D2 | `fixed_total` over several fee types: one line or a split? | **Recommend modifying** | Every agreement line carries a fee type. A `fixed_total` that covers more than one fee type must state each student's split by fee type when it is created; there is no automatic proportional split. "Drop, not refuse" is approved as proposed | Evidence-supported |
| AG-D3 | Re-bill at catalog after cancelling? | **Recommend approving** | Refused while a live agreement invoice prices that fee type for that period. Correct by cancelling (if unpaid) or by a charge adjustment first | Confirmed (repro S4) |
| AG-D4 | Override after the term was priced? | **Recommend approving**, plus one addition | 409 `AGREEMENT_ALREADY_PRICED`. An override always runs the duplicate guards. **Addition:** an override needs a typed reason, stored on the durable bypass row | Confirmed (repro S2b) |
| AG-D5 | What "version" means | **Recommend approving** | Add `termsVersion`, the position in the chain. Invoices pin it with a terms hash. The UI shows "Terms v{n}". This is fixed V1 behaviour, not a setting | Confirmed (repro S3) |
| AG-D6 | Maker-checker | **Recommend modifying** | Activation and every financial version count as a **concession**. They need a Principal at the school or a TenantAdmin (`assertConcessionApprover`, the 2026-11-13 policy). A second Accountant is not enough. Self-approval by a Principal or TenantAdmin is allowed and recorded. Edits that change no money and cancellation stay at `billing:manage` with a reason | Evidence-supported |
| AG-D7 | Who sees the student summary | **Recommend modifying** | The redacted summary needs **finance staff** (`FinanceStaffGuard`) **and** `billing:view`. Parents, students and general staff, who also hold `billing:view`, are excluded. Full terms stay at `billing:manage`. The parent portal waits for ADR-AG-4 | Confirmed (role matrix) |
| AG-D8 | Valid date window | **Recommend modifying** | Hard rules: the date converts to BS, `from < to`, the term is at most 400 days, and the term has not ended at create. The **±2-year hard block is replaced** by a warning the operator must acknowledge when the window starts more than 6 months ahead, or does not fall within one academic year. The billing date for an invoice with a named period is the **start of that period** | Evidence-supported |
| AG-D9 | Read-only pilot checks | **Requires owner validation** | Authorise L1, L4 and L5 (plus L8: fee-structure `taxRate`) on the pilot, read-only, with sanitised output. FIN-AG.4 cannot be sized without them. If the Deployer's pilot read was already authorised, record that and close this decision | Requires validation |
| AG-D10 | One active agreement per student; pre-activation | **Requires owner/school validation** | Go-live: keep one active agreement per student per school. Invariant: two agreements never price the same (student, fee type, date). Fast follow, if the school confirms the need: (a) activate a next-year agreement that does not overlap ahead of time; (b) separate agreements for different fee types | Requires validation |
| AG-D11 | Tax on agreement lines | **Requires qualified accounting/legal confirmation** | Do not hard-code 0%. An agreement line takes the **tax treatment of the fee structures it replaces**. Until a Nepal-qualified accountant confirms the treatment, **refuse to activate an agreement that covers a fee type whose structure carries a non-zero `taxRate`** | Requires validation |

Summary:
- **Recommend approving:** AG-D3, D4 (with a typed reason) and D5.
- **Recommend modifying:** AG-D2, D6, D7 and D8.
- **Owner or school validation:** AG-D1 (a change is recommended), D9 and D10.
- **Qualified confirmation:** AG-D11.

---

## 2. What is already decided, and what this review reconsiders

| Earlier decision | Source | Status here |
|---|---|---|
| An agreement is a contract, not a receivable. Accrual at issue | billing rules §1; D-8 ([finance-policy-v1](decisions/finance-policy-v1.md)) | **Kept.** It matches NFRS 15 / IFRS 15 ¶108: a receivable is an unconditional right to consideration (§4.3) |
| Agreement amounts are per-term totals, billed **once per term per chain**; `billingFrequency` is descriptive (2026-07-05, deviation 9) | [epic](../family-billing/family-billing-agreements-epic.md) deviation 9; `billing-agreement.schema.ts` (packages) `:84-91`, `:343-352` | **Reconsidered, on new evidence** (AG-D1). The negotiated total stays the contract measure. Only *when* it is billed changes. See AG-D1 for the evidence |
| D-8 "agreement lines carry 0% tax" | finance-policy-v1 "Deferred to Later" | **This is not an affirmative tax ruling.** The owner deferred D-8 ("today's behaviour stands"). AG-D11 leaves the 0% outcome in place for untaxed fees and closes the gap for taxed ones |
| Concessions (2026-11-13): any reduction of what a family owes without cash needs a Principal or TenantAdmin, whatever the amount | finance-policy-v1 "Concessions"; `common/utils/concession-approver.ts:11-35` | **Applied** to AG-D6 |
| Finance staff = TenantAdmin, Principal, VicePrincipal and Accountant | finance-policy-v1 "Finance-staff roles"; `common/guards/finance-staff.guard.ts:17` | **Applied** to AG-D7 |
| Cancelling an invoice that holds payments is refused (D-2). Withdrawal and transfer are deferred (D-7) | finance-policy-v1 | Kept. AG-D3 depends on D-2 |
| Ledger and audit immutability, 7-year retention (D-12) | [ledger-immutability](decisions/ledger-immutability.md) | Kept. The agreement lifecycle joins the durable audit (FIN-AG.12) |

---

## 3. Code facts the review depends on

| # | Fact (code) | Where |
|---|---|---|
| C1 | The term lock key has **no term in it**: `AGREEMENT_TERM_LOCK#{school}#{student}#{chain}`, with TTL = effectiveTo + 30 days. "Once per term" therefore means **once per agreement window**. For a Baisakh–Chaitra agreement, that is once a year | `common/entities/billing-agreement.entity.ts:112-138`; `invoices/invoices.service.ts:1003-1016` |
| C2 | `fixed_total` puts the student's whole allocation on one line with **no `feeType`**, however many covered types were requested | `invoices/invoices.service.ts:447-454` |
| C3 | Agreement lines are hard-coded to `taxRate: 0`, `discount: 0`. The catalog line they replace keeps its own `taxRate` | `invoices/invoices.service.ts:1014-1024`; catalog tax `:2139` |
| C4 | An invoice has **one `dueDate`**. "Overdue" is derived from it: `partially_paid AND dueDate < today`. No instalment schedule exists in Finance | `invoices/invoices.service.ts:2629-2634` |
| C5 | The billing date D is `issuedDate`, or UTC today. It is not the billing period | `invoices/invoices.service.ts:1904`, `:5508` |
| C6 | Activation sets `approvedBy` to the activating user, with **no role or maker check**. Versioning inherits `approvedBy` | `agreements/agreements.service.ts:728-733`; `versionActiveAgreement` `:1263` |
| C7 | The financial fields that force a new version: type, terms, covered types, students, dates, frequency and currency | `agreements/agreements.service.ts:188-197` |
| C8 | `billing:view` is granted to **Staff, Student and Parent**, as well as to finance roles | identity `common/entities/role-assignment.entity.ts:220-263` |
| C9 | The Concessions approver is Principal at the school, or TenantAdmin | `common/utils/concession-approver.ts:11`, `:23-35` |
| C10 | One activation lock per (school, student). The resolver picks the earliest `effectiveFrom` when several match | `billing-agreement.entity.ts:15-17`, `:99-110`; `agreements/agreement-resolver.service.ts:124-141` |
| C11 | An override skips the annual and period guards | `invoices/invoices.service.ts:1949`, `:1979` |
| C12 | `billingFrequency` takes `one_time | monthly | quarterly | annual`. There is no "term" value | `packages/shared-types/src/schemas/finance/common.ts:29-35` |

---

## 4. External research

### 4.1 Nepal private-school fee regulation (facts, from secondary sources)

- **Fact (external):** the Ministry of Education's *Institutional School Fee Determination Criteria Directive,
  2072* (2015) sets 14 permitted fee heads, including monthly tuition, annual, admission, examination,
  transport, hostel and meals. It also sets these limits:
  - monthly tuition is charged for no more than 12 months a year;
  - admission is charged once, capped at one month's tuition;
  - the annual fee is capped at two months' tuition;
  - the examination fee is capped at 50% of monthly tuition;
  - transport fees need approval from two-thirds of the parents who use the service.

  In April 2026 the ministry reinforced the directive, ordered refunds of fees collected above approved levels
  or before the session, and told local governments to enforce it. Fee structures need local-government
  approval.
  [Kathmandu Post, 2026-04-08](https://kathmandupost.com/national/2026/04/08/government-reinforces-2015-fees-guidelines-for-private-schools);
  [Ratopati](https://english.ratopati.com/story/60921/complaints-about-private-school-fees-continue-unabated-fifty-calls-to-the-help-desk-within-an-hour)
  (cites Education Regulations 2059, rule 146);
  [Edusanjal fee rules](https://edusanjal.com/blog/fees-in-private-schools-in-nepal-rules-structure/).
- **Fact (external):** on 2026-04-02 the Supreme Court issued an interim order that schools must enrol
  students only after the academic session begins (Baisakh 1). The final judgment was not found.
  [Kathmandu Post](https://kathmandupost.com/national/2026/04/08/government-reinforces-2015-fees-guidelines-for-private-schools).
- **Fact (external):** institutional schools must give free places to at least 10% of students (12% above
  500 students, 15% above 800), under the Compulsory and Free Education Act 2075. One source says informal
  discounts "cannot be counted as scholarships".
  [CollegeNP](https://www.collegenp.com/news/private-school-scholarship-distribution-nepal);
  [Edusanjal](https://edusanjal.com/blog/fees-in-private-schools-in-nepal-rules-structure/).
- **Fact (external):** a PABSON office-holder said member schools follow the directive. Critics dispute it.
  **No published uniform PABSON billing practice was found:** nothing on sibling deals, instalments or
  agreements. Sibling discounts exist at some Kathmandu schools (one listing shows 10% for the second child
  and 15% for later children) but are not uniform.
  [Doris listing](https://www.doris.school/schools/nepal/himalayan-whitehouse-international-school).
- **Inference:**
  - The regulated unit is **monthly tuition**, with other heads capped relative to it. A Nepal school's normal
    billing rhythm is therefore monthly, and some heads are annual or one-off.
  - A negotiated annual deal that EdForge bills in full on the first invoice of the year puts the whole year
    on the family's account in Baisakh. Whether the law treats that as "advance fee collection" is a
    **legal question**, not settled here. It is a risk worth avoiding by default.
  - Fee-head caps can only be evidenced if billed amounts keep their fee type (AG-D2).

### 4.2 Nepal tax (facts, needing a Nepal-qualified accountant)

- **Fact (external, secondary):** VAT Act 2052, Schedule 1, lists educational services among exempt
  supplies. Exempt is not zero-rated: there is no input credit. The exact scope (for example hostel, canteen
  and transport supplied by a school) varies between summaries.
  [canotes summary](https://canotes.vercel.app/sectionnote/Exemptions-Schedule-1-VAT-032310);
  [Kintsugi guide](https://trykintsugi.com/sales-tax-guides/apac/nepal).
- **Fact (external):** the Finance Act for FY 2083/84 (from 2026-07-17) levies a **3% education equity fee
  on all fees private educational institutions charge students**. The Inland Revenue Department collects it.
  Public educational trusts are exempt.
  - On 2026-07-21 the government announced a withdrawal under the Finance Act's waiver power.
  - On 2026-07-22 the IRD said the fee "is still in force" until Cabinet approval and Gazette publication.
  - **Its current status was not confirmed.**

  [Edusanjal](https://edusanjal.com/news/government-mandates-3-education-equity-service-fee/);
  [Edusanjal, withdrawal](https://edusanjal.com/news/government-to-withdraw-3-equity-tax-on-private-education-and-health-services/);
  [Kathmandu Post, 2026-07-22](https://kathmandupost.com/national/2026/07/22/refunds-uncertain-after-government-rolls-back-equity-tax-on-education-and-health-services).
- **Not found:** any rule on whether a school must show the levy on the student's bill or absorb it, or on
  TDS on fee receipts. **Assumption:** none applies to parent payments. Confirm with an accountant.

### 4.3 Financial reporting (NFRS)

- **Fact (external):** NFRS are converged with IFRS. NFRS for SMEs has been mandatory since 2024-07-16 for
  SMEs without public accountability. Micro entities may use NAS for MEs. A private school's framework
  depends on its size and legal form.
  [IFRS Foundation, Nepal profile](https://www.ifrs.org/use-around-the-world/use-of-ifrs-standards-by-jurisdiction/view-jurisdiction/nepal).
  ASB Nepal lists "Recognition of Revenue from Tuition Fees (IFRS 15)" as a topic. The text was unavailable
  (HTTP 503) ([ASB newsletter](https://asbnepal.gov.np/storage/media/file/1/E-NEWSLETTER/Final%20ASB%20Newsletter%20April-June%202025(Quarterly)docx%20(2).pdf)).
- **Fact (external):** IFRS 15 / NFRS 15 (paragraph text via the identical AASB 15:
  [AASB 15](https://standards.aasb.gov.au/node/94)):
  - ¶108: a receivable is a right to consideration that is unconditional, needing only the passage of time.
  - ¶106: when payment is due before the service is performed, a contract liability is presented.
  - ¶18–21 (from the standard; verify against ASB Nepal's NFRS 15 text): a contract modification that changes
    the price of the services still to come is accounted for **prospectively**. Services already transferred
    are not re-measured.
- **Inference for EdForge:**
  1. "An agreement is a contract, an invoice is the receivable" is correct, and it is kept.
  2. "Historical invoices are never re-priced; a new version applies to what has not yet been billed" matches
     the treatment of a prospective modification (AG-D5, ADR-AG-3).
  3. Billing a full year in Baisakh creates a receivable for services not yet performed. EdForge has no
     contract-liability ledger (audit §6, "invoice debit is the only proxy"). Its "billed" figures for that
     month would overstate the month's earned income. This is acceptable only while reports are labelled
     "billed" and not "revenue". It is a further, but secondary, reason for AG-D1's instalments.

### 4.4 Internal control in small institutions

- **Fact (external):** COSO's guidance for smaller entities accepts that full segregation of duties may be
  impossible. It relies on compensating controls: management review of system reports, review of
  reconciliations, and sampled checks of transactions.
  [Cooley summary of COSO 2006 guidance](https://www.cooley.com/news/insight/2006/new-coso-guidance-for-smaller-companies);
  [Bonadio, compensating controls](https://www.bonadio.com/article/addressing-internal-control-gaps-compensating-controls-for-lack-of-segregation-of-duties/).
- **Inference:** a strict "different person" rule would block a school with one Principal and one
  Accountant. "The approver holds authority (the Principal), and self-approval is visible in a report" is the
  proportionate control. It is also what the owner already chose for concessions.

---

## 5. Decision analysis

### AG-D1 — Billing basis: once per window, or by instalment

| Field | Analysis |
|---|---|
| **Decision** | When an agreement's negotiated amount becomes a receivable: all at once, or in instalments over the window |
| **Current proposal** | Keep "once per term" (2026-07-05). Show "billed / not yet billed" (FIN-AG.10) |
| **Alternatives** | **A.** Once per window (today). **B.** An instalment schedule derived from `billingFrequency` and fixed at activation. Each instalment is keyed by its billing period and bills at most once. Σ instalments = allocation. **C.** Operator-entered free schedule (dates and amounts). **D.** Restrict agreements to one month or one term, so that "once" is short |
| **Recommendation** | **B**, conditional on the school's answer (Q1). Details:<br>• `annual` and `one_time` give 1 instalment. That is behaviour A, so existing agreements are unchanged.<br>• `monthly` gives one instalment per BS month in the window; `quarterly` gives one per three months.<br>• Amounts split equally in paisa, with the remainder on the last instalment.<br>• An instalment prices when an invoice for its billing period requests a covered fee type.<br>• Instalments are never merged automatically. Billing two months on one invoice means requesting two periods.<br>• The lock key gains the instalment (period) key ([ADR-AG-5](decisions/agreement-billing-schedule.md)) |
| **Rationale** | *New evidence that justifies revisiting 2026-07-05:*<br>(1) **C1:** "term" is in fact the agreement window, so an annual deal bills 12 months in Baisakh. The 2026-07-05 framing ("per term") did not make that consequence explicit.<br>(2) **C4:** one due date means the whole year turns **overdue** on the first missed date, even when the family pays the agreed monthly amount. Reminders and statements are then wrong in practice, though not in the books.<br>(3) **§4.1:** Nepal fees are regulated monthly, and collecting ahead of the session is under active enforcement (2026).<br>(4) **AG-17:** the full allocation can land on an admission invoice.<br>(5) **§4.3:** a version mid-year can only be prospective if part of the amount is still unbilled; under A nothing is.<br>*Against B:* more lock rows and more scheduling code. Mitigation: B reuses the existing `billingPeriodKey` machinery, and A remains the N = 1 case. C is rejected for V1 as needless configuration. D is rejected because a renewal every month is unworkable with AG-D10 |
| **Configuration** | **School policy per agreement**, via the existing `billingFrequency` field. No new tenant setting. Invariant: **Σ billed agreement lines ≤ allocation**, and each instalment bills at most once |
| **Consequences** | • *Invoices:* monthly agreement invoices carry one instalment each, beside uncovered fees.<br>• *Accounts and statements:* the balance grows month by month, as with standard fees.<br>• *Payments:* unchanged.<br>• *History:* invoices already issued under A stay as they are. Agreements already active keep N = 1 unless the school asks for a new version.<br>• *FIN-AG.5* gains a period dimension. *FIN-AG.10*'s "not yet billed" becomes the sum of the unbilled instalments |
| **Confidence** | **Requires validation** (Q1). The direction is evidence-supported |

**Example.**
- The deal: tuition at 60,000 for Baisakh–Chaitra 2083, against a catalog of 6,000 × 12 = 72,000.
- **A (today):** the Baisakh invoice carries 60,000 plus transport. With a due date of Baisakh 15 and 5,000
  paid on time, the invoice is `partially_paid` and overdue for 55,000 from Baisakh 16.
- **B, monthly:** each month's invoice carries 5,000 plus transport. Nothing is overdue while the family pays
  as agreed.

### AG-D2 — `fixed_total` over several fee types

| Field | Analysis |
|---|---|
| **Decision** | How a family total that covers, for example, tuition and exam is represented on invoices |
| **Current proposal** | One line at the full allocation. Later covered requests are dropped, not refused |
| **Alternatives** | **A.** One line with no fee type (today, C2). **B.** An automatic proportional split by catalog price (rejected in ADR-AG-1: arbitrary, with no contract basis). **C.** An operator-entered split per (student, fee type) at create; the sum must equal the student's allocation. **D.** `fixed_total` limited to one covered fee type; use `per_student` for more |
| **Recommendation** | **C**, with **D's effect when only one fee type is covered** (the split is implicit). "Dropped, not refused" (FIN-AG.5) is **approved as proposed**. Agreements already active with several types are grandfathered as A, and FIN-AG.3 lists them |
| **Rationale** | • *Fee-level traceability:* refunds of one fee head, the regulatory caps (§4.1), fee-type income reports and tax inheritance (AG-D11) all need the fee type on every receivable line.<br>• *Student-level traceability* already holds, since invoices are per student.<br>• C keeps the family's negotiated total, which is the contract, and costs the operator one extra table at create |
| **Configuration** | **Platform invariant:** every agreement-priced line carries a `feeType`, and Σ lines per student = allocation |
| **Consequences** | • *Invoices:* one agreement line per covered fee type.<br>• *Statements:* clearer.<br>• *Payments:* unchanged.<br>• *History:* old one-line invoices are untouched; reports show their fee type as "agreement (bundle)" |
| **Confidence** | **Evidence-supported.** Q2 checks whether the school needs a split by fee head |

**Example.** A family total of 30,000 covers tuition and exam for one student. Under A the report shows a
30,000 "agreement" line, with tuition income and exam income unknown. Under C the lines read tuition 27,000
and exam 3,000. The exam figure can then be checked against the cap of 50% of monthly tuition.

### AG-D3 — Re-billing at catalog after a cancel

| Field | Analysis |
|---|---|
| **Decision** | Whether covered fees can be billed again at catalog once an agreement that priced them is cancelled |
| **Current proposal** | Refuse while a live agreement invoice covers the fee type and term. Correct through a charge adjustment, or cancel first (FIN-AG.8) |
| **Alternatives** | Allow it silently (today; S4 shows 12,000 + 18,000). Allow it with a warning. Refuse it (proposal) |
| **Recommendation** | **Approve.** Under AG-D1 B, the unit is (fee type, instalment period). A cancel is **prospective**: unbilled instalments stop and billed ones stand. Re-billing at catalog for an unbilled period after a cancel is allowed. That is the purpose of cancelling |
| **Rationale** | "No silent duplicate receivables" is a non-negotiable principle. It is consistent with D-2 (no cancel with payments) and the Concessions route for corrections |
| **Configuration** | **Platform invariant** |
| **Consequences** | Invoices are never doubled. A correction leaves an audited instrument (a cancel, or a charge adjustment approved by the Principal) |
| **Confidence** | **Confirmed** (repro S4; principle) |

### AG-D4 — Override after the term was priced

| Field | Analysis |
|---|---|
| **Decision** | What `overrideAgreement` may do once the agreement has billed a fee and period |
| **Current proposal** | 409 `AGREEMENT_ALREADY_PRICED`. The override still runs the duplicate guards |
| **Alternatives** | Today (C11: it skips the guards and double-bills). Remove the override entirely. The proposal |
| **Recommendation** | **Approve**, and also **require a typed reason (≥ 10 characters)** on every override, stored on the durable bypass audit row. Keep the `billing:manage` gate. No Principal is needed, because an override bills catalog, which never lowers what is owed |
| **Rationale** | An override is a legitimate "the deal does not apply to this invoice" act. The family may then owe more than agreed, so the reason must be on record. The guard closes the double-billing path |
| **Configuration** | **Fixed V1 behaviour** |
| **Consequences** | No receivable doubles. Provenance shows the bypass with its reason |
| **Confidence** | **Confirmed** (repro S2b) |

### AG-D5 — Meaning of "version"

| Field | Analysis |
|---|---|
| **Decision** | Which number tells an operator, or an auditor, the terms that priced an invoice |
| **Current proposal** | Add `termsVersion` (chain position). Invoices pin it, and the UI shows "Terms v{n}" (ADR-AG-2) |
| **Alternatives** | Keep the concurrency `version` (misleading, S3). Show only `agreementId` (correct but opaque). The proposal plus a terms hash |
| **Recommendation** | **Approve ADR-AG-2 as proposed**, including the hash and the pinned title. Under AG-D1 B, a new version **re-plans only the unbilled instalments**. The new allocation minus what the chain has billed is spread over the instalments left. If that is negative, the version is refused, and the operator uses a charge adjustment (a concession). See ADR-AG-3 |
| **Rationale** | It proves which approved terms priced each invoice, which is the spike's acceptance criterion. Prospective modification matches NFRS 15 ¶18–21 (§4.3) |
| **Configuration** | **Fixed V1 behaviour** |
| **Consequences** | Additive fields. Old invoices are proven by `agreementId` |
| **Confidence** | **Confirmed** (repro S3) |

**Example.**
- The deal: an allocation of 60,000, monthly, with Baisakh–Asar billed (3 × 5,000 = 15,000).
- Before Shrawan is billed, it is re-negotiated to 48,000. The remaining 9 instalments become (48,000 − 15,000) / 9 =
  3,666.66 each, with 3,666.72 on the last.
- A re-negotiation to 12,000 is refused (below the 15,000 already billed), and the operator is pointed to a
  charge adjustment.

### AG-D6 — Maker-checker

| Field | Analysis |
|---|---|
| **Decision** | Who may activate an agreement, or change its money terms |
| **Current proposal** | A different `billing:manage` user, or a Principal |
| **Alternatives** | Anyone with `billing:manage` (today, C6). A different user of any finance role. Threshold-based (for example, a discount over X needs a Principal). The approved Concessions rule |
| **Recommendation** | **Modify to the Concessions rule:**<br>• activation, and each financial version, require `assertConcessionApprover` (Principal at the school, or TenantAdmin), as a new `ConcessionAction` `agreement_activate`;<br>• `approvedBy` / `approvedAt` record the approver (ADR-AG-2);<br>• self-approval by the approver role is allowed; the agreements list and FIN-AG.3 show "created and approved by the same person";<br>• creating and editing drafts stays at `billing:manage`;<br>• edits that change no money (title, payer contact, notes) need no approval;<br>• cancelling needs `billing:manage` and a reason. Cancelling ends a concession, so it does not lower what is owed. |
| **Rationale** | • An agreement priced below catalog is, in substance, a reduction of what a family owes without cash. The owner has ruled (2026-11-13) that every such reduction needs a Principal or TenantAdmin, **whatever the amount**.<br>• The proposed default (a second Accountant) would let an agreement do what a charge adjustment of the same size cannot. Example: catalog 54,000 against an agreed 40,000 for three siblings, a 14,000 concession activated by an Accountant.<br>• A threshold would contradict the "whatever the amount" ruling.<br>• Allowing self-approval by the authority follows COSO's small-entity compensating controls (§4.4) |
| **Configuration** | **Platform invariant**, reusing the existing approver roles. No new setting |
| **Consequences** | One extra approval step per agreement. The pilot's active agreements are not re-approved retroactively, but FIN-AG.3 lists their activators, and FIN-AG.4's recreate step is activated by a Principal |
| **Confidence** | **Evidence-supported** (approved policy plus C9). Owner question O1 confirms that agreements are concessions |

### AG-D7 — Visibility on the Student Account

| Field | Analysis |
|---|---|
| **Decision** | Who may see that a student is under an agreement, and which parts of it |
| **Current proposal** | A redacted summary at `billing:view`; full terms at `billing:manage` |
| **Alternatives** | `billing:manage` only (today; the VicePrincipal cannot see it). `billing:view` (the proposal). Finance staff + `billing:view`. Parents see their own child's |
| **Recommendation** | **Modify:**<br>• **The summary** (title, status, covered types, this student's allocation, billed / not yet billed) needs `FinanceStaffGuard` **and** `billing:view`. That means TenantAdmin, Principal, VicePrincipal and Accountant.<br>• **Full terms** (other students' allocations, the family total, payer contact, notes) stay at `billing:manage`.<br>• **Parents and students:** nothing in V1. Their invoices already show the agreement line. A portal view waits for the relationship-based authorisation in ADR-AG-4 |
| **Rationale** | C8: `billing:view` is held by Staff, Student and Parent. The proposal as written would expose a family's negotiated pricing to any staff member, and to parents on a route that is not scoped to the child. Negotiated pricing is commercially sensitive between families. The finance-staff definition is already approved |
| **Configuration** | **Platform invariant** (role-based) |
| **Consequences** | The authz-coverage spec gains a row: Staff, Parent and Student → 403 on the summary |
| **Confidence** | **Confirmed** (role matrix) |

### AG-D8 — Effective-date window

| Field | Analysis |
|---|---|
| **Decision** | Which agreement dates are accepted |
| **Current proposal** | Within the BS range **and** within ±2 years of today **and** a term ≤ 400 days; or within a configured academic year |
| **Alternatives** | Any date from 1900 to 2100 (today). The proposal. Academic-year alignment as a hard rule. Hard invariants plus soft warnings |
| **Recommendation** | **Modify:**<br>• *Hard rules:* the date converts to BS (which catches AG-01); `from < to`; term ≤ 400 days; `effectiveTo ≥` the school's today at create.<br>• *Soft rules, as a warning with an acknowledgement:* the window starts more than 6 months ahead; it crosses an academic-year boundary when academic years are configured; it starts before the current academic year.<br>• *Billing date:* for an invoice whose `billingPeriod` resolves to a period, D = the start of that period; otherwise `issuedDate`; otherwise the school's today (FIN-AG.17) |
| **Rationale** | • The BS range alone stops the pilot defect.<br>• A ±2-year hard block is arbitrary. It would also block a legitimate correction of an old agreement, while catching no BS-typed date the BS check misses.<br>• The 400-day cap stays, because fees are re-approved yearly (§4.1) and the lock spans the window.<br>• Using the period start fixes AG-13's edge case: an invoice for Poush issued in Mangsir is priced under the agreement that applies to Poush |
| **Configuration** | **Platform invariant** (the hard rules). The soft rules read the **school's** academic years; there is no new setting |
| **Consequences** | Existing mis-dated rows are reported, not changed (FIN-AG.3 / AG.4) |
| **Confidence** | **Evidence-supported** |

### AG-D9 — Read-only pilot checks

| Field | Analysis |
|---|---|
| **Decision** | Whether the agent may read pilot data, read-only, to size AG-01 |
| **Current proposal** | The owner decides |
| **Recommendation** | **Authorise** L1, L4 and L5, plus L8 (`taxRate` and `feeType` of the covered fee structures). Conditions: read-only, `GET` or Query only, output sanitised to counts and amounts, and no identifiers in the repo. If the Deployer's current pilot read was authorised, record the authorisation on PR #895 and close this decision |
| **Rationale** | FIN-AG.4 remediation and AG-D11's interim guard both depend on these facts |
| **Configuration** | Not a product policy |
| **Consequences** | None to the books |
| **Confidence** | **Requires validation** (owner) |

### AG-D10 — Several agreements per student; pre-activation

| Field | Analysis |
|---|---|
| **Decision** | Whether a student may hold more than one active agreement (for different fee types, or for consecutive years) |
| **Current proposal** | Keep one active agreement per student per school; document it |
| **Alternatives** | **A.** One per student (today, C10). **B.** One per (student, fee type). **C.** A, plus scheduled activation of a non-overlapping next window. **D.** B and C together |
| **Recommendation** | **Go-live: A**, with the invariant written down: two agreements never price the same (student, fee type, date). **Fast follow, if the school confirms the need:**<br>• **C**, if the school prepares next year's deals before Baisakh 1. Baisakh 1 is a known renewal crunch, and bulk billing may run on that day;<br>• then **B**, if it has separate tuition and transport deals.<br>Interim: one agreement can cover several fee types, so a separate deal can be folded into a new version |
| **Rationale** | B needs the resolver to return several agreements and the hook to merge them, which is the largest change in this review. It should not be built before a school asks for it. C is small, because the lock already carries `effectiveTo` and a TTL |
| **Configuration** | **Fixed V1 behaviour** |
| **Consequences** | No change at go-live |
| **Confidence** | **Requires validation** (Q3, Q4) |

### AG-D11 — Tax on agreement lines

| Field | Analysis |
|---|---|
| **Decision** | Which tax, if any, applies to an agreement-priced line |
| **Current proposal** | 0%, unchanged (D-8) |
| **Alternatives** | **A.** 0% hard-coded (today, C3). **B.** Inherit the replaced fee structures' `taxType` and `taxRate`. **C.** An explicit tax field on the agreement |
| **Recommendation** | **B** ([ADR-AG-6](decisions/agreement-tax-treatment.md)). It needs AG-D2's per-fee-type lines, so that each line inherits from one fee type. When the replaced structures of one fee type carry different rates, the agreement is refused. **Interim, before the accountant confirms:** refuse to create or activate an agreement that covers a fee type whose active structures carry `taxRate > 0`, with 400 `AGREEMENT_COVERS_TAXED_FEE`. FIN-AG.3 lists any existing case |
| **Rationale** | • A hard-coded 0% means an agreement **silently removes** any tax the school charges on that fee. That breaks tax compliance quietly whenever a taxed fee is covered.<br>• Education appears VAT-exempt (§4.2), so B gives 0% for normal tuition: **today's outcome, for the right reason**.<br>• The 3% education equity fee (FY 2083/84) was legally in force as of 2026-07-22, with its withdrawal pending in the Gazette. Whether a school bills it as a line or absorbs it is unknown, so the rate cannot be decided in this review |
| **Configuration** | **Platform invariant:** an agreement never changes a fee's tax treatment. The rate itself is **school policy** on the fee structure, as today |
| **Consequences** | Usually none, because most fees are untaxed. Where a fee is taxed, the agreement invoice carries the correct tax |
| **Confidence** | **Requires validation** by a Nepal-qualified accountant: the VAT scope for hostel, transport and canteen supplied by a school; the equity fee's status and how it is presented; TDS, if any |

---

## 6. Invariants versus configuration

**Platform invariants** (always enforced; never a setting):
1. An agreement never posts. A receivable exists only on an issued invoice.
2. No two live receivables for the same (student, fee type, billing period). An override is refused once the
   fee and period are priced (AG-D3, D4).
3. Σ live agreement lines per (chain, student) ≤ the allocation, and each instalment bills once (AG-D1).
4. Issued invoices are never re-priced. Agreement changes are prospective (AG-D5).
5. Every agreement line carries a fee type and the tax treatment of the fee it replaces (AG-D2, D11).
6. Activation and financial versions are approved by a concession approver (AG-D6).
7. The summary is for finance staff; full terms need `billing:manage` (AG-D7).
8. Dates convert to BS, the term is ≤ 400 days, and two agreements never price the same (student, fee type,
   date) (AG-D8, D10).

**School policy** (data the school enters, not a tenant setting): `billingFrequency` per agreement; tax rates
on fee structures; academic years.

**No new tenant settings are recommended.**

---

## 7. Minimum questions

### For the product owner (decisions only the owner can make)

| # | Question | Decides |
|---|---|---|
| O1 | Is an agreement priced below catalog a **concession** under the 2026-11-13 policy, so that a Principal or TenantAdmin must activate it? | AG-D6 |
| O2 | Do you authorise the read-only pilot checks (L1, L4, L5, L8)? Or confirm that the Deployer's current pilot read is authorised | AG-D9 |
| O3 | Given the new evidence (§5, AG-D1), may the 2026-07-05 "once per term" decision be revised to an instalment schedule, **if** the school confirms Q1? | AG-D1 |
| O4 | Will you engage a Nepal-qualified accountant on §4.2, and approve the interim refusal of agreements over taxed fees until then? | AG-D11 |

Everything else (D3, D4, D5, D7, D8 and the AG-D10 go-live rule) is an engineering or accounting-integrity
call, and this review makes it.

### For the pilot school

See [Appendix A](#appendix-a--pilot-school-questionnaire): Q1–Q7.

---

## 8. Safe interim behaviour until the policies are approved

| Area | Interim behaviour | Why it is safe |
|---|---|---|
| Override (D4) | FIN-AG.0 as planned: no "Override & generate" once the term is priced | It closes the double-billing path |
| Mixed requests (D2) | Staff bill covered and uncovered fees on separate invoices after the first agreement invoice (FIN-AG.0 guide) | Nothing goes unbilled and nothing is doubled |
| Cancel and re-bill (D3) | The guide says not to bill covered fees at catalog after a cancel until the agreement invoice is cancelled or adjusted. FIN-AG.3 reports `CATALOG_LINE_UNDER_AGREEMENT` | Any duplicate is detected |
| Billing basis (D1) | Keep once per window. On the agreement invoice, set the due date to the date the school expects the **last** agreed payment, and record the agreed instalment plan in the invoice notes | The amount is correct. The account is not shown as overdue while the family keeps to the plan. **Trade-off:** arrears are not flagged automatically; the accountant reviews them monthly |
| Dates (D8) | FIN-AG.2, then FIN-AG.1, as planned (the BS range and 400 days are uncontroversial). The ±2-year rule is left out until approved | It stops new AG-01 rows |
| Maker-checker (D6) | Procedural, until enforced in code: the Principal activates every agreement, and the accountant keeps a list of who activated each one | Matches the Concessions rule |
| Visibility (D7) | Unchanged: `billing:manage` only | Nothing is exposed |
| Several agreements (D10) | Unchanged: one per student | Never doubles |
| Tax (D11) | Do not cover a taxed fee type with an agreement. FIN-AG.3 lists any that do | No silent loss of tax |

None of these changes the Sprint AG tickets. The items that need code (the D11 guard, the D4 reason, and the
D6 approver) are candidates for tickets **after** approval.

---

## 9. Where the pending live evidence would change this review

| If the Deployer finds… | Effect |
|---|---|
| Pilot fee structures for covered types with `taxRate > 0` | AG-D11 becomes urgent: issued agreement invoices under-charge tax. Add the affected invoices to FIN-AG.4's correction list |
| Pilot agreements with `billingFrequency: monthly` or `quarterly` | Strong evidence for AG-D1 B; Q1 is close to answered |
| Pilot `fixed_total` agreements covering several fee types | AG-D2 grandfathering matters. Ask the school for the split before recreating them (FIN-AG.4) |
| Pilot agreements activated by their creator | AG-D6: FIN-AG.4's recreate must be activated by the Principal |
| Covered students with live catalog invoices for covered fees in the term | The size of FIN-AG.4. It does not change any policy here |
| Internal-dev invoices that differ from S1–S6 | Re-check AG-D3 and D4. They are not expected to differ, because the repro ran the real services |

---

## Appendix A — Pilot-school questionnaire

*For the school's accountant or principal. About ten minutes. There are no wrong answers: we want to know
how your school works. Please use no student or family names.*

1. **Paying a special deal.** When you agree a special fee for a family for the year, how is it paid?
   - [ ] All at once at the start of the year
   - [ ] Each term
   - [ ] Each month
   - [ ] It depends on the family

   Should the family's bill show **the whole year's amount at the start**, or **one month (or term) at a time**?
2. **Deals over several fees.** If a deal covers more than one fee (for example tuition and exam), do you agree
   one total, or a separate amount for each fee? Do your reports need to show how much of the deal is tuition
   and how much is exam?
3. **Two deals for one student.** Does any student have two separate deals, for example one for tuition and
   another for transport or hostel?
4. **Next year's deals.** Do you agree next year's deals **before** the new year starts (before Baisakh 1)?
5. **Who approves.** Who agrees a special fee deal with a family, and who must approve it before it is used?
   Does the Principal always approve?
6. **Tax and levies.** Does any fee you charge carry VAT or the 3% education levy? If so, is it added to the
   parent's bill as a separate amount, or paid by the school out of the fee?
7. **Changing a deal mid-year.** If a family's deal changes during the year, from which month should the new
   amount apply? Should months already billed stay as they were?

*Optional:* do you count any family with a special deal towards the government's free-scholarship quota?

Each answer maps to a decision: 1 → AG-D1; 2 → AG-D2; 3, 4 → AG-D10; 5 → AG-D6; 6 → AG-D11; 7 → AG-D5 /
ADR-AG-3; optional → reporting, out of V1.

---

## Sources

- Kathmandu Post, "Government reinforces 2015 fees guidelines for private schools", 2026-04-08 —
  https://kathmandupost.com/national/2026/04/08/government-reinforces-2015-fees-guidelines-for-private-schools
- Ratopati, complaints about private school fees —
  https://english.ratopati.com/story/60921/complaints-about-private-school-fees-continue-unabated-fifty-calls-to-the-help-desk-within-an-hour
- Edusanjal, fees in private schools in Nepal: rules and structure —
  https://edusanjal.com/blog/fees-in-private-schools-in-nepal-rules-structure/
- CollegeNP, private school scholarship distribution —
  https://www.collegenp.com/news/private-school-scholarship-distribution-nepal
- School directory listing (sibling discount example) —
  https://www.doris.school/schools/nepal/himalayan-whitehouse-international-school
- VAT Schedule 1 summaries — https://canotes.vercel.app/sectionnote/Exemptions-Schedule-1-VAT-032310 ;
  https://trykintsugi.com/sales-tax-guides/apac/nepal
- Edusanjal, 3% education equity fee — https://edusanjal.com/news/government-mandates-3-education-equity-service-fee/
- Edusanjal, withdrawal announced —
  https://edusanjal.com/news/government-to-withdraw-3-equity-tax-on-private-education-and-health-services/
- Kathmandu Post, "Refunds uncertain after government rolls back equity tax", 2026-07-22 —
  https://kathmandupost.com/national/2026/07/22/refunds-uncertain-after-government-rolls-back-equity-tax-on-education-and-health-services
- IFRS Foundation, Nepal jurisdiction profile —
  https://www.ifrs.org/use-around-the-world/use-of-ifrs-standards-by-jurisdiction/view-jurisdiction/nepal
- AASB 15 (identical to IFRS 15), ¶105–109 — https://standards.aasb.gov.au/node/94
- ASB Nepal newsletter, April–June 2025 (the tuition-revenue topic; the text was unavailable at research time) —
  https://asbnepal.gov.np/storage/media/file/1/E-NEWSLETTER/Final%20ASB%20Newsletter%20April-June%202025(Quarterly)docx%20(2).pdf
- COSO guidance for smaller entities (summary) — https://www.cooley.com/news/insight/2006/new-coso-guidance-for-smaller-companies
- Bonadio, compensating controls —
  https://www.bonadio.com/article/addressing-internal-control-gaps-compensating-controls-for-lack-of-segregation-of-duties/

**Needs a Nepal-qualified accountant or lawyer:**
- the VAT scope for school-supplied hostel, transport and canteen;
- the status of the 3% equity fee, and how it is presented;
- TDS on fee receipts;
- whether billing an annual deal in Baisakh counts as advance collection under Directive 2072 and the 2026
  enforcement;
- the school's reporting framework (NFRS for SMEs or NAS for MEs).
