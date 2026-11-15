# Family Financial Agreements — audit

**Spike:** #893. **Code:** backend `main` `fb88eefb`, frontend `main` `b88d53e9`; #892 and
edforge-saas-frontend#497 change only search and paging (see [current state §0](FINANCE_AGREEMENTS_CURRENT_STATE.md)).
**Primary acceptance criterion:** the system can **prove which approved agreement terms (id + version) priced
each relevant invoice**, and the student account stays financially correct. A row on a screen does not meet it.

Evidence classes used below:
- **[code]** source at the cited line;
- **[repro]** the local DynamoDB repro (§3);
- **[shot-n]** owner screenshot n;
- **[live-pending]** needs the Deployer check in §6.

Identifiers are placeholders: `<agreement-A>`, `<student-A1>`, `<dev-school>`, `<pilot-school>`.

## 1. The pilot report, answered

> "I made agreement and its active also but not showing in student account section and … the system should
> override fees structure while generating invoice"

### (b) "Should override the fee structure": root cause, strongly supported

The pilot agreements' effective dates are **Bikram Sambat dates stored in the AD field**. An agreement covers
an invoice only when `effectiveFrom ≤ billing date ≤ effectiveTo`. With an AD window in the year 2083, that
never holds today, so every invoice for those students is priced from the fee structure.

Evidence:
1. **[shot-3]** The pilot list shows, for example, `२३/०७/२०८३ (BS: 2000/01/01) – ३०/१२/२०८३ (BS: 2000/01/01)`
   and `१५/०४/२०८३ – ३०/१२/२०८३`.
   - The first date in each cell is the AD slot, shown in the tenant's `DD/MM/YYYY` order with `ne-NP`
     digits. Its year is **2083**.
   - The values read as BS dates: Kartik 23, Shrawan 15 and Chaitra 30 of BS 2083.
   - **[shot-1]** For contrast, internal-dev shows `01/09/2026 (BS: 2083/05/16)`.
2. **[code]** The create wizard's date fields are plain browser `<input type="date">`
   (`apps/finance/src/components/billing/agreements/Step2Terms.tsx:294,305`).
   - These are Gregorian pickers that accept any year.
   - The form has no BS picker and no calendar hint, although the PABSON tenant's calendar is Bikram Sambat.
   - An operator who thinks in BS types `2083-07-23`.
3. **[code]** The server accepts the value. `dateSchema` allows years 1900–2100
   (`packages/shared-types/src/schemas/common.ts:90-102`). The only other check is `from < to`. Activation
   refuses only a term that has already ended (`agreements.service.ts:693`), and 2083 has not ended.
4. **[code]** The resolver skips such an agreement because `effectiveFrom > onDate`
   (`agreement-resolver.service.ts:124`).
5. **[repro S5]** An agreement dated 2082-04-01..2083-03-31 creates and activates with status `active`. The
   student's tuition invoice then bills **18,000 from the catalog**: `feeOverrideMode` absent, no `agreementId`.
6. **[repro display]** The finance formatter and the `date-utils` clamp, run on `2083-07-23` with `ne-NP`,
   produce `२३/०७/२०८३ (BS: 2000/01/01)`. This is character-for-character the pilot cell. `2026-09-01` with
   `en-GB` produces the internal-dev cell.

If the screenshot dates are read as BS, the intended AD windows are current ones, for example BS 2083-07-23 = AD 2026-11-08, BS 2083-04-15 = AD 2026-07-31 and BS 2083-12-30 = AD 2027-04-14 (`bsToGregorian`). So the agreements were meant to cover this term.

Status: **confirmed in code and locally; the stored pilot values are inferred from the screenshot.** The
pilot is not queried (owner decision AG-D9).

Two side effects:
- These agreements hold the per-student **activation locks** until 2084. No correctly dated agreement can be
  activated for those students until the old ones are cancelled.
- The activation conflict check also missed every in-term invoice. Its window test
  (`dueDate ≥ effectiveFrom`, `agreements.service.ts:1216-1217`) never matches a 2083 start.

### (a) "Not showing in the student account": a missing capability, confirmed

- **[code]** The Student Account page (`routes/billing/accounts/$studentId.tsx` → `components/billing/student-account/*`)
  has no agreement component, hook or API call.
- `GET /finance/students/{studentId}/agreements` exists and is registered in API Gateway, but nothing in the
  frontend calls it.
- **Consistent with the pilot's accounting rule:**
  - no balance effect should appear before invoicing, and none does ([repro S1]: zero billing accounts after
    activation);
  - but the applicable agreement is not discoverable from the account either.

## 2. Is any student balance or invoice misstated today?

