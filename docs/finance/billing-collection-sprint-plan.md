# EdForge finance — billing & collection sprint plan

## Context

The pilot principal asked: a family owes 22,550 from before, plus 4,100 for
Kartik — issue them something and collect the money.

Two earlier answers missed. A separate statement document made the operator
produce a second artefact; a guard against typing arrears into a custom line
hardened a path that was never meant to carry arrears. Audits then established
that **most of the machinery already exists**: `BillingAccount.openingBalance`
carries arrears, and a single payment already waterfalls into it
(`payments.service.ts:167-201`).

What is actually missing is narrow:

1. The invoice never shows what the family owes, so the operator has nothing to
   collect against — which is why they reached for a free-text arrears line.
2. No single payment can clear a family that has **both** paper arrears and
   unpaid invoices (multi-target deliberately skips opening balance,
   `payment-allocation.planner.ts:20-24`).
3. Arrears cannot be collected at all in a month with no invoice to attach to.
4. Frontend defects make the flows unusable: a hardcoded 500-row cap against a
   607-student school, client-side search over that truncated page, and a
   single-invoice fee list with no applicability filtering.

**Owner decisions (2026-11-10):**
- The memo shows the **full** balance owed, not just paper arrears — and the
  collection path is fixed so that figure is always clearable in one payment.
  *We do not shrink the number to fit a limitation.*
- Build the memo on the invoice. The statement of account stays as the detailed
  history for disputes.

**Goal:** an operator finds any student, bills the right fees, hands over one
document stating everything owed, and takes one payment that clears it.

## Prior art — read before starting

This plan **extends** delivered work; it does not re-litigate it.

- [`docs/pilot-onboarding-hardening/sprint-plan.md`](../pilot-onboarding-hardening/sprint-plan.md)
  — **PR-PD Previous Dues**, the epic that built `openingBalance`,
  `openingBalanceAsOf`, `openingBalanceNote`, the `openingBalanceSettled`
  counter (PD.1.6-rev1) and the payment-allocation waterfall (PD.2.3). The
  arrears carrier already exists and is correct; nothing here changes it.
- [`docs/operations/finance-previous-dues-runbook.md`](../operations/finance-previous-dues-runbook.md)
  — the operator-facing runbook: how to set and revise an opening balance, the
  allocation algorithm, the ledger ordering contract, and the documented
  failure modes (`PAYMENT_EXCEEDS_ALLOCATABLE`,
  `PAYMENT_PAID_DATE_BEFORE_OPENING_AS_OF`, `409 CONCURRENT_UPDATE`).
  **Sprint 2 and Sprint 3 both change operator-visible behaviour, so the
  runbook is updated in the same PR as the code — see S2.10 and S3.15.**

