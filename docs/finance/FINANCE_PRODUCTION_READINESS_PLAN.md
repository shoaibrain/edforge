# EdForge Finance — Production Readiness Plan (Epics, Sprints, Tasks)

**Source of findings:** [EDFORGE_FINANCE_MODULE_AUDIT.md](EDFORGE_FINANCE_MODULE_AUDIT.md) (round 1: code +
local DynamoDB; round 2: live internal-dev tenant). Finding IDs (F-xx, S-xx, D-x, T-01) refer to it.

**Goal:** make what EdForge Finance does *today* safe for a real school's money, plus the low-hanging
fixes, before any school uses it in production. This plan does **not** build new product areas.

**Out of scope (future roadmap, §Later):** chart of accounts / general ledger / ERP export, online payment
gateways (eSewa, Khalti, sweep completion), credit on account and advance payments, cheque clearing
lifecycle, period close, recurring-billing automation, late fees, VAT invoice numbering. Where today's
code touches one of these, the plan only makes sure it stays safely switched off.

## How to read this plan

- **Repos.** `BE` = `shoaibrain/edforge` (backend, CDK, shared packages). `FE` =
  `shoaibrain/edforge-saas-frontend`.
- **Task = one PR-sized commit**, independently mergeable, with its own test. Where a unit test is not
  meaningful (infra, data, documents) the task names another validation (cdk diff, script dry-run
  output, a live smoke step, a sign-off).
- **Sprint = a demo.** Each sprint ends with something that runs on the internal-dev tenant
  (`dev-pabson-primary`) and builds on the previous sprint.
- **Ladder.** Every BE deploy follows CLAUDE.md: local gates → non-production/internal-dev validation →
  human gate → prod. Shared-types changes follow the publish-and-pin-bump rule.
- **Test conventions.**
  - *Unit*: `server/application/microservices/finance/**/*.spec.ts` (mocked DynamoDB).
  - *Integration*: `server/application/test/integration/finance-*.integration.spec.ts` against DynamoDB
    Local — required for any change to a DynamoDB expression or a multi-step money flow.
  - *Books invariant*: after every step of every integration test, `assertBooks(account)` (FIN-0.4).
  - *FE*: vitest + MSW in the finance app; Playwright mocked e2e for flows.
  - Each `it.failing` in `finance-audit-characterization.integration.spec.ts` flips to `it` in the task that
    fixes it — that flip *is* the regression test.

## Dependency graph (sprints)

```
S0 Safety net ─┬─> S1 Access ─────────────┐
               ├─> S2 Billing correctness ├─> S4 Corrections ─> S5 Opening balances ─┐
               └─> S3 Payments & dates ───┘                                          ├─> S7 Statements ─> S8 Ops ─> S9 Gate
                                     S6 Audit & controls (after S3, S4 entities exist) ┘
```

Sprints 1–3 are independent of each other after S0 and can run in parallel lanes.

## Epics

| Epic | Name | Outcome | Findings |
|---|---|---|---|
| E0 | Decisions & safety net | Policy decisions written; finance tests and real-DynamoDB tests gate every PR | D-1…D-12, T-01 |
| E1 | Access control & tenant safety | No user can raise their own privileges or reach another school's money | S-01, S-02, S-03, F-19 |
| E2 | Billing correctness | No path creates a wrong, negative or duplicate charge | F-08, F-09, F-10, F-15, F-05 (headers) |
| E3 | Payment integrity | A payment is recorded exactly once, with a valid date, and the cashier sees the truth | F-06, F-11, F-17, F-07 |
| E4 | Corrections | Refunds, cancellations and fee reductions leave the books economically right | F-01, F-18, S-06 |
| E5 | Opening balances | Pre-EdForge dues are entered once, revised safely, and shown with their real date | F-04, F-13 |
| E6 | Audit & controls | Every money movement is attributable; refunds need a second person | S-04, S-05 |
| E7 | Money precision & contracts | Amounts are exact to the paisa end to end; FE and BE share one contract | F-05, F-06 |
| E8 | Statements & reporting | Documents and screens agree with each other and are not misread | F-12, F-14, UI |
| E9 | Operations & data hygiene | Defects are detected automatically; legacy data is clean | F-16, recon baseline, F-20 |
| E10 | Production gate | Evidence that the module is ready | §13 of the audit |

---

# Sprint 0 — Decisions and a safety net

**Demo:** a PR to `edforge` shows three green required checks — `finance-unit`, `finance-integration`
(DynamoDB Local) and `finance-characterization` — and the characterization run lists exactly the
known `it.failing` findings. The decision record is merged.

### FIN-0.1 · BE · Record the accounting policy decisions needed by this plan
- **Why:** several tasks branch on owner decisions (audit §12).
- **Change:** `docs/finance/decisions/finance-policy-v1.md` answering, for V1: D-2 (cancel of a paid or
  part-paid invoice), D-3 (refund modes), D-4 (posting vs effective date; backdating window), D-9
  (write-off approval), D-10 (when an opening balance may be set), D-11 (statement detail for parents),
  D-12 (audit retention). D-1, D-5, D-6, D-7, D-8 recorded as "deferred — Later" with today's behaviour.