| Question | Answer | Status |
|---|---|---|
| Do the books reconcile (ledger = balance = live documents)? | Yes, in every scenario. `assertBooks()` passed after every step of S1–S6, including the double-billing scenarios | **confirmed locally** |
| Can EdForge put a receivable above the agreed terms on a covered student? | Yes, through four paths: S2b override, S4 cancel then standard re-bill, S6 standard draft issued after activation, S5 mis-dated agreement | **confirmed locally** |
| Has it happened at the pilot? | Unknown. **If** any covered pilot student has an issued standard invoice for a covered fee type, that invoice is priced at catalog, not at the agreed terms. It is internally consistent but contractually overstated | **unverified** (needs AG-D9) |
| Internal-dev | `<agreement-A>`'s two students: are there agreement-priced invoices of 12,000 and 8,000, and any standard tuition beside them? | **[live-pending]** §6 |

**No evidence of a broken ledger.** The exposure is **contractual mispricing**: correct postings of the wrong
price.

## 3. Local reproduction

The repro ran the real services against DynamoDB Local, and `assertBooks()` was called after each money step.
- Fees: annual tuition 18,000 and monthly transport 900.
- Agreement: fixed_total 20,000 for `<student-A1>` (12,000) and `<student-A2>` (8,000), covering tuition,
  2026-09-01..2027-06-30, annual.

The code lives outside the repo; the matrix turns it into permanent tests (AG-T*).

| # | Scenario | Observed |
|---|---|---|
| S1 | Draft → activate; bill tuition + transport | Draft v1 → active **v2**; versions endpoint returns one row (v2). No billing account exists after activation. Invoices: **12,000 agreement line (v2) + 900 transport = 12,900**, and **8,900**; `feeOverrideMode: agreement`, `agreementId`, `agreementVersion: 2` on header and line. Books hold |
| S2 | Next month: tuition + transport for A1 | **409 `AGREEMENT_ACTIVE` for the whole request**, and the preview says the same. Transport requested alone bills 900 |
| S2b | Override for A2 after the term was priced, same period | **Bills catalog tuition 18,000 on top**; A2's balance 8,900 → 26,900. The period guard was skipped |
| S3 | Title edit, then a financial edit | The title edit keeps the id, v2 → **v3**, and the versions list shows only v3, while the invoice still pins v2. The financial edit makes a new id at v4 and supersedes v3. Re-billing tuition → 409 (chain guard works) |
| S4 | Cancel the agreement, then bill standard annual tuition, same year | **Accepted.** A1's balance 13,800 → 31,800: the year's tuition is now billed twice (agreement 12,000 + catalog 18,000) |
| S5 | Agreement dated 2082-04-01..2083-03-31 | Activates; invoice **18,000 catalog**, no agreement fields |
| S6 | Standard tuition draft made, then the agreement (9,000) activated | Activation reports **no conflict**. The agreement-priced invoice is refused with **`DUPLICATE_PERIOD`**. The old draft issues at **18,000 catalog** |

## 4. Finding register

Severity is judged for real school money at go-live. Confidence: **C** confirmed (code + repro), **S** strong
(code only, or screenshot inference), **P** policy.