What this plan adds on top: the invoice *states* the balance (PR-PD left that
to the account screen), any balance becomes clearable in **one** payment
(PR-PD's waterfall covers invoice + opening, never invoices + opening), and
arrears become collectible with no invoice attached.

---

## Sprint ordering

Reordered after review. The original plan printed a total before the system
could collect it.

| Sprint | Goal | Why here |
|---|---|---|
| 0 | The ledger can be trusted | Every later number derives from `account.balance`; a known corruption path exists |
| 1 | Find the student, bill the right fees | No money semantics; unblocks the operator immediately |
| 2 | Any balance is collectible in one payment | Must precede printing a total |
| 3 | The invoice states what is owed | Safe only once Sprint 2 ships |
| 4 | Parking lot | Design-first items |

## Branching

| Repo | Base (PR head) | New branch |
|---|---|---|
| `shoaibrain/edforge` | `claude/finance-invoice-receipt-pages-fvxqti` (#525) | `claude/finance-billing-collection` |
| `shoaibrain/edforge-saas-frontend` | `claude/finance-invoice-receipt-pages-fvxqti` (#386) | `claude/finance-billing-fixes` |

**Stacked-branch risk:** opening with `--base main` means CI runs the parent's
commits too, so a red parent turns the child red. Prefer merging #525/#386
first. If stacking, retarget after each parent merges
(`gh pr edit <n> --base main`).

## Conventions (apply to every task)

- One commit per task, with its tests. Use the project's standard commit
  authorship with a DCO `Signed-off-by` line (CONTRIBUTING.md), **no**
  `Co-Authored-By` trailers, and never `--no-verify`.
- Backend gate: `nest build finance`, `jest microservices/finance`,
  `typecheck:cdk`, `openapi:check`, `lint:routes`, `lint`, and
  `archetype-invariants` for anything under `microservices/**`.
- Frontend gate: `pnpm turbo typecheck && pnpm turbo lint && pnpm vitest run`.
  E2E smoke runs in CI only (OOM in the cloud sandbox).
- Any task touching `packages/shared-types` runs
  `cd packages/shared-types && npm run build` before consumers typecheck.
- Any UI task records the **route→component trace** (URL → shell router → MFE
  router → tab/step → JSX tag in the parent's render) in its PR, per CLAUDE.md.
- **Backend deploys before the frontend that calls it.** Each sprint ends with a
  deploy + smoke task and a human gate.
- Live validation on `dev-pabson-primary` only. Never the pilot tenant.

---

# Sprint 0 — The ledger can be trusted

Everything downstream reads `account.balance`. One code path corrupts it today.

**Demo:** run the reconciliation against the dev tenant; it reports every
account balanced across six invariants and names any that are not. Calling
credit-note apply returns a clear refusal instead of corrupting an invoice.

### S0.1 — Reconciliation script ✅ *done — `scripts/operations/finance-balance-reconciliation.ts`*
- **Re-scoped during execution.** The planned check (ledger vs balance only) was
  blind to the defect Sprint 0 exists for: ledger and balance are written in
  one transaction, so they pass whenever both are *equally* wrong — which is
  exactly what credit-note apply produces. Shipped six invariants instead:
  `LEDGER_VS_BALANCE`, `DOCUMENTS_VS_BALANCE`, `OPENING_COUNTER`,
  `INVOICE_IDENTITY`, `INVOICE_NOT_POSTED`, `CREDIT_NOT_REFLECTED`.
- **Defect found worse than planned:** the payment path recomputes
  `amountDue = grandTotal − amountPaid` (`invoices.service.ts:2874`, refund
  `:3043`), so the next payment on a credited invoice **erases the credit** and
  re-bills the family what was waived. After that every balance check passes —
  only `CREDIT_NOT_REFLECTED` (reading the credit note's own
  `appliedToInvoices`) still sees it. Cancelling a credited invoice strands the
  credit on the account instead.
- 42 tests; strict tsc, eslint, `lint:deploy-evidence` clean. `--tenant`
  required, `--all-tenants` explicit; CLI contract mirrors
  `finance-ledger-integrity-check.ts` (exit 0/2/1).

### S0.2 — Disable credit-note apply *(owner decision 2026-11-10; replaces old S0.2–S0.4)*
- **Why disable rather than fix:** apply has no UI surface and no internal
  caller — only raw API calls reach it — and a correct fix touches the payment
  path every payment runs through. Closing the hole now and doing the full model
  properly later is cheaper and safer than rushing it into Sprint 0.
- **Files:**
  `microservices/finance/src/credit-notes/credit-notes.service.ts` (`apply`),
  `common/errors/finance-errors.ts`, new
  `credit-notes/credit-notes.service.spec.ts` (no spec exists today).
- **Change:**
  - Add `CREDIT_NOTE_APPLY_DISABLED` to `FinanceErrors`.
  - `apply()` throws `BadRequestException({ code: CREDIT_NOTE_APPLY_DISABLED,
    message })` **before any read or write**. The message says why (applying a
    credit would be erased by the next payment and re-bill the family) and that
    create / list / get / cancel are unaffected.
  - Guard lives in the **service**, not the controller, so any future internal
    caller hits it too.
  - **Route stays registered** — removing it would turn the refusal into API
    Gateway's opaque `403 Missing Authentication Token`, and would churn the
    three-file route contract. No `tenant-api-prod.json` / OpenAPI change.
  - Delete the now-unreachable apply body and any imports it alone used (house
    rule: unused code is deleted, not left behind a throw). Git history keeps
    it; the parking-lot item below specifies the replacement.
- **Tests:** apply rejects with the code; **no DynamoDB read or write happens**
  (`getItem` and `transactWrite` never called); create, list, get and cancel
  still behave (one test each, so the disable is provably surgical).
- **Done when:** nothing in the system can lower an invoice's `amountDue`
  without a matching ledger row.

### S0.3 — Seeded demo fixture ✅ *done — `scripts/operations/finance-seed-demo-family.ts`*
- **Built through the API, not DynamoDB.** A seed that wrote rows directly
  would have to reproduce the ledger/account invariants by hand, and a subtly
  wrong one would fail the reconciliation the demo depends on. The prior
  invoice is issued via `POST …/:id/issue` (one transaction), not `autoIssue`.
- **Tag-gated per `docs/dev-tenant-system/SPRINT-PLAN.md` §5:** reads
  `tenantTag` from identity METADATA for the tenant in the JWT — where the
  writes land — and refuses anything but `internal-dev*`, in dry-run too.
  `--apply` needs `--confirm <tenant name>`. No tenant id is in the code.
- Caught before it shipped: the opening-balance route is `@Idempotent()` and
  **requires** a UUID `Idempotency-Key`; without one, `--apply` would have
  400'd after creating the prior invoice. 36 tests.
- **Files:** `scripts/operations/finance-seed-demo-family.ts` + spec
- **Change:** on `dev-pabson-primary` only, create a student with 22,550
  opening balance, one unpaid prior invoice and one current draft — the exact
  scenario every later sprint demos. Refuses to run without an explicit tenant,
  and refuses the pilot tenant by id.
- **Tests:** pure planning helpers are unit-tested (what would be written, given
  what already exists); idempotent — a second run plans zero writes.
- **Runs on the Mac:** writing it needs no credentials; *running* it does.

### S0.4 — Close-out: deploy, baseline, **human gate** *(was S0.6)*
- Deploy `tenant-template-stack-basic` (ships S0.2).
- Run the S0.1 reconciliation against `dev-pabson-primary`. Record the
  sanitized summary (counts per invariant, `creditNotesApplied`) — never raw
  output, which carries tenant/account ids.
- Confirm `POST …/credit-notes/:id/apply` returns `CREDIT_NOTE_APPLY_DISABLED`.
- Both need AWS credentials, so they run in the Mac session; this cloud sandbox
  has none.
- If the baseline shows **any** violation, stop and triage before Sprint 1 —
  every later sprint builds on these numbers.

---

# Sprint 1 — Find the student, bill the right fees

No money semantics change. `GET /academics/students` already accepts
`gradeLevel`, `status`, `search`, `cursor`, `limit`
(`students.controller.ts:99-129`) — the frontend ignores all of them.

> **Ordering trap.** S1.2 switches Step 1 to the server search, which matches
> `firstName`/`lastName`/`studentNumber` but **not** the concatenated name,
> while today's client filter matches `fullName`. So S1.1 is a *prerequisite*,
> and it is a backend change requiring a deploy before S1.2 merges.

**Demo:** Bulk Generate header reads 607; Grade 9 shows 44; "ABISHEK" and
"ABISHEK KUMAR" both find THAKUR. Generate Invoice for a Grade 9 student offers
only current-year, active, grade-applicable fees.

### S1.1 — Server search matches the full name *(backend; blocks S1.2)*
- **Files:** `microservices/academics/src/students/students.service.ts:447-449`
- **Change:** add a `${firstName} ${lastName}` match beside the existing three.
- **Tests:** "ABISHEK KUMAR", "KUMAR THAKUR", bare surname, mixed case and a
  `studentNumber` each match the intended record; a non-match returns none; the
  cursor-drain loop still terminates on an all-filtered page.
- **Deploy gate:** live before S1.2 merges.

### S1.2a — `listStudentsPage` exposes the paging envelope
- **Files:** `packages/finance-services/src/services/students.service.ts`
- **Change:** stop discarding `hasMore`/`lastEvaluatedKey`. Accept `status` and
  `gradeLevel` (today `status: 'active'` is hardcoded). Keep `searchStudents`
  as a wrapper so existing callers are untouched.
- **Tests:** envelope passthrough; legacy bare-array response tolerated;
  **an empty page with `hasMore: true`** is handled (`gradeLevel` is a DynamoDB
  FilterExpression applied *after* `Limit`, so short and empty pages are normal).

### S1.2b — Selection holds whole student records
- **Files:** `components/billing/bulk/selection.ts`, `BulkGenerateWizard.tsx`,
  `Step4Review.tsx`
- **Why before lazy loading:** `computeBatch(students, …)` and Step 4 read one
  global array. Once Step 1 stops pre-loading, a student chosen *via search* is
  in no loaded grade bucket, so Step 4 would compute over a subset — wrong
  invoice count, no error. Introduce `Map<studentId, StudentSearchResult>`.
- **Tests:** search-selected student reaches Step 4; grade- and search-selected
  union correctly; deselect evicts; selection survives step navigation and
  grade switches.

### S1.2c — Per-grade counts hook
- **Change:** grade counts from `…/enrollments/summary` so collapsed grades show
  a true count with no rows loaded.
- **Tests:** counts render before expansion. **Reconcile the two sources** —
  the summary counts ENROLLMENT rows with `status: 'enrolled'`, the picker lists
  STUDENT rows with `status: 'active'`; assert the header states which it is and
  test the case where they differ.

### S1.2d — Per-grade paged loading, 500-cap deleted
- **Files:** `Step1Recipients.tsx`, `usePayments.ts`
- **Change:** delete `useEnrolledStudents`'s 500-row pre-load; fetch per grade
  on expand, cursor to exhaustion.
- **Tests:** 44 students across short/empty pages yields 44; expanding twice
  does not refetch; a failed grade fetch surfaces an error rather than 0.

### S1.3 — Server-side search in Step 1
- **Change:** replace the client-side `filtered` memo
  (`Step1Recipients.tsx:78-89`) with the debounced server search.
- **Tests:** a surname past the first page resolves; <2 chars does not fire;
  results merge into selection without clobbering it.

### S1.3b — Select-all across pages
- **Change:** "select all in grade" / "select all matching" must load every page
  before claiming a count (server search defaults to `limit=20`).
- **Tests:** select-all on a 44-student grade selects 44, not 20.

### S1.4 — Fee list query params
- **Files:** `packages/finance-services/src/hooks/useFeeStructures.ts`
- **Change:** pass `isActive: true` and the current `academicYear` (backend
  honours both when supplied; today only `{ limit: 50 }` is sent).
- **Tests:** MSW assertion on the emitted query params. *(Whether the duplicate
  "Exam Fee 700/500" rows collapse is a data question, not a test outcome — two
  active same-year rows would legitimately both show.)*

### S1.4b — Fee list pagination
- **Change:** follow the cursor past the 50-row cap.
- **Tests:** a school with 75 structures lists all 75.

### S1.5 — Modal filters and badges fees *(absorbs the old S1.6)*
- **Files:** `StudentSearchInput.tsx` (+ consumers `invoices/index.tsx:1097`,
  `payments/record.tsx:567`), `GenerateInvoiceModal`
- **Change:** widen `onChange` to carry `currentGradeLevel` (already fetched and
  rendered, then discarded), then filter/badge with the pure
  `feeApplies(fee, student)` from `components/billing/bulk/compute.ts:40`.
  Non-applicable fees disabled with a reason; reuse existing wizard i18n keys.
- **Tests:** Grade 9 student → `Computer_Fee_8_to_10` selectable,
  `Computer_Fee_4_to_7` disabled; `gradeLevels: []` selectable for all; the
  payments consumer still compiles and behaves.

### S1.6 — Send `gradeLevel` on the generate DTO
- **Change:** switches on the dormant server guard
  (`invoices.service.ts:1296-1305`).
- **Risk flagged in review:** `dto.gradeLevel` is *also* the admin-override
  source for the stored gradeLevel snapshot (`invoices.service.ts:1486-1500`).
  Sending a possibly stale `currentGradeLevel` would override the authoritative
  `studentInfo.gradeLevel`.
- **Tests:** a mismatched fee yields 400; **and** a test asserting the stored
  invoice's gradeLevel snapshot is the authoritative one, not the client's.
  If they conflict, send it as a separate validate-only field instead.

### S1.7 — i18n plural keys
- **Change:** `_plural` is i18next v3; the repo runs v25 (`_one`/`_other`), so
  plurals never render ("500 student total").
- **Tests:** 1 vs 2 render different strings in EN and NE.

### S1.7b — Lint guard for plural keys
- **Validation:** a script failing on any remaining `_plural` key.

### S1.8 — Deploy + smoke; **human gate**

---

# Sprint 2 — Any balance is collectible in one payment

Prerequisite for printing a total. Today: single-target settles
invoice + opening balance; multi-target settles invoices but **never** opening
balance; and arrears alone cannot be collected at all.

**Demo:** the S0.5 family (paper arrears + unpaid invoice + current invoice) is
cleared by **one** payment, and a second family pays down arrears with no
invoice open.

### S2.1 — Allocation arithmetic extracted as a pure function
- **Files:** new helper in `packages/shared-types` (or a shared util) consumed
  by both the service and the UI.
- **Why:** S2.6's preview must not re-implement the waterfall. Review called a
  "same fixture" test a weak drift guard — share the code instead.
- **Tests:** table-driven over invoice-only, opening-only, both, exact, under
  and over cases.

### S2.2 — Multi-target payments settle opening balance
- **Files:** `payment-allocation.planner.ts:20-24`, `payments.service.ts`
- **Change:** add opening balance as a final leg after invoices.
- **Tests:** a payment covering invoices + arrears lands as one transaction;
  the opening leg respects
  `openingBalanceSettled + :toOpening <= openingBalance`; over-allocation still
  rejects; existing invoice-only behaviour unchanged.

### S2.3 — Account-targeted payment: contract + service together
- **Files:** `packages/shared-types/src/schemas/finance/payment.schema.ts`,
  `payments.service.ts`
- **Change:** allow `studentAccountId` alone (neither `invoiceId` nor
  `applications`). The response side already models
  `targetType: 'opening_balance'`. **Merged into one task** — a schema that
  accepts a shape the service rejects is a loaded gun.
- **Tests:** settles and reduces `account.balance`; writes one `opening_balance`
  ledger credit; rejects overpayment; honours
  `PAYMENT_PAID_DATE_BEFORE_OPENING_AS_OF`; **idempotency key mandatory for this
  shape** (no invoice anchors the sentinel) and replay is a no-op.

### S2.4 — Ownership, snapshot and listings for invoice-less payments
- **Change:** parent-scope ownership currently derives the student from the
  invoice; derive it from `studentAccountId` instead. Decide where the
  gradeLevel snapshot comes from. Audit-log the new shape.
- **Tests:** a parent of another student is **rejected** (negative test);
  gradeLevel snapshot is populated; the payment appears in listings, aging and
  dashboards exactly once.

### S2.5 — Void/refund an arrears-only payment
- **Tests:** void restores `openingBalanceSettled` and writes a reversing ledger
  entry; S0.1 passes afterwards.

### S2.6 — Record Payment: arrears target + allocation preview
- **Files:** `apps/finance/src/routes/billing/payments/record.tsx`
- **Change:** offer "pay toward previous balance" when a remaining balance
  exists; show the split using the S2.1 shared function.
- **Tests:** option appears only when a remaining balance exists; posts the
  account-targeted shape; preview matches the server split.

### S2.7 — Receipt shows the allocation *(ships with S2.3, not after)*
- **Files:** `packages/pdf-renderer/src/documents/ReceiptPdf.tsx`,
  `payments/receipt-pdf.renderer.ts`
- **Change:** itemise the legs. Without this, the demo records a payment whose
  receipt renders blank or crashes on a missing invoice.
- **Tests:** split payment renders both lines, EN and NE.

### S2.8 — pdf-renderer publish + consumer pin bump
- **Human gate:** `npm publish` is manual. `^0.10.0` will not resolve 0.11.0 —
  bump `server/application/package.json`, `server/package.json` and the lockfile
  **in the same PR** (the exact trap that broke five CI gates in #524).

### S2.10 — Update the Previous Dues runbook
- **Files:** `docs/operations/finance-previous-dues-runbook.md`
- **Change:** §4 "Payment-allocation behavior" and §5 "Common failure modes"
  both describe today's waterfall. S2.2 and S2.3 change it: multi-target now
  settles opening balance, and an arrears-only payment becomes possible.
  `PAYMENT_EXCEEDS_ALLOCATABLE` fires in fewer cases. **Same PR as the code** —
  an operator runbook that describes the old allocation is worse than none.
- **Validation:** the worked example in §4 is re-run against the new behaviour
  and its numbers updated.

### S2.9 — Deploy + smoke; **human gate**

---

# Sprint 3 — The invoice states what is owed

Now safe: any figure printed is collectible in one payment.

**Demo:** the S0.5 family is invoiced for Kartik; the PDF shows
"This invoice 4,100 / Previous balance 22,550 / TOTAL DUE 26,650" in Bikram
Sambat with lakh grouping; one payment of 26,650 clears everything; the ledger
shows exactly one debit of 4,100.

### S3.1 — Memo fields on the contract (inert)
- **Files:** `packages/shared-types/.../invoice.schema.ts`,
  `common/entities/invoice.entity.ts`, `common/mappers/invoice.mapper.ts`
- **Change:** optional `previousBalance?`, `previousBalanceAsOf?`.
- **Tests:** absent by default; round-trips; **excluded from `subtotal`,
  `grandTotal`, `amountDue`**, and from revenue, aging, dashboards and CSV
  export.
- **Checklist (not an assumption):** grep every consumer of the changed exports
  before opening the PR; decide publish/pin per R6.

### S3.2 — Persist `includePreviousBalance` on the draft
- **Why before capture:** the flag is chosen at generate, read at issue.
- **Tests:** persisted on the entity; default on; explicit `false` honoured.

### S3.3 — Capture at issue, inside the versioned write
- **Files:** `invoices.service.ts` issue path (~`:2787`)
- **Change:** record `account.balance` immediately before the invoice's debit
  posts. **Capture from the same account entity the debit is computed from and
  re-capture on every retry** — the account `Update` is version-conditioned, so
  a payment landing mid-flight retries with a fresh read and would otherwise
  commit a stale memo.
- **Tests:** equals the pre-debit balance; **no ledger entry is written for it**
  (assert on the transact items, not a balance read); a forced version conflict
  retries and the memo matches the *retried* read; a student with no
  `BillingAccount` gets `undefined` and does not crash; a negative (credit)
  balance suppresses the memo; exactly zero suppresses it; paisa rounding holds.

### S3.4 — `bulkIssue` retries on account-version conflict
- **Why:** `bulkIssue` runs batches of 10 via `Promise.allSettled` with no
  retry. Two drafts for one student in one batch race on the account version;
  one fails and is counted `failed++`.
- **Tests:** two drafts for one student in one run both succeed; memos are
  consistent (`B.previous === A.previous + A.grandTotal`); ordering is
  deterministic per student.

### S3.5 — Bulk-generate carries the flag
- **Files:** `generateForBulkWorker` path.
- **Tests:** the flag survives the worker envelope; bulk-issue needs no body
  change (the flag is read at issue).

### S3.6 — Render the memo block (EN)
- **Files:** `packages/pdf-renderer/src/documents/InvoicePdf.tsx`,
  `descriptors/invoice.ts`
- **Change:** block below `TotalsBlock`: previous balance, as-of date, total
  due. Descriptor toggle, default visible. **Label it a snapshot**, and omit or
  relabel "total due" once the invoice is no longer `issued`.
- **Tests:** present/absent; arithmetic equals `grandTotal + previousBalance`;
  a **stored memo differing from the account's current balance renders the
  stored value** (never recomputed at render); cancelled/void invoices show no
  memo; an invoice issued before this shipped (`undefined`) renders silently.

### S3.7 — Nepali strings and locale rendering
- **Change:** NE strings; render `previousBalanceAsOf` through the tenant
  calendar (Bikram Sambat for PABSON) using the existing
  `bikram-sambat.ts` converter — **do not build a second one**; digits grouped
  per the tenant's `south-asian` number format. **Branch on archetype, never
  `country === 'NPL'`** (CI gate GB1.4).
- **Tests:** a BS date and a lakh-grouped figure render correctly; EN and NE key
  sets match.

### S3.8 — Wire the renderer
- **Files:** `invoices/invoice-pdf.renderer.ts`
- **Tests:** assert the `InvoiceDocumentData` mapping and descriptor output —
  **not** "the PDF contains the string" (PDF text streams are compressed).

### S3.9 — Family invoices
- **Change:** `family-billing` invoices span multiple students/accounts. Either
  suppress the memo or define which account it uses.
- **Tests:** whichever is chosen, pinned.

### S3.10 — Correct the superseded messaging
- **Change:** `invoices.service.ts:135-165` and
  `student-accounts.controller.ts:182` state "an invoice never carries a
  previous balance; the statement does", and `ARREARS_NOT_BILLABLE` tells
  operators to use a statement. Update both: still forbid billing arrears as a
  **line**, now point at the memo toggle.
- **Tests:** the error message names the toggle; the arrears guard still fires.

### S3.11 — Modal shows the fetched balance
- **Files:** `GenerateInvoiceModal`
- **Change:** on student select, display the current balance **read-only** with
  the include toggle. No free-text input.
- **Tests:** displays the fetched figure; toggling sets the DTO flag; when the
  account read fails the modal still generates, the toggle is hidden and a
  message shows, and the DTO omits the flag.

### S3.12 — Invoice detail shows the memo as "as of issue"
- **Tests:** present/absent; labelled as historical, not live.

### S3.13 — No backfill (decision, documented)
- Existing issued invoices have no memo, and that is correct: the true as-of
  balance is unknowable, and inventing one would fabricate a figure on a
  document a parent may hold. The statement remains the answer for those.

### S3.15 — Runbook: the invoice now states the balance
- **Files:** `docs/operations/finance-previous-dues-runbook.md`
- **Change:** §2 "Operator how-to" tells the operator to read the balance off
  the account screen. After Sprint 3 the invoice carries it. Add the memo
  toggle, what a parent sees, and the snapshot semantics (a reprinted invoice
  shows the figure as of its issue date, not today's).
- **Validation:** an operator who has only read the runbook can complete the
  Kartik-with-arrears flow end to end.

### S3.14 — Deploy + smoke; **human gate**

---

# Sprint 4 — Parking lot (design first, not scheduled)

- **Credit notes: the `amountCredited` model** *(re-enables apply; must land
  before any scholarship/waiver/discount UI ships)*. The correct fix, deferred
  by owner decision in favour of S0.2:
  - Add `amountCredited` to the invoice entity, response schema and mapper.
  - Every `amountDue` recomputation becomes
    `max(0, grandTotal − amountPaid − amountCredited)`: credit apply, payment
    apply (`invoices.service.ts:2874`), refund (`:3043`). Without this, the
    next payment erases the credit — the defect S0.1 found.
  - Apply posts the credit to the ledger as a **negative debit** (the pattern
    cancel already uses, `invoices.service.ts:2611-2640`), not a credit — a
    credit would inflate `totalPaid` and stamp `lastPaymentDate` when no money
    changed hands.
  - Conditions on the invoice update: version, payable status, and
    `amountDue >= :credit`; the credit note must belong to the same student as
    the invoice.
  - Cancel of a credited invoice reverses only the remaining `amountDue`, which
    is then correct because the credit already left the balance.
  - **Acceptance:** S0.1's `CREDIT_NOT_REFLECTED` and `INVOICE_IDENTITY` pass on
    a credited, part-paid, then cancelled invoice. The reconciliation already
    encodes this target state (its specs include the post-fix shape).

- **`autoIssue` is not atomic** *(found while writing S0.3)*. Generating with
  `autoIssue: true` saves the invoice with `putItem`, then posts its ledger
  debit in a **separate** `recordLedgerEntry` call
  (`invoices.service.ts:1608-1625`). A failure between the two leaves an issued
  invoice with no debit — the balance silently omits it. `POST …/:id/issue`
  does the same work in one `TransactWriteItems` and should be the only way an
  invoice becomes issued. The reconciliation's `INVOICE_NOT_POSTED` already
  detects the outcome; the fix is to route `autoIssue` through `issue()`.

- **Credit balance / advance.** Overpayment beyond invoice + opening is
  rejected; a parent cannot pay ahead. Credit notes are a waiver, not an
  advance. Needs its own design.
- **`GET …/open-invoices` plans for full `totalDue`, not cash in hand**, so a
  part-payment split is re-derived client-side. Add an `amount` parameter.
- **Bulk statements** and **document delivery (email/SMS)** — explicitly parked
  by the owner.

---

## Keeping the repo copy in sync

`docs/finance/billing-collection-sprint-plan.md` is the committed copy of this
plan. Any scope change made during execution — like the Sprint 0 revision
above — is mirrored there in the same commit as the code it describes, so the
PR reviewer reads the plan that was actually executed.

## Open risks carried into execution

- **R1** Memo capture must sit inside the versioned read-modify-write (S3.3).
- **R2** A re-rendered invoice shows the stored snapshot, never a recomputation.
- **R3** As-of date in Bikram Sambat, archetype-keyed.
- **R4** Memo and statement will legitimately disagree (snapshot vs computed
  period). Neither document's wording may imply they tie out.
- **R5** Bulk-issue ordering is non-deterministic across students; truthful at
  each instant. Do not impose a global order.
- **R6** Verify the shared-types/pdf-renderer consumer graph before assuming no
  publish — this broke five CI gates in #524.
- **R7** The memo writes nothing to the ledger, which is the entire reason it
  cannot double-count. The guarding test asserts on transact items.