- **Validation:** owner sign-off on the PR. Each later task cites the decision it implements.

### FIN-0.2 · BE · Fix the finance integration suites' stale identity stubs
- **Why:** 19 of 19 tests in two suites fail on a missing `getTenantTimezone` (T-01).
- **Change:** add `getTenantTimezone` (and any other method the services now call) to the identity stubs
  in `test/integration/finance-opening-balance-payment.integration.spec.ts` and
  `finance-family-payment.integration.spec.ts`; extract a shared `test/integration/finance-stubs.ts`.
- **Test:** both suites green locally against DynamoDB Local.

### FIN-0.3 · BE · CI job: finance unit tests on every PR
- **Change:** `.github/workflows/finance-tests.yml` job `finance-unit`: `npm ci`, `cd server/application
  && npx jest microservices/finance --ci`. Path filter: `server/application/**`, `packages/shared-types/**`.
- **Validation:** job runs on a draft PR; mark as required check in branch protection.

### FIN-0.4 · BE · `assertBooks()` invariant helper for integration tests
- **Change:** `test/integration/finance-books.ts`: given a tenant + account, reads raw rows and asserts in
  integer paisa: Σ ledger = `balance`; `balance` = Σ `amountDue` of live posted invoices + opening
  remaining; `0 ≤ openingBalanceSettled ≤ openingBalance`; `totalPaid` = Σ ledger credits. Adopt it in the
  characterization spec's `books()`.
- **Test:** unit tests of the helper over hand-built rows (one passing, one per broken invariant).

### FIN-0.5 · BE · CI job: integration + characterization suites against DynamoDB Local
- **Change:** workflow job `finance-integration`: Java 21, download DynamoDB Local (pinned version +
  sha256), start in-memory on :8000, run `npx jest --config test/integration/jest.config.js finance-`
  with `NODE_OPTIONS=--experimental-vm-modules`. Fix the dangling `npm run test:integration` script to
  point at this config.
- **Validation:** job green on main; a deliberately broken ConditionExpression in a scratch branch
  fails it.

### FIN-0.6 · BE · Ledger-order unit spec
- **Why:** the statement-order fix (2026-11-12) has no direct spec.
- **Change:** `common/utils/ledger-order.util.spec.ts`: same-millisecond entries with and without `seq`,
  a void-on-written-off pair, a page opening mid-group.
- **Test:** the spec itself.

---

# Sprint 1 — Close the doors (E1)

**Demo:** on the internal-dev tenant, a parent-role user is refused (403) creating a discount rule and
listing all accounts; an attempt to change one's own role attribute is refused; the authorization
matrix test prints every finance route × role.

### FIN-1.1 · BE · Remove authorization claims from the app client's writable attributes (S-01)
- **Change:** `server/lib/tenant-template/identity-provider.ts`: `writeAttributes` keeps standard
  attributes only; `tenantId`, `userRole`, `apiKey`, `tenantTier`, `tenantName` remain readable.
  (Custom-attribute mutability cannot be changed on an existing pool; the client write list can.)
  Confirm every legitimate writer uses Admin APIs (`AdminUpdateUserAttributes`) — grep identity service
  and provisioner Lambdas; list them in the PR.
- **Validation:** `cdk diff tenant-template-stack-basic` shows only the client change; non-prod check
  that `UpdateUserAttributes` on `custom:userRole` with a user token returns `NotAuthorizedException`.

### FIN-1.2 · BE · Server-side cross-check of tenant and role claims (S-01 defence in depth)
- **Change:** `libs/auth/src/jwt.strategy.ts`: reject a token whose `custom:tenantId` is not reflected in
  its `cognito:groups` (tenant group naming per the provisioner); treat `custom:userRole=TenantAdmin` as
  admin only if the matching admin group is present. Feature-flagged log-only first (`AUTH_CLAIM_CHECK=warn`)
  for one deploy, then enforce.
- **Test:** unit tests for consistent, mismatched-tenant and self-promoted tokens; CloudWatch shows zero
  warn-mode hits on non-prod before enforcing.

### FIN-1.3 · BE · Authorization matrix test over every finance route
- **Change:** `microservices/finance/src/__tests__/authz-matrix.spec.ts`: reflects `@RequirePermission`
  and staff gates on every controller method; table of expected outcome per role (Parent, Student, Staff,
  Teacher, Accountant, Principal, VicePrincipal, TenantAdmin). Fails when a route is added without an entry.
- **Test:** the spec; it initially documents current behaviour, then each following task updates rows.

### FIN-1.4 · BE · Staff gate on discount-rule, fee-structure, credit-note and refund-request writes (S-02)
- **Change:** move `assertStaff` from `invoices.controller.ts` into a reusable guard
  (`common/guards/staff-only.guard.ts`) and apply to POST/PATCH/DELETE in `discount-rules`,
  `fee-structures`, `credit-notes`, `refunds` controllers.