| ID | Sev | Conf | Finding | Evidence | Customer / accounting impact | Root cause | Owner | Coverage today | Correction (ticket) |
|---|---|---|---|---|---|---|---|---|---|
| AG-01 | **Critical** | C (pilot values: S) | Agreement dates entered in BS go into the AD field unvalidated. The agreement shows "Active" but never prices an invoice | §1(b); [shot-3]; [repro S5]; `Step2Terms.tsx:294,305`; `common.ts:90-102`; resolver `:124` | The pilot's report. Covered students are billed catalog prices. Locks block a correct agreement until 2084 | A Gregorian-only input in a BS tenant; no plausibility check | FE + BE finance | none | FIN-AG.1, AG.2, AG.3, AG.4 |
| AG-02 | **High** | C | After an agreement has priced the term, a request mixing covered and uncovered fees is refused whole (409). Bulk skips the whole student, so uncovered fees (e.g. transport) go **unbilled** | [repro S2]; `invoices.service.ts:1003`; `bulk-generate-result.ts:24`; worker `:515` | Under-billing of uncovered fees in monthly bulk runs; operator confusion | The once-per-term guard throws instead of dropping already-priced covered fees | BE finance | #753 (per_student variant only), FIN-2.24 `it.failing` | FIN-AG.5 |
| AG-03 | **High** | C | `overrideAgreement` after the term was priced bills catalog fees **on top** and skips the period and annual guards. The 409 dialog offers it as the next step | [repro S2b]; `:1949`, `:1979`; `AgreementActiveDialog.tsx` | Double receivable for the same fee and term | The override is a pricing bypass, not a "re-bill after cancel" path | BE + FE | none | FIN-AG.6 |
| AG-04 | **High** | C | Activation ignores standard **drafts** (`OPEN_INVOICE_STATUSES`, `agreements.service.ts:212`). Issuing such a draft later posts catalog price while the agreement is active. The agreement invoice is refused with a misleading `DUPLICATE_PERIOD` | [repro S6] | Covered student billed at catalog; the agreement silently ineffective | The conflict scope excludes drafts; `issueDraft` never consults agreements | BE finance | none | FIN-AG.7 |
| AG-05 | Med-High | C / P | The duplicate guards (one-time, annual, period) do not see fees an agreement line suppressed. After cancellation the same year's fee is billable again at catalog with no warning | [repro S4]; `billedFeeIds` `:640` ignores `suppressedFeeStructureIds` | Possible double billing of a term; the correct behaviour is a policy decision (AG-D3) | — | BE finance | none | FIN-AG.8 |
| AG-06 | **High (pilot acceptance)** | C | The Student Account shows nothing about the agreement. The student agreements API has no frontend caller | §1(a) | The operator cannot find the applicable deal, or what has and has not been billed under it | Never built (FB-3.10 covered generation surfaces only) | FE + BE | none | FIN-AG.10, AG.11 |
| AG-07 | Medium | C | The invoice's `agreementVersion` is the **concurrency counter**, not a terms revision. After a title edit the pinned version matches no stored row. Provenance shows the **current** title | [repro S3]; `agreements.service.ts:931`; mapper | Weakens the "prove the terms" criterion. `agreementId` is the real proof (terms are immutable per id), but nothing says so and no terms hash exists | Overloaded `version` (FB-2.4 choice) | BE | none | FIN-AG.9, ADR-AG-2 |
| AG-08 | Medium | C / P | No maker-checker: the creator can activate. A financial version needs **no re-approval** and inherits the old `approvedBy`. Versioning runs **no conflict check** | `:730`, `versionActiveAgreement` `:1263-1420` | Negotiated pricing changes without a second person; the approver is misattributed | — | BE | FIN-7.1 pattern (refunds; parked) | FIN-AG.9 (attribution), AG-D6 |
| AG-09 | Medium | C | The agreement lifecycle (create, edit, activate, version, cancel) is audited only as CloudWatch lines, not as durable `FinanceAuditService` rows | `agreements.service.ts` uses `AuditLoggerService` only | Approval and amendment history of negotiated pricing is not queryable or retained like money audit (D-12) | Out of FIN-4.6 scope | BE | FIN-4.6 (other entities) | FIN-AG.12 |
| AG-10 | Medium | C | The date converter turns any out-of-range date into **BS 2000/01/01**, a plausible-looking wrong date, on every finance date display | `date-utils/src/converter.ts:98-106`; `format-date.ts:161-166` | Misleading dates; it hid AG-01 | A legacy clamp | FE packages | none | FIN-AG.13 |
| AG-11 | Low-Med | C | "Students covered" (list KPI) counts distinct students on **loaded rows of any status**, including cancelled, superseded and draft. The dashboard counts date-valid **active** agreements only | `agreements/index.tsx:75-82`; `dashboard.service.ts:463` | Pilot "12" includes the cancelled agreement's 2 students [shot-3]; the two screens disagree | Undefined semantics | FE | none | FIN-AG.14 |
| AG-12 | Low-Med | C | The agreement detail shows truncated student UUIDs, with no names, no links, no related invoices, no billed / not-yet-billed figures and no amend UI | [shot-2]; `$agreementId.tsx:358-384` | Accountant cannot verify coverage | — | FE + BE | none | FIN-AG.15, AG.16 |
| AG-13 | Low | C | Applicability date = `issuedDate` or **UTC today** (`:1904`, `:5508`); not the billing period, not the school's day | code | Edge cases at term boundaries and in early Nepal mornings | — | BE | FIN-3.16 util exists | FIN-AG.17 |
| AG-14 | Low | C | `familyId` is not re-validated at activation (the epic §3.2 says it is) | `activate()` | Stale family link on the agreement | — | BE | — | FIN-AG.9 (bundled) |
| AG-15 | Low | C | `getVersionHistory` is one unpaginated query (≤ 1 MB) | `:809-835` | A large school could truncate the chain | — | BE | — | FIN-AG.9 (bundled) |
| AG-16 | Policy | P | One active agreement per student per school, whatever the fee types. The next term's agreement cannot be activated before the current one ends | lock key `AGREEMENT_ACTIVE_LOCK#{school}#{student}` | Separate tuition and transport deals are impossible; renewal timing is awkward | Design | — | — | AG-D10 |
| AG-17 | Policy | P | `fixed_total` puts the **whole allocation** on the first invoice containing **any** covered fee, e.g. an admission invoice auto-issued at enrolment | `agreementReplacementLines` `:447-456` | Correct under the per-term decision, but surprising when billing is monthly | Owner decision 2026-07-05 | — | — | AG-D1, AG-D2 |

