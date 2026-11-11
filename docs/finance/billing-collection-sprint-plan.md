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

| Repo | Sprint | Base | Branch | PR |
|---|---|---|---|---|
| `shoaibrain/edforge` | 0 | #525 head | `claude/finance-billing-collection` | #526 |
| `shoaibrain/edforge` | 0 follow-ups + 1 | `origin/main` (+ #526's validated head) | `claude/finance-billing-sprint1` | #527 |
| `shoaibrain/edforge-saas-frontend` | 1 | `origin/main` (includes #386) | `claude/finance-invoice-receipt-pages-fvxqti` | #389 |

**No more stacking.** Sprint branches are cut from `main`. A branch that needs
an unmerged parent's files merges the parent's *validated* head in, never an
older one, and is never deployed before that parent merges (orchestration
rule 5).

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
- **Outcome (2026-11-10, #526 deployed from its PR head):**
  - The deploy diff was finance function assets only.
  - Credit-note apply is refused with `CREDIT_NOTE_APPLY_DISABLED`;
    create/get/list/cancel are unaffected.
  - Ledger drift is 0.
  - **The baseline exited 2 with 18 violations, all pre-existing and all on
    cancelled invoices:** `INVOICE_NOT_POSTED=9`, `INVOICE_IDENTITY=8`,
    `DOCUMENTS_VS_BALANCE=1`. Triage is S0.5.
  - The seeder's `--apply` is unexercised: dev has no clean student. Its
    guards refused correctly.

### S0.5 — Reconciliation names cancelled invoices still in the balance ✅ *coded (#527)*
- **Why.** Before #502 (2026-09-24), cancel only flipped the status:
  `amountDue` kept its value and a posted receivable stayed on the ledger, and
  no backfill followed. Account-level checks agree with such an invoice,
  because the document and the balance are equally stale.
- **New `CANCELLED_STILL_OWED`.** A dead invoice that was posted, never
  reversed, and has something outstanding. It reports the overstated amount.
- **New `REVERSAL_WITHOUT_DEBIT`.** A dead invoice that was reversed but never
  posted, so the balance is understated.
- **`INVOICE_NOT_POSTED` no longer fires for dead invoices.** A cancelled
  draft, or an invoice issued with no account and then cancelled, moved no
  balance and owes nothing. Previously every bulk "cancel drafts" added a
  false violation per draft.
- **Gate.** Re-run on the dev tenant and report counts per check. Sprint 1
  deploys once every remaining row is explained. Sprint 4's remediation item
  fixes the data.

### S0.6 — Domain error codes travel as `code` ✅ *coded (#527)*
- Finance's convention (and the frontend's reader) puts the domain code in
  `code`; the global filter keeps `errorCode` for the HTTP class.
- `ARREARS_NOT_BILLABLE` (#525) and `STATEMENT_INVALID_PERIOD` set `errorCode`
  instead. Both now throw `code` from `FinanceErrors`.

### S0.7 — A credit note records the billing account's id ✅ *coded (#527)*
- `create()` read a field billing accounts don't have, and fell back to the
  storage key `BILLING_ACCOUNT#…`. It now records `accountId`.
- Credit notes created before this keep the old value; nothing reads it.

---

# Sprint 1 — Find the student, bill the right fees

No money semantics change.

### What the audits found, and what changed from the approved draft

1. **The 500-row cap decides who gets billed, not just what is shown.** Submit
   always sends the client's `studentIds` with `selectionMode: 'students'`
   (`BulkGenerateWizard.tsx:235-250`), in "By grade" and "By student" mode
   alike. Students past row 500 (sorted by surname) cannot be selected, so
   "Select all" for Kartik silently bills about 500 of 607. Both reported
   symptoms are this one bug: ABISHEK THAKUR (a late surname) is not found, and
   Grade 9 shows 34 of 44.
2. **Per-grade lazy loading would be worse, not better.** There is no grade
   index. `gradeLevel` is a FilterExpression over the school's whole GSI1
   partition (`academics students.service.ts:411`), so each per-grade fetch
   reads all 607 rows to return 44, and expanding every grade reads the school
   about 14 times. One cursor drain reads it once.
   - **Collapsed:** the old S1.2a–d, S1.3 and S1.3b become "drain the roster"
     (S1.2–S1.3).
   - **Dropped:** with the full roster loaded, today's client-side search
     (which matches `fullName`) is complete and instant. The server-search
     switch, the selection `Map`, the enrollment-summary counts hook and the
     two-source count reconciliation are no longer needed.
3. **The bulk preview breaks above roughly 150 selected students. By the
   arithmetic it already breaks at 500, though that hasn't been seen live.**
   `bulk-preview` is a GET that puts every id into the
   query string as CSV (frontend `invoices.service.ts:345-365`).
   - API Gateway caps the request line plus headers at 10,240 bytes, and the
     cap cannot be raised. Each id costs 37 bytes, and the JWT plus browser
     headers take 2–3 KB, which leaves room for about 190 ids.
   - An honest "Select all" makes this the main path, hence the new S1.4.
   - Behind Vercel's `/api` rewrite, the proxy headers, `Referer` and cookies
     cut the real headroom to roughly 130–150 ids. Chunks are therefore **50
     ids**, held in a named constant, and the header bytes are measured at
     S1.13.
   - **Six of the preview's fields sum exactly across chunks:**
     `studentCount`, `eligibleCount`, `duplicateCount`,
     `noApplicableFeesCount`, `agreementBlockedCount` and `students[]`.
   - **Three do not** (review). `studentsWithBalance` reads the school's
     accounts with `limit: max(500, n)` applied before the balance filter
     (`invoices.service.ts:3530`). `studentsNewAdmission` and
     `studentsNotBilledThisPeriod` truncate a newest-first invoice read at
     `n × 2` (`:3546`, `:1937`). When there is more than one chunk, those
     three show "—". A backend fix is parked.
4. **The modal will not send `gradeLevel` (the old S1.6 is dropped).**
   `dto.gradeLevel` is the admin override that wins the stored snapshot
   (`invoices.service.ts:1392-1416`: `dto.gradeLevel || studentInfo.gradeLevel`).
   It is recorded as `resolved` either way, and it has no permission gate.
   - Sending the student's own grade would usually store the same snapshot,
     since both sides read academics `currentGradeLevel`.
   - But routing validation through an override channel couples two concerns,
     and a stale grade would win the snapshot.
   - So the modal enforces applicability itself. The proper server fix
     (validate against the resolved grade, and gate the override behind a
     permission) is parked in Sprint 4.
5. **Server-side grade mode is not a shortcut.** `getStudentIdsByGrade`
   (finance `identity-client.service.ts:826`) has no `status` filter and reads
   a single page of 1000. Sending `selectionMode: 'grades'` would bill withdrawn
   students. Parked.
6. **`generate()` checks neither `isActive` nor the academic year,** and the
   wizard's Step 2 lists inactive fees and fees from other years. Once S1.5
   loads every page, it would list every year's fees. The UI is the only guard
   today, so **both** fee pickers filter on active status and year, using one
   shared rule.
   - The frontend `feeApplies` also disagrees with the server when a
     student's grade is unknown. The client excludes grade-restricted fees
     (`compute.ts:42`), but the server bills them
     (`fee-applicability.ts:27`, `invoices.service.ts:3200`). Fixed in S1.9.
7. **The wizard defaults to `academicYears[0]`** and ignores `isCurrent`
   (`BulkGenerateWizard.tsx:120,160-162`). The modal already uses `isCurrent`.
8. **Server search matches `firstName`, `lastName` and `studentNumber` one at a
   time.**
   - So "Abishek Kumar" or "Abishek Thakur" finds nothing in the single-invoice
     and record-payment typeahead.
   - It calls `.toLowerCase()` on fields that can be absent, so one record
     without a `studentNumber` makes every search in that school fail with a
     500.
   - S1.1 stays, but **no frontend task depends on it any more**.
9. **Plurals are confirmed broken.** In i18next 25.10.10, `t('a',{count:5})`
   with an `a_plural` key returns "5 student": `_plural` is ignored. There are
   129 such keys per locale across 5 namespaces, and no `compatibilityJSON` is
   set.

**Demo (on `dev-pabson-primary`):**
- Bulk Generate's header equals the school's active-student count from an
  independent drained API read, and every grade's count matches.
- The student with the alphabetically last surname can be found and selected.
- "Select all" leads to a Step 4 preview that loads with the full count, with
  no 4xx.
- **Proof of who gets billed:** an async "Select all" generate returns
  `requested` (`invoices.controller.ts:361`) equal to that independent count.
  This runs under a test-only billing period, and the drafts are cancelled
  afterwards. Drafts post nothing to the ledger, so the reconciliation is
  unaffected.
  - If dev has fewer than 500 active students, the cap itself can't be
    reproduced live. The unit tests in S1.3 are then the evidence, and the
    report must say so.
- Generate Invoice for a student shows only active fees for the selected year.
  Fees for other grades appear disabled, labelled with their grades.
- After S1.1 deploys, a first-name-plus-surname search finds the student in the
  typeahead.
- Counts read "1 student" and "607 students".

## Backend PR — `edforge` #527, branch `claude/finance-billing-sprint1`

### S1.1 — Student search matches the full name and survives sparse records ✅ *coded*
- **Files:**
  - `microservices/academics/src/students/students.service.ts` (the search
    predicate, around 446-449).
  - `academics/src/common/mappers/student.mapper.ts`: export the existing
    private `buildFullName` and reuse it, rather than writing a second one.
  - New `students/students.service.search.spec.ts`.
- **Change:**
  - Normalise the search term **and every stored string it is compared
    with**: trim, collapse whitespace, lowercase. `buildFullName` joins raw
    parts, so `"ABISHEK "` + `"THAKUR"` gives a double space.
  - Match against `firstName`, `lastName`, `studentNumber`,
    `buildFullName(s)` (first + middle + last), and first + ' ' + last.
  - Treat absent fields as `''`. They are typed as required, but imported rows
    can lack them at runtime.
  - No cursor or page-size change; those are parked.
- **Tests.** Follow the positional-stub convention of
  `students.service.emisIdUpdate.spec.ts`, stubbing `queryGSI`, `resolveScope`
  and `filterByStudentScope`. Cases:
  - "abishek kumar" where KUMAR is the middle name.
  - First name plus surname when a middle name exists.
  - A bare surname.
  - Mixed case.
  - A double space and a trailing space, in the term **and** in the stored
    name.
  - A `studentNumber`.
  - A record without a `studentNumber` neither throws nor hides the other
    records.
  - A non-match returns nothing.
  - An all-filtered first page continues to the next one, and the loop
    terminates when the index ends.
- **Gates:** `nest build academics`, `jest microservices/academics`, the full
  suite (`--maxWorkers=4`), `lint`, `lint:routes`, `openapi:check`,
  `archetype-invariants`, `typecheck:cdk`. No route or IAM change.
- **Deploy:** `tenant-template-stack-basic`. The diff should show **only the
  academics function asset**.
  - It queues behind #525 and then #526 (orchestration rule 1).
  - Merge `main` into the branch before deploying (rule 2).
- **Also in this PR:** mirror this Sprint 1 revision into
  `docs/finance/billing-collection-sprint-plan.md`. That file isn't on `main`
  until #526 merges, so this lands after that.

## Frontend PR — `edforge-saas-frontend` #389, branch `claude/finance-invoice-receipt-pages-fvxqti`

This PR is independent of every backend PR. It uses only parameters the API
already honours (`status`, `limit`, `cursor`) and the existing GET preview. It
can be validated on a Vercel preview while the backend queue drains.

**Departures from CLAUDE.md, stated rather than skipped:**
- **Branch.** The work happens in a fresh `git worktree` off `origin/main`,
  for both repos. The frontend branch *name* is reused because the session's
  branch rule requires it once its PR has merged, but its content restarts
  from `main`.
- **E2E smoke.** `PLAYWRIGHT_START_SERVER=1 pnpm test:e2e:smoke` OOMs in this
  sandbox. It must be green in CI before the PR leaves draft.
- **Visual check.** `pnpm dev:finance` with the MSW mock layer is attempted for
  the wizard and the modal, with screenshots. If the sandbox can't run it, the
  Vercel preview at S1.13 is the visual check, and the PR says so.

Gate for every commit: `pnpm turbo typecheck && pnpm turbo lint && pnpm vitest run`.

### S1.2 — `drainPages` + `listAllStudents` ✅ *coded*
- **Files:**
  - New `packages/finance-services/src/utils/drain-pages.ts`.
  - `services/students.service.ts`: add
    `listAllStudents(schoolId, { status })`. `searchStudents` is untouched.
- **Change:**
  - `drainPages(fetchPage, { maxPages, keyOf })` follows `lastEvaluatedKey`
    while `hasMore` is true.
  - It **throws** when `hasMore` is true but there is no cursor. Student and
    section scopes can return that shape (academics
    `students.service.ts:378-390,490-513`), and following it would re-read
    page 1 forever.
  - Past an explicit `maxPages` it throws, rather than returning a silent
    partial list.
  - It dedupes by `keyOf`.
  - Students drain at `limit=250`, `status=active`, `maxPages=40`, which covers
    10,000 students.
  - Finance's users (TenantAdmin, Principal, Accountant) get school scope
    (`data-scope.service.ts:48,97`), where the cursor is DynamoDB's own and
    exact.
  - S1.5 is the second caller, which is why this is a shared helper.
- **Tests:**
  - Pages are concatenated from the envelope.
  - A legacy bare-array response is handled.
  - **An empty page with `hasMore: true` continues.**
  - `hasMore` without a cursor throws.
  - A row repeated across pages appears once.
  - A failed page rejects the whole call; no partial list is returned.
  - Exceeding `maxPages` throws.
  - The request params are exactly `{schoolId, status, limit, cursor?}`.

### S1.3 — The wizard loads the whole roster ✅ *coded*
- **Files:**
  - `packages/finance-services/src/hooks/usePayments.ts`: `useEnrolledStudents`
    calls `listAllStudents`. Delete the 500 limit and its comment.
  - New `apps/finance/src/components/billing/bulk/__tests__/Step1Recipients.test.tsx`
    (Step 1 has no test today).
- **Tests:**
  - A 607-student roster spread over short pages shows "607" as the rail's
    denominator.
  - A grade bucket shows its true count.
  - The last-surname student is found by full-name search and can be selected.
  - "Select all" selects all 607.
  - A failed roster load shows the error state, not a short list.

### S1.4 — Bulk preview chunks large selections ✅ *coded*
- **Files:**
  - `packages/finance-services/src/services/invoices.service.ts`
    (`getBulkPreview`), with a new pure `mergeBulkPreviews` beside it.
  - `__tests__/bulk-preview-route.test.ts`.
- **Change:**
  - More than `PREVIEW_CHUNK_SIZE` (50) `studentIds` are split into chunks of
    50, about 1.9 KB of query string each, with at most 3 requests in flight.
  - Merging, for the six exact fields:
    - `studentCount`, `eligibleCount`, `duplicateCount` and
      `noApplicableFeesCount` are summed. `noApplicableFeesCount` is
      `undefined` if any chunk lacks it.
    - `students[]` and `agreementBlockedCount` are kept only when **every**
      chunk returned `students`. The server sends both or neither
      (`invoices.service.ts:3373`); otherwise **both** are dropped.
    - `estimatedDurationSec` is recomputed from the merged `eligibleCount`
      using the server's formula.
  - With more than one chunk, `studentsWithBalance`, `studentsNewAdmission` and
    `studentsNotBilledThisPeriod` are `undefined` and render as "—". They are
    not additive (finding 3).
  - Callers and the query key don't change.
- **Tests:**
  - 120 ids make 3 requests of at most 50 ids each, and together they cover
    exactly the input.
  - The six exact fields merge correctly, including the both-or-neither rule.
  - The three inexact counters become `undefined` once there are 2 or more
    chunks.
  - One failed chunk fails the whole preview; it never returns partial counts.
  - 50 ids or fewer make exactly one request, byte-identical to today's, with
    every counter passed through.

### S1.5 — `useFeeStructures` returns every fee structure ✅ *coded*
- **Files:** `packages/finance-services/src/hooks/useFeeStructures.ts`.
- **Change:**
  - Drain with `drainPages` (`limit=100`) instead of reading the first 50.
  - The query key and the return shape stay the same, so all four callers (the
    modal, the wizard, `useFinanceOverviewV2` and shell settings) simply get
    complete data.
  - Filtering stays with each caller.
- **Tests:**
  - 75 structures over two pages return 75.
  - The query key is unchanged.

### S1.6 — Wizard defaults to the current academic year ✅ *coded*
- **Files:** `BulkGenerateWizard.tsx:118-121,160-162`.
- **Change:** `find(y => y.isCurrent) ?? academicYears[0]`, matching the modal.
- **Tests:**
  - When the first row is a planning year, the default is the `isCurrent` year.
  - With no current year, the default is the first row.

### S1.7 — Plurals render (`_plural` → `_other`) ✅ *coded*
*Ahead of the tasks that add strings, so that no new `_plural` key can land.*
- **Files:**
  - Every `packages/i18n/src/locales/{en,ne}/*.json` (129 keys each).
    - Every `_plural` key has a base key.
    - None collides with an existing `_one` or `_other`.
  - Call sites that name `_plural` literally become `t(base, { count })`:
    - `BulkGenerateWizard.tsx:678,684`
    - `Step4Review.tsx:169,175`
    - `FeeStructureForm.tsx:504`
    - `AgreementCoverageCard.tsx:106`
    - `BillingHealthCard.tsx:163`
    - `CollectionPerformanceCard.tsx:169`
  - The dynamic fallback in `apps/academics/src/lib/i18n.ts:28-36` switches to
    `_other`. It is the only code that builds a key dynamically.
  - Test i18n mocks that name `_plural`.
- **Change:**
  - A one-shot codemod renames each `x_plural` to `x_other`.
  - The base key stays as the `one` form. For a count of 1, i18next 25 tries
    `x_one` and then falls back to `x`. English and Nepali both use the
    `one`/`other` plural categories.
- **Tests:**
  - With real i18next (not a mock), counts 1 and 2 render differently for a
    sample key from each namespace, in EN and NE.
  - The existing parity and interpolation tests pass.

### S1.8 — Guard: no `_plural` key may return ✅ *coded*
- **Files:** a new test in `packages/i18n/src/` that scans every locale file. It
  runs in the existing `pnpm vitest run` gate, so no CI wiring is needed.
- **Tests:**
  - It fails on a fixture that contains a `_plural` key.
  - It passes on the repo.

### S1.9 — One fee rule, the same as the server's ✅ *coded*
- **Files:** `apps/finance/src/components/billing/bulk/compute.ts` and its test.
- **Change:**
  - `feeApplies` takes `Pick<StudentSearchResult,'currentGradeLevel'>`.
  - A **missing grade applies**, matching the server (`fee-applicability.ts:27`,
    which bills every requested fee when the grade is unresolved,
    `invoices.service.ts:3200`). This also corrects the Step 2 and Step 4
    projection for those students.
  - Add `feeInYear(fee, { id?, name })`, which matches `academicYearId === id`
    or `academicYear === name`.
    - The config form writes both fields
      (`configuration/fee-structures.tsx:259-260`).
    - `academicYearId` is optional on older rows.
    - The modal stores only the year's name, so callers look the year up by
      name.
  - Add `isBillableFee(fee, year)`, which is `isActive !== false && feeInYear`.
  - One rule, used by both pickers.
- **Tests:**
  - Table-driven:
    - A grade 9 student: a fee for grades 8–10 applies; one for 4–7 does not.
    - `gradeLevels: []` applies to everyone.
    - An empty grade applies.
    - Year matched by id, by name, and by neither.
    - Inactive structures are not billable.
  - Coverage, `computeBatch` and Step 4 counts for an unknown-grade student
    now count the fee.

### S1.10 — The wizard offers only this year's active fees ✅ *coded*
- **Files:** `BulkGenerateWizard.tsx` (the `fees` passed to Steps 2 and 4),
  `Step3InvoiceDetails.tsx` (the year select), tests.
- **Change:**
  - Steps 2 and 4 receive only `isBillableFee(fee, details.academicYear)`.
    After S1.6, that is the current year when Step 2 first renders.
  - Changing the year in Step 3 removes Step 2 selections that no longer
    match, and Step 3 names how many were removed. Otherwise a fee hidden from
    view would still be billed.
- **Tests:**
  - An inactive structure and an other-year structure are absent from Step 2.
  - A year change in Step 3 prunes them and shows the notice.
  - The submitted `feeStructureIds` never contain a structure that wasn't
    billable for the submitted year.

### S1.11 — `StudentSearchInput` carries the student's grade ✅ *coded*
- **Files:** `apps/finance/src/components/billing/StudentSearchInput.tsx`.
- **Change:**
  - The payload becomes `{ studentId, studentName, currentGradeLevel? }`. The
    grade is already fetched and rendered, then dropped in `handleSelect`.
  - `payments/record.tsx` needs no change: its narrower handler type still
    accepts the wider payload.
- **Tests:**
  - Selecting a student emits the grade.
  - Clearing emits `null`.
  - `pnpm turbo typecheck` covers the payments consumer.

### S1.12 — Generate Invoice offers the fees that apply to this student ✅ *coded*
- **Files:**
  - `routes/billing/invoices/index.tsx` (`GenerateInvoiceModal`, about
    L964-1248). It reuses S1.9's rules; no new helper module.
  - i18n strings in EN and NE.
- **Change:**
  - The fee list waits until a student is chosen ("Choose a student to see the
    fees that apply").
  - It shows `isBillableFee` structures for the selected year. If none match,
    the list says so and names the year.
  - Applicable fees come first. The others are disabled and show their grades,
    reusing `bulkGenerate.common.gradesList`.
  - If the student's grade is unknown, nothing is disabled (S1.9), and a notice
    says applicability wasn't checked.
  - Changing the student or the year drops selections that no longer apply, so
    the totals and the DTO never carry a hidden fee.
  - `buildDto` is unchanged and sends **no `gradeLevel`** (finding 4).
- **Tests.** A page test that mocks hooks the way
  `index.settings-gate.test.tsx` does:
  - The list is disabled until a student is chosen.
  - A grade 9 student can select a fee for grades 8–10, and a fee for 4–7 is
    disabled.
  - Inactive and other-year fees are absent.
  - Switching student, and switching year, each drop a selection that no
    longer applies.
  - The unknown-grade notice shows.
  - The posted DTO has no `gradeLevel`.
- **Route trace for the PR:** `/finance/invoices` → finance router →
  `routes/billing/invoices/index.tsx` → `GenerateInvoiceModal` in its render.

### S1.13 — Validate, merge, deploy; **human gate**
- **Frontend:**
  - Validate on the PR's Vercel preview against `dev-pabson-primary`: the demo
    list above, plus the route→component traces.
  - Compare counts with an independent drained
    `GET /academics/students?status=active` on dev. Never use the pilot tenant.
  - **Billing proof:** an async "Select all" generate. `requested` must equal
    that count. Use a test-only billing period, and cancel the drafts
    afterwards.
  - **Header budget:** from one real chunked preview request on the preview,
    record the request-line plus header bytes. Any total above 8 KB means the
    chunk size must come down before merge.
  - E2E smoke must be green in CI.
  - Merge after the Sprint 0 gate passes.
- **Backend:**
  - S1.1 rides the Mac agent's ladder after #526 merges: `cdk diff` (academics
    asset only), then deploy from the PR.
  - Then test the typeahead's full-name search on dev, and run smoke and
    regression.
  - Then the owner merges.

## Sprint 1 execution order and coordination

1. ✅ Frontend S1.2 → S1.12 (#389) and backend S1.1 (#527), one commit each,
   each with its tests and the full gate. The work was done in the session's
   own checkouts, not worktrees, because no other agent shares that container.
2. ✅ #525 merged, and its tree is identical to the validated commit. The Mac
   agent merged `main` into #526 (`01267fc8`), and #526 is deployed and
   validated.
3. **Next, in order:**
   1. The owner merges #526.
   2. Re-run the reconciliation with S0.5 (from #527's branch; it's a script,
      not a deploy) and explain every remaining row.
   3. Validate #389 on its Vercel preview.
   4. Deploy #527 (academics + finance assets) after #526 merges.
4. **Rule 2, tightened.** A deployable branch contains current `origin/main`,
   **and** `git log origin/main..HEAD` lists only commits that belong to this
   PR. #526 once passed the ancestry check while still carrying #525's stale
   head.
5. **Never:** commit to a PR under validation; deploy or merge anything (the
   Mac agent deploys and the owner merges); write to the pilot tenant.

---

# Sprint 2 — Any balance is collectible in one payment

*Revised after a design review (2026-11-11). This replaces the first outline
(a shared allocation function, an account-targeted request shape, a
pdf-renderer publish), none of which was needed.*

Prerequisite for printing a total. Before this sprint a payment could settle
one invoice plus the previous balance, or several invoices with no previous
balance, and a previous balance alone could not be collected at all.

**Demo:** the seeded family (paper arrears + unpaid prior invoice + current
invoice) is cleared by **one** payment, and a second student pays down arrears
with no invoice open. Each payment is then voided and the books return
exactly.

## What the review changed

1. **Safety before capability: two backend PRs, in sequence.** If a deploy
   that can create invoice-less payments were rolled back, the old void would
   cancel such a payment, fail on the missing invoice, and never reverse the
   ledger. So PR A makes every reader and the void safe for every stored
   shape and creates nothing new; PR B allows recording the new shapes.
   Rolling back B lands on A.
2. **Void is one transaction for every manual payment.** The everyday
   single-invoice void was four separate writes, the last (the settled
   counter) only logged on failure.
3. **Smaller contract change.** Each previous-balance leg carries its own
   `studentId`; the response's representation rules are otherwise unchanged.
4. **Refund scope cut.** Void corrects a mis-keyed payment. A payment with no
   single invoice that settled a previous balance cannot be refunded.
5. **Collections reporting.** Money collected against previous balances is a
   separate dashboard figure, never revenue.
6. **An independent check from day one:** the reconciliation compares the
   previous-balance legs of completed payments with the settled counter.

**Considered and rejected:** turning arrears into a payable
"balance brought forward" invoice (re-models the opening balance, needs a
migration, and puts arrears into invoice totals); an env-var feature flag
(needs an infra deploy; the two-PR split gives the same protection).

**Non-goals:** online gateway payments still cannot settle a previous
balance; no advance or credit on account; partial refunds of split or
multi-target payments stay unsupported.

## Design

- **Request.** An `applications[]` entry is `{ invoiceId, amount }` or
  `{ targetType: 'opening_balance', studentId, amount }`. Valid: two or more
  invoices; or at least one previous-balance entry with any number of
  invoices. At most 20 entries, one previous-balance entry per student.
  `idempotencyKey` is required when a previous-balance entry is present. The
  single-`invoiceId` shape is untouched (its golden spec passes unmodified).
- **Stored.** The leg gains `studentId` (absent on older rows, where the
  payment's own `studentId` identifies the account). One invoice: the row is
  that invoice's payment. No invoice and one previous balance: `invoiceId`
  null, the student's ids set. Otherwise all three null.
- **Write.** One `TransactWriteItems`: payment, invoice applies, one ledger
  credit per target, one Update per account carrying the settled-counter
  increment under the existing guards.
- **Reverse.** One transactional void for every manual payment.
- **Errors.** Over the remaining previous balance, or entries that do not add
  up → 400 `PAYMENT_EXCEEDS_ALLOCATABLE`; a lost race → 409
  `CONCURRENT_UPDATE` (safe to retry with the same key).

## PR A — safe for every shape (#528, `claude/finance-payments-safety`) ✅ *coded*

- **A1** Atomic void for all manual payments, counter included.
- **A2** Response schema and entity accept `studentId` on the leg, one leg
  per student.
- **A3** Receipts without an invoice (JSON, PDF, bulk export): one line per
  invoice and per previous balance, EN and NE.
- **A4** CSV export, `listByInvoice`, ownership targets; refunds refused with
  `PAYMENT_REFUND_PREVIOUS_BALANCE_UNSUPPORTED` where they would strand money.
- **A5** Dashboard `previousBalanceCollected`.
- **A6** Reconciliation `OPENING_LEGS_VS_COUNTER`.

## PR B — record the new shapes (`claude/finance-payments-arrears`) ✅ *coded*

Stacked on #528. **Not deployable until #528 is validated and merged.**

- **B1** Request contract (schema union and rules above).
- **B2** `recordMultiTargetManualPayment` records previous-balance legs.
  A one-invoice payment may settle only that student's previous balance. With
  no invoice the currency is the workspace's; the payment is refused if none
  can be established.
- **B3** Record → void for each shape, with the real invoice and ledger
  builders, ending in a clean reconciliation.
- **B4** Family `open-invoices` returns `previousBalanceRemaining` per student
  and `totalPreviousBalance`. No new route.
- **B5** Runbook §4, §5, §9.

## Frontend (deferred by the owner; not started)

Record Payment shows every open invoice (read to the end) plus a
"Previous balance" row, in student and family mode; sends an idempotency key;
maps errors by `code`; payments list, receipt page and dashboard display the
new shapes.

## Found by #528's pre-deploy validation (2026-11-11)

- **The invoice-plus-previous-balance payment had never worked in
  production.** Its account update carried arithmetic in a
  `ConditionExpression`, which DynamoDB rejects, so every such payment
  returned 500 and wrote nothing. Fixed on #528 (`addOpeningSettlement`):
  the ceiling is computed in the service and compared as a value. Earlier
  statements in this plan that the pilot could already collect an invoice and
  arrears in one payment were wrong.
- **Mocked unit tests cannot catch an invalid DynamoDB expression.** The
  integration spec `test/integration/finance-opening-balance-payment` runs
  the record and void paths against a real local DynamoDB. It is not in CI;
  it is a pre-deploy step for any PR that changes a finance expression.
- **Any `shared-types` change rebuilds all three service bundles**
  (identity, academics, finance), because the package is bundled whole. The
  expected `cdk diff` for such a PR is six `Code.S3Key` changes, not the
  finance asset alone.
- **The one dev `DOCUMENTS_VS_BALANCE` row is cancelled-invoice fallout**
  from before #502: the invoice's `amountDue` was zeroed but its ledger debit
  was never reversed. The Sprint 4 remediation must reverse the ledger debit,
  not only zero `amountDue`.

## Validation (Mac agent, `dev-pabson-primary` only)

- **Gate wording:** "no new reconciliation rows against the recorded dev
  baseline (9)", never "exit 0".
- **PR A:** void a plain, a split and a family payment recorded *before* the
  deploy; every figure returns exactly.
- **PR B, after A merges:** the demo above; a retry with the same key returns
  the same payment; void each.
- **Rollback drill:** with a new-shape payment present, redeploy `main`
  (which then contains A) and void it. It must reverse cleanly.

---

# Sprint 3 — as executed (2026-11-11)

One backend PR (`claude/finance-billing-sprint3`) and one frontend PR, by
owner decision. A review before the sprint found money-correctness holes
that came first. The original Sprint 3 text below is kept for history; where
the two differ, this section is what was built.

**Access and correctness (before the memo)**
- Online payment refuses when no gateway adapter is registered
  (`GATEWAY_NOT_ENABLED`); verify can no longer complete a pending payment
  with no confirmation.
- A plain invoice edit cannot set `issued`, `paid` or `partially_paid`
  (`INVOICE_STATUS_TRANSITION`).
- Only staff can create invoices (Parent and Student hold `billing:create`).
- A retry key whose payment was voided is refused
  (`PAYMENT_IDEMPOTENCY_KEY_VOIDED`).
- Every refund is one transaction; void and refund share
  `buildPaymentReversalItems`. A reversal on a cancelled or written-off
  invoice also posts a negative debit against that invoice, so collections
  drop and the balance does not rise.
- Auto-issue saves a draft and issues it through the same transaction as
  `issue()`; an enrollment re-delivery finishes a leftover draft.
- Completing a refund request no longer writes a credit note or claims a
  refund: it closes the request only when the payment's refunds cover it
  (`REFUND_REQUEST_PAYMENT_NOT_REFUNDED` otherwise).

**The memo**
- Field names: `balanceBroughtForward`, `balanceBroughtForwardAsOf`,
  request flag `includeBalanceBroughtForward` (stored only when `false`).
  "Previous balance" stays the name for the opening balance alone.
- Captured in the issuing transaction from the account read the debit is
  computed from; up to five attempts when the account moves.
- Printed under the totals for `issued` and `overdue` invoices only.
- Not built: a template toggle (the per-invoice flag is the control), a
  family invoice (none exists), a backfill.
- The as-of date prints as the UTC calendar date of issue, the same
  convention receipts use for `paidAt`.

**Still open after this sprint:** remediation tool for pre-fix cancelled
invoices, fee-structure validation in `generate()`, grade-mode resolution,
dashboard consistency, smoke scripts, the credit-note `amountCredited`
model, real gateway integration.

---

# Sprint 3 — The invoice states what is owed (original text)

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

*Found by the Sprint 1 audits (2026-11-10), not scheduled:*
- **`dto.gradeLevel` overrides the grade snapshot with no permission gate, and
  it is the only input grade applicability is checked against.**
  - `generate()` runs the applicability check only when the client sends a
    grade (`invoices.service.ts:1184-1193`). That same field then wins the
    stored snapshot (`:1406`).
  - Fix: validate against the resolved snapshot grade, and put the override
    behind a permission.
  - Before changing it, audit the callers that pass a grade today: bulk at
    `:3706`, and the enrollment webhook.
- **`generate()` accepts inactive and other-year fee structures.** Sprint 1
  hides them in the UI only.
- **The search cursor is lossy** (academics `students.service.ts:469-481`).
  - `slice(0, limit)` drops the extra matches on the last page, and the next
    page resumes after them.
  - It can return `hasMore: true` with no cursor.
  - No consumer pages through search results today.
- **Grade-mode resolution is unusable for billing.** `getStudentIdsByGrade`
  has no `status` filter and reads one page of 1000. Separately,
  `getLinkedStudentIds` caps a parent's student scope at 500. That fails
  closed, but it truncates.
- **The roster drain scales linearly with school size.** Above about 2,000
  students, consider a grade-keyed GSI.
- **Three preview counters are inexact even unchunked:**
  `studentsWithBalance`, `studentsNewAdmission` and
  `studentsNotBilledThisPeriod`.
  - They read the school's accounts or invoices under a `Limit` applied before
    filtering (`invoices.service.ts:3530,3546,1937`).
  - Fix: look each student up by key, then re-enable them for chunked
    previews.
- **The section-scope student list skips rows.** It fetches `limit × 3`, keeps
  `slice(0, limit)`, and returns the larger read's cursor (academics
  `students.service.ts:490-513`). That affects teachers, not finance.
- **The sync threshold doesn't match the sync limit.** The controller's
  `parseSyncThreshold` has no upper bound (`invoices.controller.ts:44-55`),
  but the service hardcodes `SYNC_LIMIT = 25` (`invoices.service.ts:3595`).
  Setting `BULK_SYNC_THRESHOLD` above 25 makes those batches fail with 413.

*Found by the Sprint 0 close-out (2026-11-10):*
- **Remediate invoices cancelled before #502** *(scheduled once S0.5's
  re-run gives the counts; data fix, not a code fix)*.
  - `CANCELLED_STILL_OWED`: post the missing reversal (a negative `adjustment`
    or `write_off` debit of the outstanding `amountDue`) and zero `amountDue`,
    in one transaction, exactly as today's cancel does.
  - `REVERSAL_WITHOUT_DEBIT`: post a compensating positive adjustment.
  - Stale `amountDue` on a dead invoice that never posted: zero it.
  - The script is dry-run by default, idempotent, refuses anything the
    reconciliation does not report, and re-runs the reconciliation after.
    Pilot-tenant use needs the owner's explicit decision.

## Keeping the repo copy in sync

`docs/finance/billing-collection-sprint-plan.md` is the committed copy of this
plan. Any scope change made during execution — like the Sprint 0 revision
above — is mirrored there in the same commit as the code it describes, so the
PR reviewer reads the plan that was actually executed.

Frontend commits cannot carry this file: it lives in the backend repo. The
backend PR of the same sprint mirrors their scope changes.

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