- **Test:** controller specs: Parent/Student → 403; Accountant → 201. Authz matrix rows updated.

### FIN-1.5 · BE · Staff or ownership gate on school-wide finance reads (S-03)
- **Change:** apply the staff guard to `GET student-accounts` (list), `student-accounts/summary`,
  `invoices/export`, `dashboard/summary`, `credit-notes` (list), `refunds` (list), `payments/export`,
  `/finance/audit/bulk-export`. Per-student routes keep their ownership check.
- **Test:** controller specs per route; authz matrix.

### FIN-1.6 · BE · Drop `billing:create` from the default Parent role
- **Why:** it exists for future online payment; today it only opens write routes.
- **Change:** `identity/src/common/entities/role-assignment.entity.ts` Parent defaults; one-off
  migration script `scripts/operations/identity-role-defaults-sync.ts` (dry-run default) for existing
  role rows if defaults are materialised; note in the gateway roadmap that Parent pay needs a scoped
  permission.
- **Test:** identity unit test of defaults; script dry-run output on internal-dev.

### FIN-1.7 · BE · Finance refuses a student who belongs to another school (F-19)
- **Change:** `invoices.service.ts` generate/preview/bulk resolve, `student-accounts.service.getOrCreate`
  callers, `credit-notes.create`: after `getStudentInfo`, refuse with `STUDENT_NOT_IN_SCHOOL` (404) when
  the returned `schoolId` ≠ URL school.
- **Test:** unit tests; integration preview test with a cross-school student → blocker.

### FIN-1.8 · BE · Academics honours `schoolId` on student lookup (F-19 root cause)
- **Change:** `academics/src/students/*` GET by id: when `schoolId` query param is present and differs,
  return 404. Audit other callers that rely on the old behaviour.
- **Test:** academics controller/service spec.