**Working behaviour to preserve** (each verified in the repro):
- Activation posts nothing.
- Covered fees are replaced by the agreement line on every generation path through one hook.
- Uncovered fees bill normally on the same first invoice.
- The term lock is atomic per chain.
- Versioning never re-bills a term.
- Issued invoices are never rewritten by an edit, version or cancel.
- School isolation holds.
- The flag-off rollback works.
- Books hold after every step.

## 5. Other questions in the brief

- **`familyId` on one example and not the other:** both are valid. `familyId` is optional; standalone deals
  are the PR-CA shape.
- **"Version 2" but one item in Versions:** this is the expected contract. The draft is edited in place;
  activation bumps the counter.
- **Prior work:**
  - FIN-2.24 (#615) ran unit-level and confirmed U-7. #753 stays open and is widened by AG-02.
  - The EPIC-FB runbook's live drill (2026-07-06) verified pricing on internal-dev. It did not cover monthly
    re-billing, overrides, drafts or BS dates.
- **The dev and pilot lists also share AG-11:** "Students covered" = 4 on internal-dev [shot-1], which
  includes the cancelled FB-drill agreement's two students.

## 6. Read-only live checks for the Deployer (internal-dev only)

Rules for every check:
- Internal-dev tenant only, never the pilot school.
- `GET` calls with a TenantAdmin token, or DynamoDB **Query** (no Scan). **No writes.**
- Record only counts, statuses, dates and amounts. Replace identifiers with placeholders before sharing.

| # | Request | Record |
|---|---|---|
| L1 | For **each** internal-dev school: `GET /api/finance/schools/<school>/agreements?limit=50` (follow the cursor until `hasMore=false`) | Per agreement: status, version, has `versionParentId`, `effectiveFrom`, `effectiveTo`, `coveredFeeTypes`, student count. **Flag any date with year > 2050 or < 2000** (the AG-01 pattern) |
| L2 | `GET /api/finance/schools/<dev-school>/agreements/<agreement-A>` and `…/<agreement-A>/versions` | version, `approvedBy` present, `statusHistory` length, versions count (expect v2, 1 row) |
| L3 | `GET /api/finance/students/<student-A1>/agreements?schoolId=<dev-school>`, same for `<student-A2>` | Agreements returned and their statuses |
| L4 | `GET /api/finance/schools/<dev-school>/invoices?studentId=<student-A1>&limit=100`, same for A2 (follow the cursor) | Per invoice: status, `feeOverrideMode`, has `agreementId`, `agreementVersion`, `billingPeriod`, `academicYear`, `grandTotal`; per line: `feeType`, `amount`, has `agreementId`, count of `suppressedFeeStructureIds`. **Flag any live invoice with a catalog tuition line issued on or after 2026-09-01** |
| L5 | `GET /api/finance/schools/<dev-school>/invoices?billingSource=agreement&limit=100` | Count; whether `<agreement-A>` priced any invoice (expect 12,000 and 8,000 lines with `agreementVersion: 2`) |
| L6 | For each L5 invoice of A1/A2: `GET …/invoices/<invoice>/provenance` | Line sources, agreement version, `overrides[]` |
| L7 | `GET /api/finance/schools/<dev-school>/student-accounts?studentId=<student-A1>` then `…/student-accounts/<account>/ledger` (same for A2) | Balance = Σ live invoices' `amountDue` + opening remaining |
| L8 | `GET /api/finance/schools/<dev-school>/fee-structures` | `feeType` of each tuition structure (it must be `tuition` to match `coveredFeeTypes`) |
| L9 | `GET /api/finance/schools/<dev-school>/dashboard/summary` | `agreementCoverage` (compare with the list KPI: expect 2 vs 4) |
| L10 | DynamoDB Query on the finance table, `tenantId = <dev-tenant> AND begins_with(entityKey, 'AGREEMENT_ACTIVE_LOCK#<dev-school>#')`; then `'AGREEMENT_TERM_LOCK#<dev-school>#'`; then `'AGREEMENT_MEMBER#<dev-school>#'` (projection: `entityKey, agreementId, status, effectiveTo, ttl`) | Every active-lock row points to a live active agreement; term-lock rows match live agreement invoices; pointer statuses match their agreements |

Pilot evidence is **not** collected by the Deployer. AG-D9 asks the owner whether to authorise L1, L4 and L5
on the pilot school, read-only, to size AG-01's financial impact.