### FIN-1.9 · BE · Report existing cross-school billing accounts
- **Change:** extend `finance-balance-reconciliation.ts` with check `ACCOUNT_SCHOOL_MISMATCH` (account's
  school ≠ student's school per academics snapshot input, or same student with accounts at >1 school).
- **Validation:** run on internal-dev; expect the 3 known accounts; decide disposition per account.

### FIN-1.10 · FE · Hide finance admin surfaces from Parent and Student roles
- **Change:** verify ABAC (`packages/abac/src/permissions.ts`) gives Parent/Student no finance-admin
  modules; remove any route/menu that relies only on `billing:view`.
- **Test:** `e2e/tests/shell/rbac-sidebar.spec.ts` rows for finance; vitest on the permission map.

---

# Sprint 2 — Stop wrong charges at the source (E2)

**Demo:** in the internal-dev school, the invoice preview refuses a discount larger than the fee, a
"Computer Lab - Shrawan 2082 " (trailing space) duplicate, a monthly fee with no period, and a
cross-school student; the bulk wizard's total equals what is invoiced for a taxed fee.

### FIN-2.1 · BE · Manual discount cannot exceed the line subtotal (F-08)
- **Change:** `shared-types/schemas/finance/invoice.schema.ts`: `discounts[].amount` positive + 2dp;
  `invoices.service.ts:buildInvoiceLines` refuses `DISCOUNT_EXCEEDS_LINE` when `discount > amount × qty`.
- **Test:** unit + preview integration (blocker); shared-types publish + pin bump in the same PR.

### FIN-2.2 · BE · An invoice with a negative line or total cannot be saved or issued (F-08 defence)
- **Change:** `createInvoiceEntity` callers and `issueDraft`: refuse `INVOICE_TOTAL_NEGATIVE`.
- **Test:** unit tests on generate and issue.

### FIN-2.3 · BE · Pro-rating and rule discounts combine instead of overwriting (F-09)
- **Change:** enrollment billing passes pro-ration as `proratedAmount` (base), not as a manual discount;
  `applySiblingRuleDiscounts` computes on the pro-rated base and adds to any manual discount, capped at
  the base.
- **Test:** unit: annual 12,000, half-year entry, 10% sibling → 5,400; integration via enrollment
  webhook handler.

### FIN-2.4 · BE · Normalise the billing-period dedupe key (F-10)
- **Change:** `normaliseBillingPeriod()` (trim, collapse whitespace, case-fold) used by the duplicate guard
  and stored as `billingPeriodKey`; read-time fallback for rows without it.
- **Test:** unit + preview integration: trailing-space and case variants → `DUPLICATE_PERIOD`.

### FIN-2.5 · BE · Monthly and quarterly fees require a billing period (F-10)
- **Change:** generate/bulk refuse `BILLING_PERIOD_REQUIRED` when any selected fee is monthly/quarterly
  and the period is blank.
- **Test:** unit + bulk worker spec.

### FIN-2.6 · FE · Structured billing-period picker
- **Change:** replace free-text billing period in the single-invoice modal and bulk wizard with a
  BS-month (monthly) / quarter / year selector that emits a canonical string (e.g. `2082-04` +
  label). Keep free text only for one-time fees.
- **Test:** vitest for the picker; Playwright mocked flow asserting the payload.

### FIN-2.7 · BE · Fee structures that were billed cannot be hard-deleted (F-10)
- **Change:** `fee-structures.service.ts:delete` refuses `FEE_STRUCTURE_IN_USE` when any invoice line
  references the id (GSI lookup) and offers deactivate instead.
- **Test:** unit + integration.

### FIN-2.8 · BE · Generation refuses inactive, superseded or other-year fee structures
- **Change:** `planInvoice` validates `isActive`, not superseded, `academicYear` matches the request
  (agreement and bulk paths too).
- **Test:** unit per refusal.

### FIN-2.9 · BE · Enrollment invoices store the academic-year label (F-10)
- **Change:** `enrollment-billing.service.ts` resolves the year label from `academicYearId`.
- **Test:** unit; a duplicate-guard test where enrollment-billed admission blocks a manual re-bill.

### FIN-2.10 · BE · Idempotency key on single invoice create
- **Change:** `POST invoices` gets `@Idempotent()` (header optional → required after FE ships).
- **Test:** interceptor spec + controller spec (double submit → one invoice).

### FIN-2.11 · FE · Send an idempotency key when creating a single invoice
- **Change:** invoice create modal uses a payload-signature key (same pattern as `record.tsx`).
- **Test:** vitest on the hook: same payload → same key; changed payload → new key.

### FIN-2.12 · BE · Invoice header totals are the sum of rounded lines
- **Why:** live preview showed `discountTotal 0.01` with line discount 0.005 and total 2,000.
- **Change:** compute header subtotal/discount/tax/grand totals as Σ of already-rounded line values.
- **Test:** unit with 0.005 discount and 13% tax lines.

### FIN-2.13 · BE · Issue never posts without a ledger entry (F-15)
- **Change:** `issueDraft` reads the account with `ConsistentRead`; if absent, creates it via
  `getOrCreate` before building the transaction; same for the cancel reversal path (`update`).
- **Test:** unit (account missing → created, ledger posted); integration first-enrollment auto-issue.

### FIN-2.14 · BE · Bulk invoice numbers use the reserved month (F-10.5)
- **Change:** `sequence.service.ts` formats reserved numbers with the `YYMM` captured at reservation;
  invoice Put adds a uniqueness sentinel `INVOICE_NUMBER#{number}` (conditional put).
- **Test:** unit with a clock crossing the month; integration of the sentinel.

### FIN-2.15 · FE · Bulk wizard shows server-computed totals (frontend F3)
- **Change:** Step 4 review calls `POST invoices/bulk-preview` (detail) for totals instead of
  `compute.ts`; delete the stale "bulk always bills full price" path.
- **Test:** vitest with a 13% tax fee: shown total = server total.

---

# Sprint 3 — Payments recorded once, dated right, shown truthfully (E3)

**Demo:** on the live internal-dev app, from a browser set to America/Chicago: the account page shows
one balance; recording a payment with a forced timeout then an edited amount is refused with a clear
message; `paidDate` in the future is refused; a retried refund posts once.

### FIN-3.1 · BE · `paidDate` is a real date, not in the future (F-06)
- **Change:** `payment.schema.ts`: `paidDate` = `dateSchema` (YYYY-MM-DD); service refuses dates after the
  school's today (tenant timezone) and older than the backdating window (D-4, default 90 days).
- **Test:** schema + service unit tests; characterization `F-06 paidDate` flips to `it`.

### FIN-3.2 · BE · Idempotent replay compares the request (F-11)
- **Change:** payment sentinel stores `requestHash` (canonical JSON of amount, gateway, targets,
  paidDate); replay with a different hash → 409 `IDEMPOTENCY_KEY_REUSED`.
- **Test:** unit + integration (same key, different amount → 409; same request → replay).

### FIN-3.3 · BE · Refunds are idempotent (F-11)
- **Change:** `createRefundSchema.idempotencyKey` (uuid, required); sentinel Put inside the refund
  transaction; replay returns the same payment state.
- **Test:** integration: two identical refund calls → one refund.

### FIN-3.4 · BE · Idempotency interceptor: body hash and release on 4xx
- **Change:** `idempotent.interceptor.ts` stores a body hash; mismatch → 409; a 4xx thrown before the
  handler commits releases the claim instead of leaving it `pending` for 24h.
- **Test:** interceptor spec cases.

### FIN-3.5 · FE · Record-payment drawer: request-signature key and truthful success panel (F-11 UI)
- **Change:** `RecordPaymentDrawer.tsx`: key cached by `JSON.stringify(dto)` (as `record.tsx`);
  success panel built from the response (amount, receipt, remaining from the returned invoice);
  surface `IDEMPOTENCY_KEY_REUSED` / server messages.
- **Test:** vitest: timeout → edit amount → resubmit uses a new key; success panel shows response amount.
  Playwright mocked test replicating the live scenario (route abort after server commit).

### FIN-3.6 · FE · Refund dialog: remaining amount, idempotency key, reasons shown (frontend F2)
- **Change:** `payments/index.tsx` `RefundPaymentDialog`: pre-fill `amount − Σ completed refunds`; explain
  why submit is disabled; send `idempotencyKey`; map `PAYMENT_REFUND_*` codes to messages; refresh
  payment on error.
- **Test:** vitest for prefill, disabled reason and error mapping.

### FIN-3.7 · FE · "Today" is the school's day, not the browser's (F-17)
- **Change:** `statement-periods.ts` `localIsoDate()` → `schoolIsoDate(timezone)` using
  `useFinanceSettings().timezone`; apply in `$studentId.tsx`, `StatementDownload.tsx`, record-payment
  date default and max, `RecordPaymentDrawer` max.
- **Test:** vitest with fake timers at 19:00 UTC in Chicago vs Kathmandu; Playwright with
  `timezoneId: 'America/Chicago'` asserting both balances match.

### FIN-3.8 · FE · Payment date input refuses future dates
- **Change:** `PaymentPanel.tsx` and drawer: max = school today; JS validation message.
- **Test:** vitest.

### FIN-3.9 · BE · School-local "today" everywhere on the server (F-07)
- **Change:** `setOpeningBalance` and `setOpeningBalanceSchema` (move the future check to the service with
  tenant timezone); overdue detection compares due dates with the tenant's today; statement
  `generatedAt` date rendered in tenant timezone.
- **Test:** characterization `F-07` flips; overdue detection unit with Kathmandu just after midnight.

### FIN-3.10 · FE · Amount in words keeps paisa (frontend F5)
- **Change:** `utils/amount-in-words.ts`: "… Rupees and Fifty Paisa Only"; Nepali equivalent.
- **Test:** update the test that pinned rounding; cases 0.40, 1,250.50, 1,00,00,000.

### FIN-3.11 · BE · Money arithmetic in whole paisa (F-05, E7)
- **Change:** `common/utils/money.ts` (`toPaisa`, `fromPaisa`, `addMoney`, `sumMoney`, `cmpMoney`); use it
  for account `balance`/`totalPaid` accumulation (`buildLedgerEntryTransactItems`,
  `buildCompositeLedgerTransactItems`), the refund ceiling, the single-invoice leftover check and the
  opening-settlement ceiling.
- **Test:** money unit tests; characterization `F-05` (both) flip to `it`.

### FIN-3.12 · BE · Every amount field accepts at most two decimals (F-06, E7)
- **Change:** `shared-types` `moneyAmount()` helper (`positive`, `max`, `multipleOf(0.01)` with a tolerant
  check) applied to payment, refund, opening-balance, discount, custom-line and fee-structure amounts;
  publish + pin bumps.
- **Test:** schema specs; characterization `F-06 amounts` flips to `it`.

### FIN-3.13 · FE · Amount inputs share one sanitiser
- **Change:** one `sanitizeAmountInput` (two decimals, no exponent) in `apps/finance/src/utils`; used by
  record page, drawer, refund dialog, invoice modal; remove the duplicate.
- **Test:** vitest.

---

# Sprint 4 — Corrections done right (E4)

**Demo:** the sample statement's case, replayed on internal-dev: a 4,000 stationery invoice paid in full,
price reduced by 1,000, refunded *with adjustment* → invoice paid at 3,000, balance unchanged; a
part-paid invoice cannot be cancelled until its payment is voided; the cancel reason appears in the
invoice history.

### FIN-4.1 · BE · Refuse cancel and write-off while money is held against the invoice (F-18)
- **Change:** `invoices.service.ts:update`: dead-status transition refused with `INVOICE_HAS_PAYMENTS`
  when `amountPaid > 0` (per D-2); message tells the operator to void or refund first.
- **Test:** unit + integration; characterization gains a passing test.

### FIN-4.2 · FE · Cancel dialog explains held payments
- **Change:** `CancelInvoiceDialog` (both copies — consolidate into one) shows amount paid and links to
  the payments; disables confirm when `amountPaid > 0`.
- **Test:** vitest.

### FIN-4.3 · BE · Cancel and write-off carry a required reason in the status history (S-06)
- **Change:** `updateInvoiceSchema` gains `reason` (required for `cancelled`/`written_off`); stored in the
  `statusHistory` entry; `notes` untouched.
- **Test:** unit; shared-types publish + pin bump.

### FIN-4.4 · FE · Cancel/write-off send `reason`, not `notes`
- **Change:** `finance-services/src/services/invoices.service.ts` cancel; invoice activity timeline shows
  the reason.
- **Test:** vitest on the service payload.

### FIN-4.5 · BE · `amountCredited` on invoices (F-01 foundation)
- **Change:** invoice entity, response schema, mapper; every `amountDue` computation becomes
  `max(0, grandTotal − amountPaid − amountCredited)` (apply, reverse, cancel reversal amount).
- **Test:** unit per computation site; reconciliation `INVOICE_IDENTITY` already expects it.

### FIN-4.6 · BE · Charge adjustment endpoint (F-01)
- **Change:** `POST …/invoices/:id/adjustments {amount, reason, idempotencyKey}`: one transaction —
  invoice `amountCredited += x` (condition: payable status, version, `amountDue ≥ x`), ledger
  `adjustment` with **negative debit**, account update. Route registered in `tenant-api-prod.json` +
  `route-map.json`, `npm run openapi:generate`. Permission `billing:manage` + staff gate.
- **Test:** unit + integration with `assertBooks`.

### FIN-4.7 · BE · Refund with charge adjustment (F-01)
- **Change:** `createRefundSchema.adjustCharge?: boolean`; when true, the refund transaction also posts
  the charge adjustment for the same amount (balance unchanged, `totalPaid` down). Allowed only on
  single-invoice payments in V1.
- **Test:** characterization `F-01` flips to `it`; integration with statement check.

### FIN-4.8 · FE · Refund dialog offers the two refund modes
- **Change:** radio: "Price reduced — lower the charge and return the difference" (adjustCharge) vs
  "Return money — the amount becomes due again"; plain-language consequence under each.
- **Test:** vitest payload per mode; Playwright mocked.

### FIN-4.9 · FE · Invoice detail shows adjustments
- **Change:** `InvoiceSummaryBand`, `InvoiceActivityTimeline` render `amountCredited` and adjustment
  entries; `packages/types` invoice type gains the field.
- **Test:** vitest.

### FIN-4.10 · BE · Re-enable credit-note apply on `amountCredited`
- **Change:** `credit-notes.service.apply` implemented on FIN-4.6's transaction (same student, payable
  invoice, `amountDue ≥ x`, note balance ≥ x); remove `CREDIT_NOTE_APPLY_DISABLED`.
- **Test:** unit + integration; reconciliation `CREDIT_NOT_REFLECTED` clean.

### FIN-4.11 · BE · Write-off allowed from part-paid invoices, for the unpaid remainder only (D-9)
- **Change:** transition table: `partially_paid → written_off` (requires reason, `billing:approve`).
  Write-off of the remainder does not conflict with FIN-4.1 (money held stays held and earned).
- **Test:** unit + integration.

---

# Sprint 5 — Opening balances (E5)

**Demo:** set a 2,000 previous balance as of 2083-07-12; collect 1,500; attempt to revise to 1,000 →
refused; revise down to 1,800 → ledger shows a negative-debit adjustment and `totalPaid` unchanged; the
statement shows the previous dues with their as-of date.

### FIN-5.1 · BE · Revision cannot go below what was collected (F-04)
- **Change:** `setOpeningBalance` refuses `OPENING_BALANCE_BELOW_SETTLED`; account Update condition
  `openingBalanceSettled <= :newAmount` (as value, not arithmetic).
- **Test:** characterization `F-04` flips; integration race with a concurrent payment.

### FIN-5.2 · BE · Downward revision posts a negative debit, not a credit (F-04)
- **Change:** revision ledger input `debit: delta` (negative allowed), `credit: 0`.
- **Test:** unit: `totalPaid` and `lastPaymentDate` untouched on a downward revision.

### FIN-5.3 · BE · Guard against stacking an opening balance on EdForge history (F-13, D-10)
- **Change:** refuse (or require `confirmExistingHistory: true`, per D-10) when the account already has
  issued invoices with `issuedDate < asOf` or any payment.
- **Test:** unit; characterization policy test updated.

### FIN-5.4 · BE · Ledger entries carry an effective date
- **Change:** ledger entity gains optional `effectiveDate`; opening balance sets it to `asOf`; statement
  line exposes it.
- **Test:** unit; statements spec.

### FIN-5.5 · FE · Opening-balance editor: confirmations and stable key
- **Change:** academics `EditStudentModal.tsx`: shows existing history warning (FIN-5.3), uses a stable
  idempotency key per edit, `asOf` default = school today.
- **Test:** vitest.

### FIN-5.6 · BE · Data check of past revisions
- **Change:** reconciliation check `OPENING_REVISION_AS_CREDIT` flags revision entries posted as credits.
- **Validation:** run on internal-dev (one revision exists) and record the disposition.

---

# Sprint 6 — Audit trail and segregation of duties (E6)

**Demo:** after a payment, void, refund, cancel and write-off on internal-dev, `GET …/finance/audit`
for the invoice lists each action with actor and reason; a refund above the threshold without another
user's approval is refused.

### FIN-6.1 · BE · Audit rows for money movements, written in the same transaction (S-04)
- **Change:** `finance-audit.service.buildAuditPut(eventType, …)`; added to the TransactWrite of
  payment record (single, multi), void, refund, issue, cancel, write-off, adjustment, opening balance
  (replaces the best-effort emit), credit-note apply. Event carries actor, reason, amounts, references.
- **Test:** unit per flow asserting the audit Put is in the transaction items; integration asserting
  one audit row per ledger-changing operation.

### FIN-6.2 · BE · Audit rows for refund-request, credit-note, fee-structure and discount-rule changes
- **Change:** replace `AuditLoggerService` CloudWatch-only calls with durable audit rows.
- **Test:** unit.

### FIN-6.3 · BE · Audit query endpoint by entity
- **Change:** `GET /finance/schools/:schoolId/audit?entityType=&entityId=` (staff-only, paginated);
  route files + openapi generate.
- **Test:** controller + service spec.

### FIN-6.4 · FE · Activity panel on invoice and receipt pages
- **Change:** invoice detail / receipt detail show the audit trail (who, what, when, why).
- **Test:** vitest with MSW.

### FIN-6.5 · BE · Refund requires an approved request by another user above a threshold (S-05)
- **Change:** `refund()` takes `refundRequestId` when `amount > settings.refundApprovalThreshold`
  (tenant setting, default 0 = always); request must be `approved`, same payment, amount ≥ refund,
  `approvedBy ≠ context.userId`, `approvedBy ≠ requestedBy`; on success the request is completed in
  the same transaction.
- **Test:** unit + integration: self-approved → 403; approved by other → refund + request completed.

### FIN-6.6 · BE · Approval cannot be given by the requester (S-05)
- **Change:** `refunds.service.approve` refuses `SELF_APPROVAL`.
- **Test:** unit.

### FIN-6.7 · FE · Refund flow through request → approve
- **Change:** refund dialog creates a request when above threshold; an "Approvals" list for users with
  `billing:approve`; refund executes from the approved request.
- **Test:** vitest + Playwright mocked.

### FIN-6.8 · BE · Finance log retention per D-12
- **Change:** `lambda-service.ts` log retention for finance functions; document in runbook.
- **Validation:** `cdk diff` shows retention change only.

---

# Sprint 7 — Statements and screens tell one story (E8, part of E7)

**Demo:** the 1–11 Nov sample statement regenerated: gross receipts, voids, refunds, write-offs and
adjustments are separate lines; previous dues are labelled with their as-of date; dates follow the
tenant format; the payments page tiles match server totals.

### FIN-7.1 · BE · Statement totals broken out (F-12)
- **Change:** `AccountStatement` gains `grossCharges`, `adjustments`, `writeOffs`, `grossReceipts`,
  `voids`, `refunds` (sum to the existing period totals); computed in `statements.service.ts` by entry type.
- **Test:** statements spec: totals tie to existing figures; property test over random entries.

### FIN-7.2 · BE · Statement PDF: totals, labels and effective dates (F-12)
- **Change:** `pdf-renderer` `StatementPdf.tsx` + `i18n/{en,ne}/statement.json`: breakdown rows; "Balance
  brought forward"; "Previous dues not yet paid" (instead of "Carried forward from prior records");
  negative closing printed as "Credit"; effective date under opening-balance lines; statement date in
  tenant timezone. Publish pdf-renderer; bump consumers.
- **Test:** pdf-renderer spec snapshots (EN, NE); render canary.

### FIN-7.3 · FE · Ledger panel uses the same breakdown and wording
- **Change:** `ledger-rows.ts`/`AccountLedger.tsx` consume the new totals instead of re-summing.
- **Test:** vitest.

### FIN-7.4 · FE · Finance dates follow the tenant date format
- **Change:** `utils/format-date.ts` used everywhere in the finance app with `useFinanceSettings().dateFormat`;
  replace `toLocaleDateString()` calls (MM/DD/YYYY seen live).
- **Test:** vitest per format.

### FIN-7.5 · FE · Payments page tiles come from the server (F-14)
- **Change:** tiles use a server summary (new `GET payments/summary` or dashboard figures) instead of the
  loaded page; "Cancelled" counts voided payments.
- **Test:** vitest with MSW.

### FIN-7.6 · BE · Payments summary endpoint
- **Change:** `GET …/payments/summary?from=&to=` (completed, voided, refunded counts and amounts) with an
  exhaustive, paginated read; route files.
- **Test:** service spec.

### FIN-7.7 · BE · Dashboard: label and flag truncation (F-14)
- **Change:** dashboard response gains `truncated` and `outstandingSource: 'invoices'`; labels in FE
  distinguish "Invoiced outstanding" vs "Account balances (incl. previous dues)".
- **Test:** service spec; FE vitest.

### FIN-7.8 · FE · Finance types from shared-types (contract drift)
- **Change:** `packages/types/src/billing.ts` ledger/statement/payment types re-exported from
  `@aibrains/shared-types` (adds `opening_balance`); bump the pinned version.
- **Test:** `pnpm turbo typecheck`.

---

# Sprint 8 — Operations and data hygiene (E9)

**Demo:** the scheduled reconciliation runs on internal-dev and its metric shows 0 after remediation; a
seeded violation in a non-prod table raises the alarm; scheduled-job failures appear as metrics.

### FIN-8.1 · BE · Remediate the 9 legacy reconciliation violations
- **Change:** `scripts/operations/finance-remediate-cancelled-invoices.ts` (dry-run default, idempotent,
  only rows the reconciliation reports): post missing reversals / compensations, zero stale `amountDue`.
- **Validation:** dry-run output on internal-dev reviewed; apply; reconciliation shows 0. Pilot tenant
  requires owner decision.

### FIN-8.2 · BE · Scheduled read-only reconciliation with a metric and alarm
- **Change:** a scheduled Lambda (or the existing scheduled entry) runs `reconcile()` per tenant daily,
  publishes `FinanceReconciliationViolations` per check; CloudWatch alarm > 0 to the ops topic.
- **Validation:** cdk diff; seeded violation in a test table triggers the alarm.

### FIN-8.3 · BE · Scheduled finance jobs report failure
- **Change:** overdue detection, payment sweep and billing reconciliation stop swallowing errors (return
  `ran: false` + metric); remove the misleading "billing reconciliation" name or merge with FIN-8.2.
- **Test:** unit per job.

### FIN-8.4 · BE · Register finance domain events
- **Change:** add `InvoiceGenerated`, `InvoiceStatusChanged`, `PaymentCompleted`, `RefundProcessed`,
  `FeeStructureCreated` schemas to `EVENT_REGISTRY` (live logs: ~800 "unregistered eventType" warnings
  a week for one tenant).
- **Test:** registry spec; logs show no warning after deploy.

### FIN-8.5 · BE · Data hygiene for invalid `paidAt` and cross-school accounts
- **Change:** reconciliation check `PAID_AT_INVALID` (not ISO date/time); remediation script normalises
  or flags; disposition list for the 3 cross-school accounts (FIN-1.9).
- **Validation:** internal-dev run (2 known AUDIT rows).

### FIN-8.6 · BE · Online payments stay off until the gateway epic
- **Change:** test asserting the adapter registry has no registered adapters and the sweep schedule is
  disabled in `finance-schedules.ts`; `initiatePayment` returns `GATEWAY_NOT_ENABLED`.
- **Test:** the spec (fails if someone re-enables without the gateway epic).

### FIN-8.7 · BE · Draft invoice hygiene
- **Change:** report of drafts older than N days per school (1,281 of 1,667 invoices on internal-dev are
  drafts); bulk-cancel-drafts guidance in the runbook; numbering gaps documented (D-6).
- **Validation:** report output on internal-dev.

---

# Sprint 9 — Production gate (E10)

**Demo:** a recorded full-term rehearsal on internal-dev with reconciliation 0 and an accountant's
sign-off.

### FIN-9.1 · BE · Full-term rehearsal script
- **Change:** `scripts/smoke-tests/finance-term-rehearsal.ts` (tag-gated to internal-dev): fees → bulk
  bill → collect (cash, cheque, family) → adjust → refund (both modes) → void → write-off → opening
  balance → statements; asserts `reconcile()` = 0 after every step.
- **Validation:** run log summary in `docs/deploys/INDEX.md` (sanitised).

### FIN-9.2 · BE · Security verification on non-prod
- **Change:** script that, with a test user token, attempts self attribute update, cross-tenant read,
  parent write routes; all must be refused.
- **Validation:** output attached to the gate PR.

### FIN-9.3 · BE · Accountant review of statements
- **Validation:** a school accountant reconciles three rehearsal statements against an independent
  spreadsheet; findings filed as issues; sign-off recorded.

### FIN-9.4 · BE · Runbook and go/no-go checklist
- **Change:** update `docs/operations/finance-previous-dues-runbook.md` and add
  `docs/operations/finance-go-live-checklist.md` (every item of audit §13 with evidence links).
- **Validation:** owner sign-off.

---

# Later (roadmap, not scheduled)

| Item | Notes from today's code |
|---|---|
| Credit on account / advance payments (D-1) | Unlocks cancel of paid invoices and overpayment |
| Online gateways | Before enabling: sweep must complete transactionally (audit F-02); Khalti `pidx` bound to the session; refunds through the gateway; Parent pay permission |
| Chart of accounts, GL export | Ledger entry types already map to journals (audit §4.5) |
| Cheque clearing / dishonour (D-5) | Today: record as completed, void on bounce |
| Period close (D-4) | Lock posted months |
| Withdrawal / transfer billing (D-7) | Today only drafts are cancelled |
| Late fees, recurring billing, VAT numbering (D-6, D-8) | Recurring billing is log-only today |
| Integer-paisa storage | FIN-7.x rounds at every accumulation; storage migration later |
| Ledger hash chain (tamper evidence) | After FIN-6.1 |
