# EdForge Finance — Production Readiness Plan

**Evidence:** [EDFORGE_FINANCE_MODULE_AUDIT.md](EDFORGE_FINANCE_MODULE_AUDIT.md). Round 1 covered code and a
local DynamoDB; round 2 used the live internal-dev tenant. Finding IDs (F-xx, S-xx, D-x, U-x, T-01) and
"§" references point into that report.

**Goal:** make what EdForge Finance does **today** safe for a real school's money, together with the
cheap course corrections, before any school uses it in production. This plan corrects and hardens; it
does not build new product areas.

**Revision 2.** Rewritten after an independent review (summary at the end).

---

## Rules that apply to every task

1. **Environments.** The internal-dev tenant (`dev-pabson-primary`) runs on the **production** stack:
   same AWS account, table and API as the pilot school (audit §14).
   - A sprint demo runs **locally** first: DynamoDB Local, the integration suites, and the frontend
     against mocks or the local API.
   - It moves to the internal-dev tenant only after the CLAUDE.md human gate.
   - Every internal-dev write runs behind the tenant-tag guard (refuse unless `tenantTag = internal-dev`)
     and needs an owner approval recorded on the PR.
   - Whether to restore a separate non-prod stack is decision D-13 (FIN-0.1).
2. **Contract rollout: the frontend ships first.**
   - A field that becomes required is introduced in three steps: BE accepts it as optional → FE sends
     it and is deployed → BE makes it required, once logs show zero requests without it for 7 days.
   - Zod `z.object` drops unknown keys, so the FE can always send a new field early.
   - Tighter validation (two decimals, discount caps) ships only after the FE sanitiser (FIN-2.0) is
     deployed.
3. **Shared packages.**
   - A schema change consumed only by services needs **no publish**: function bundles resolve the
     workspace (CLAUDE.md).
   - When a frontend consumes it: BE PR (schema + version bump) → merge → `npm publish` → separate FE PR
     to bump the pin and run `pnpm turbo typecheck`.
   - The FE finance app pins `@aibrains/shared-types ^0.86.0`; bumping that is its own task (FIN-8.11).
4. **New routes.**
   - Update the controller, `server/lib/tenant-api-prod.json` and `server/lib/route-map.json`, then run
     `npm run openapi:generate`; `openapi:check` and `lint:routes` must be green.
   - Deploy `tenant-template-stack-basic` (handler) **before** `shared-infra-stack` (route).
   - Validation: the route answers 401/403, never "Missing Authentication Token".
5. **Module wiring.** Any new provider or guard is added to `finance/src/__tests__/module-wiring.spec.ts`
   in the same PR.
6. **Tests.**
   - Unit specs use mocked DynamoDB. Any change to a DynamoDB expression or to a multi-step money flow
     also needs an integration test against DynamoDB Local that calls `assertBooks()` (FIN-0.4) after
     every step.
   - When a task fixes an `it.failing` case in `test/integration/finance-audit-characterization.integration.spec.ts`,
     it flips that case to `it` in the same PR.
   - FE gates: `pnpm turbo typecheck && pnpm turbo lint && pnpm vitest run`, plus one Playwright
     mocked spec per fixed flow.
7. **Data.**
   - A new field ships with a read default.
   - A backfill is its own task: dry-run by default, idempotent, paired with a reconciliation check.
   - Ledger rows are never edited. Corrections are compensating entries.
8. **Kill switches.**
   - Flags: `AUTH_CLAIM_CHECK` (off | warn | enforce), `FINANCE_CHARGE_ADJUSTMENTS_ENABLED`,
     `REFUND_APPROVAL_ENABLED` (per tenant), and the idempotency-required toggles.
   - Each is documented in the runbook with its flip steps.
9. **Observability.** Every new domain error code increments an EMF metric through FIN-0.10. Every sprint
   ends with a post-deploy monitor window.
10. **Rollback.** Every task names one: revert + redeploy stack X, flag off, or a compensating script.
11. **Evidence hygiene.** Only sanitised summaries are committed; run `npm run lint:deploy-evidence`.

### Ticket fields

`Finding` · `Decision` · `Depends on` · `Files` · `Change` · `Contract / deploy` · `Acceptance`
(Given/When/Then) · `Tests` · `Rollback`. Omitted fields mean "none".

---

## Epics

| Epic | Name | Outcome | Findings |
|---|---|---|---|
| EH | Identity hotfix | Users cannot change their own tenant or role | S-01 |
| E0 | Decisions & safety net | Decisions written; finance tests and real-DynamoDB tests gate every PR; the pilot's exposure is measured | D-1…D-13, T-01, §9.3 |
| E1 | Access control & school isolation | Only finance staff can see or change school money; no cross-school billing | S-02, S-03, U-6, F-19 |
| E2 | Billing correctness | No path creates a wrong, negative or duplicate charge; part-paid invoices cannot be silently cancelled | F-08, F-09, F-10, F-15, F-18, #505 |
| E3 | Payment integrity | A payment or refund is recorded once, with a valid date, and the cashier sees the truth | F-06, F-11, F-17, F-07 |
| E4 | Audit trail | Every money movement has a durable, attributable audit row | S-04 |
| E5 | Corrections | Refunds, cancellations and fee reductions leave the books economically right | F-01, S-06 |
| E6 | Opening balances | Pre-EdForge dues are entered once, revised safely and shown with their real date | F-04, F-13 |
| E7 | Controls | A refund above the threshold needs a second person | S-05 |
| E8 | Money precision & contracts | Exact to the paisa end to end; FE and BE share one contract | F-05, F-06 |
| E9 | Statements & screens | Documents and screens agree and are not misread | F-12, F-14, §14.3 UI |
| E10 | Operations & data hygiene | Defects are detected automatically; legacy data is clean | F-16, §14.1, #469, #507 |
| E11 | Production gate | Evidence the module is ready | §13 |

## Sprint order

```
SH Hotfix ─> S0 Safety net ─> S1 Access ─> S2 Billing ─> S3 Payments ─> S4 Audit trail ─> S5 Corrections
                                                                         └────────────> S6 Opening balances
S5 + S6 ─> S7 Controls ─> S8 Statements & screens ─> S9 Operations ─> S10 Gate
```

The audit trail (S4) lands **before** the new correction flows (S5), so they ship with audit rows from
day one. Within a sprint, the `Depends on` lines are authoritative.

---

# Sprint H — Identity hotfix (EH)

**Demo:** a test user's attempt to change their own `custom:userRole` is refused. The forensic report
shows a sanitised count of mismatched users across the pool.

### FIN-H.1 · BE · Remove authorization claims from the app client's writable attributes
- **Finding:** S-01 (Critical). **Depends on:** none.
- **Files:** `server/lib/tenant-template/identity-provider.ts:200-202` (`writeAttributes`); readers `:207-209`.
- **Change:**
  - `writeAttributes` keeps standard attributes only. `tenantId`, `userRole`, `apiKey`, `tenantTier`
    and `tenantName` stay readable.
  - Custom-attribute mutability cannot change on an existing pool (`:85-100`); the client's write list
    can, and it also governs SignUp, which is enabled under federation (`:63`).
  - List in the PR every legitimate writer of these attributes and confirm each uses an Admin API
    (identity `users.service.ts`, tenant provisioner).
- **Contract / deploy:** `cdk diff tenant-template-stack-basic` must show only the client change. Deploy
  `tenant-template-stack-basic`.
- **Acceptance:** Given a signed-in user, when they call `UpdateUserAttributes` for `custom:userRole`,
  then Cognito returns `NotAuthorizedException`. Admin user creation and role changes still work.
- **Tests:** CDK assertion test on the client's write attributes; a manual check by a test user,
  sanitised.
- **Rollback:** revert + redeploy (this re-opens the hole, so only on a broken admin path).

### FIN-H.2 · BE · Forensic check of the deployed user pool (read-only)
- **Finding:** S-01. **Depends on:** none (run before and after FIN-H.1).
- **Files:** new `scripts/operations/identity-claims-forensics.ts`.
- **Change:**
  - List users. Compare `custom:tenantId` with group membership (group name = tenant id:
    `provisioner.ts:118,182`).
  - Compare `custom:userRole` with the identity role rows.
  - Pull CloudTrail `UpdateUserAttributes` events made with user (non-admin) credentials.
  - Output counts only; raw output goes to a private path.
- **Acceptance:** a sanitised count is recorded on the PR. If any mismatch or self-update is found,
  start incident response before anything else in this plan.
- **Tests:** unit tests of the comparison over fixture users.
- **Rollback:** n/a (read-only).

---

# Sprint 0 — Decisions and a safety net (E0)

**Demo:** a PR to `edforge` shows required checks `finance-unit`, `finance-integration` and
`finance-characterization`; the characterization run lists exactly the known `it.failing` findings.
The decision record is merged and the pilot impact report is reviewed.

### FIN-0.1 · BE · Record the policy decisions this plan depends on
- **Finding:** audit §12. **Depends on:** none.
- **Files:** `docs/finance/decisions/finance-policy-v1.md`.
- **Change:** answers for V1 —
  - **D-2:** cancelling a paid or part-paid invoice.
  - **D-3:** the two refund modes.
  - **D-4:** posting vs effective date, and the backdating window (tenant setting, default off).
  - **D-9:** write-off of the unpaid remainder of a part-paid invoice; who may approve.
  - **D-10:** when an opening balance may be set.
  - **D-11:** statement detail shown to parents.
  - **D-12:** audit retention and immutability.
  - **D-13:** whether to restore a separate non-prod stack.
  - **Finance-staff roles:** the allowlist for FIN-1.1.
  - **Refund approval:** threshold policy and default.
  - **Credit-note apply:** re-enable now or later (owner decision of 2026-11-10).
  - **D-1, D-5, D-6, D-7, D-8:** recorded as "Later", with today's behaviour.
- **Acceptance:** owner approves the PR. Every later task cites the decision it implements.
- **Rollback:** n/a.

### FIN-0.2 · BE · Fix the finance integration suites' stale identity stubs
- **Finding:** T-01 (19/19 failing). **Depends on:** none.
- **Files:** `test/integration/finance-opening-balance-payment.integration.spec.ts`,
  `finance-family-payment.integration.spec.ts`, new `test/integration/finance-stubs.ts`.
- **Change:** a shared identity stub that includes `getTenantTimezone` and every other method the
  services now call.
- **Acceptance:** both suites are green against DynamoDB Local.
- **Tests:** the suites themselves.

### FIN-0.3 · BE · CI job: finance unit tests on every PR
- **Finding:** T-01. **Depends on:** none.
- **Files:** `.github/workflows/finance-tests.yml`.
- **Change:**
  - `npm ci`, then `cd packages/shared-types && npm run build` (jest resolves `dist`; see
    `abac-conformance.yml`), then `cd server/application && npx jest microservices/finance --ci`.
  - Path filters: `server/application/**`, `packages/shared-types/**`.
- **Acceptance:** the job runs on a draft PR and is marked a required check.
- **Rollback:** disable the workflow.

### FIN-0.4 · BE · `assertBooks()` invariant helper
- **Finding:** §9.3, §13 invariants 1–6. **Depends on:** FIN-0.2.
- **Files:** `test/integration/finance-books.ts`; adopted in `finance-audit-characterization.integration.spec.ts`.
- **Change:** reads raw rows and asserts, in integer paisa:
  - Σ ledger = `balance`.
  - `balance` = Σ `amountDue` of live posted invoices + opening remaining.
  - `0 ≤ openingBalanceSettled ≤ openingBalance`.
  - `totalPaid` = Σ ledger credits.
- **Acceptance:** helper tests pass for one healthy fixture and fail with a named invariant for each
  broken one.
- **Tests:** `finance-books.spec.ts`.

### FIN-0.5 · BE · CI job: integration and characterization suites on DynamoDB Local
- **Finding:** T-01. **Depends on:** FIN-0.2, FIN-0.3.
- **Files:** `.github/workflows/finance-tests.yml`; `server/application/package.json` (`test:integration`
  points at the missing `jest.integration.config.js`; point it at `test/integration/jest.config.js`).
- **Change:**
  - Java 21; download DynamoDB Local (pinned version + sha256); start it in-memory on :8000.
  - `NODE_OPTIONS=--experimental-vm-modules LOCALSTACK_ENDPOINT=http://localhost:8000 npx jest --config test/integration/jest.config.js finance-`.
- **Acceptance:** the job is green on `main`. A scratch branch with arithmetic in a
  `ConditionExpression` fails it.
- **Rollback:** disable the job.

### FIN-0.6 · BE · Direct spec for `inWriteOrder`
- **Finding:** F-03 regression guard. **Depends on:** none.
- **Files:** `common/utils/ledger-order.util.spec.ts`.
- **Change:** cases: same millisecond with and without `seq`; a void on a written-off invoice (negative
  credit + negative debit); a page that opens mid-group; mixed `seq` and legacy entries in one day.
- **Acceptance:** all cases ordered as written.

### FIN-0.7 · BE · Random-sequence books-invariant test
- **Finding:** §9.3 #3. **Depends on:** FIN-0.4, FIN-0.5.
- **Files:** `test/integration/finance-books-property.integration.spec.ts`.
- **Change:** a seeded generator of issue / pay / part-pay / void / refund / cancel / write-off /
  opening set and revise, with `assertBooks` after every step. The seed is printed on failure.
- **Acceptance:** 200 sequences pass. Known failures (F-04, F-05) are excluded with a reference to
  their tasks until fixed.

### FIN-0.8 · BE · `money.ts`: arithmetic in whole paisa
- **Finding:** F-05. **Depends on:** none.
- **Files:** `common/utils/money.ts` + spec.
- **Change:** `toPaisa`, `fromPaisa`, `addMoney`, `subMoney`, `sumMoney`, `cmpMoney`, `round2`
  (half-away-from-zero), `isWholePaisa`.
- **Acceptance:** 0.1 + 0.2 − 0.3 = 0 exactly; 50.10 + 50.20 = 100.30; and property tests against
  integer arithmetic.

### FIN-0.9 · BE · Pilot impact report (read-only)
- **Finding:** reviewer gap (pilot data exposure). **Depends on:** FIN-0.1.
- **Files:** `scripts/operations/finance-impact-report.ts`.
- **Change:** for one tenant, read-only counts and row lists per finding:
  - F-01: refunds that re-opened a receivable.
  - F-04: opening-balance revisions posted as credits.
  - F-06: non-ISO or future `paidAt`.
  - F-09: enrollment invoices with a `sibling_discount:*` reason on pro-rate-enabled fees.
  - F-18: cancelled invoices with `amountPaid > 0`.
  - F-19: students with accounts at more than one school.
  - Sub-paisa stored amounts.
- **Acceptance:** run on the pilot tenant with owner approval; a sanitised count per finding and an
  owner disposition per row are recorded.
- **Tests:** unit tests of each detector over fixtures.
- **Rollback:** n/a.

### FIN-0.10 · BE · Metric per finance domain error code
- **Finding:** observability. **Depends on:** none.
- **Files:** `common/errors/finance-errors.ts`, the global exception filter, `finance-metrics.service.ts`.
- **Change:** every `BadRequestException` / `ConflictException` carrying a `FinanceErrors` code emits an
  EMF metric `FinanceDomainError{code}`.
- **Acceptance:** a unit test shows that throwing a coded error emits one metric line.
- **Rollback:** revert.

---

# Sprint 1 — Access control and school isolation (E1)

**Demo (local, then internal-dev after the gate):**
- A Parent and a Staff user get 403 creating a discount rule or listing all accounts; an Accountant
  succeeds.
- A preview for another school's student is refused.
- The authz-coverage report shows the role column for every finance route.

### FIN-1.0 · BE · Spike: how multi-role users pass finance checks
- **Finding:** U-6. **Depends on:** none.
- **Files:** `invoices.controller.ts:133-145` (`assertStaff` reads one `role`); identity
  `roles.service.ts:593-600` (permissions take the union of `roles[]`).
- **Change:** an executed test with a Teacher+Parent user and a Parent-only user against the current
  guards; write up the result.
- **Acceptance:** the write-up is on the PR and the FIN-1.1 role allowlist is confirmed.

### FIN-1.1 · BE · `FinanceStaffGuard`: allowlist, not denylist
- **Finding:** S-02, S-03, U-6. **Decision:** finance-staff roles (FIN-0.1).
  **Depends on:** FIN-0.1, FIN-1.0.
- **Files:** new `common/guards/finance-staff.guard.ts`; replaces `assertStaff` in
  `invoices.controller.ts`; `module-wiring.spec.ts`.
- **Change:** allow TenantAdmin, or a user whose `roles[]` at the URL school includes an allowlisted
  role (e.g. Accountant, Principal, VicePrincipal). Deny everyone else, including users with no role
  at that school. 403 `FINANCE_STAFF_REQUIRED`.
- **Acceptance:** per role, Given a user with that role at the school, When they call a guarded route,
  Then they get 2xx or 403 as the allowlist says. A Teacher+Parent user is denied.
- **Tests:** guard spec; invoice controller specs unchanged in outcome for staff.
- **Rollback:** revert.

### FIN-1.2 · BE · Guard the write routes parents can reach today
- **Finding:** S-02. **Depends on:** FIN-1.1.
- **Files:** `discount-rules.controller.ts:22-33`, `fee-structures.controller.ts:22-33`,
  `credit-notes.controller.ts:22-33`, `refunds.controller.ts:21-32` (POST/PATCH/DELETE).
- **Acceptance:** Parent → 403 on each; Accountant → 2xx.
- **Tests:** a controller spec per route.

### FIN-1.3 · BE · Guard school-wide finance reads
- **Finding:** S-03. **Depends on:** FIN-1.1.
- **Files:** `student-accounts.controller.ts:35-80` (list, summary), `invoices.controller.ts:683-699`
  (export), `dashboard.controller.ts:20-41`, credit-notes and refunds list routes.
- **Change:** payments list and export are already gated (`payments.controller.ts:147-154,189-194`);
  leave them. Per-student statement and ledger keep their ownership check.
- **Acceptance:** Parent, Student and Staff → 403; Accountant → 200; a Parent still reads their own
  child's statement.
- **Tests:** a controller spec per route.

### FIN-1.4 · BE · Gate the tenant-wide finance audit export
- **Finding:** S-03. **Depends on:** FIN-1.1.
- **Files:** `audit/audit.controller.ts:39-66` (no `schoolIdParam`, so it is tenant-wide).
- **Change:** TenantAdmin, or an allowlisted role at the requested school only.
- **Acceptance:** Parent → 403; TenantAdmin → 200.
- **Tests:** controller spec.

### FIN-1.5 · BE · Extend authz-coverage with expected outcomes per role
- **Finding:** S-02/S-03 regression guard. **Depends on:** FIN-1.2, FIN-1.3, FIN-1.4.
- **Files:** `scripts/audit/authz-coverage.ts`, `.github/workflows/authz-coverage.yml`.
- **Change:** a role column (allow/deny per role) for every finance route; a new route without an entry
  fails CI.
- **Acceptance:** the workflow fails on a scratch route with no entry.

### FIN-1.6 · BE · JWT tenant-claim check, phase 1 (warn)
- **Finding:** S-01 defence in depth. **Depends on:** FIN-H.1.
- **Files:** `libs/auth/src/jwt.strategy.ts`.
- **Change:** when `AUTH_CLAIM_CHECK=warn`, log and count a token whose `cognito:groups` does not contain
  `custom:tenantId`. There is no admin group, so role is not checked here.
- **Acceptance:** a consistent token passes silently; a mismatched or group-less token logs one warning
  with the metric `AuthClaimMismatch`.
- **Tests:** strategy unit tests (consistent, mismatched tenant, no groups).
- **Rollback:** flag `off`.

### FIN-1.7 · BE · Backfill tenant-group membership
- **Finding:** S-01. **Depends on:** FIN-H.2, FIN-1.6.
- **Files:** `scripts/operations/identity-backfill-tenant-groups.ts`.
- **Change:** for users missing their tenant group, `AdminAddUserToGroup`. Dry-run by default; local
  user list first, the production pool only after the gate with owner approval.
- **Acceptance:** after `--apply`, the FIN-H.2 report shows zero users outside their tenant group, and
  the `AuthClaimMismatch` metric is 0 for 7 days.
- **Rollback:** `--undo` removes only the memberships this run added (it logs them).

### FIN-1.8 · BE · JWT tenant-claim check, phase 2 (enforce)
- **Finding:** S-01. **Depends on:** FIN-1.7.
- **Change:** `AUTH_CLAIM_CHECK=enforce` returns 401 on a mismatch.
- **Acceptance:** a mismatched token gets 401; a normal login works.
- **Rollback:** flag `warn`.

### FIN-1.9 · BE · Remove `billing:create` from the default Parent role
- **Finding:** S-02. **Depends on:** FIN-1.10 deployed.
- **Files:** `identity/src/common/entities/role-assignment.entity.ts:250-251`.
- **Change:** defaults are resolved at runtime (`roles.service.ts:593-597`), so no migration is needed.
  Add a check for `permissionOverrides` rows that grant `billing:create` to a Parent.
- **Acceptance:** a Parent has `billing:view` only; the check reports 0 overrides.
- **Tests:** identity unit test of the defaults.

### FIN-1.10 · FE · Parent portal no longer depends on `billing:create`
- **Finding:** S-02. **Depends on:** none.
- **Files:** `apps/shell/src/pages/parent-portal/FeePaymentPage.tsx:22` and its pay action.
- **Change:** the dormant Pay action is hidden (no gateway, FIN-9.8); viewing invoices needs only
  `billing:view`.
- **Acceptance:** with a Parent seeded session, the fee page renders with no Pay button and no
  permission errors.
- **Tests:** vitest + the Parent row of `rbac-sidebar.spec.ts`.

### FIN-1.11 · FE · No finance admin surface for Parent, Student or Staff
- **Finding:** S-03. **Depends on:** FIN-1.1 decision.
- **Files:** `packages/abac/src/permissions.ts`, `apps/shell/src/router.tsx` finance module gate.
- **Acceptance:** each role sees exactly the modules the allowlist permits.
- **Tests:** `e2e/tests/shell/rbac-sidebar.spec.ts` finance rows.

### FIN-1.12 · BE · Refuse another school's student: single invoice and preview
- **Finding:** F-19. **Depends on:** none.
- **Files:** `invoices.service.ts` (`generate`, `previewInvoice` / `planInvoice` student lookup).
- **Change:** after `getStudentInfo`, if the returned `schoolId` differs from the URL school, return 404
  `STUDENT_NOT_IN_SCHOOL` (a preview blocker).
- **Acceptance:** Given a student of school Y, When school X previews an invoice for them, Then
  `STUDENT_NOT_IN_SCHOOL`.
- **Tests:** unit + integration preview.

### FIN-1.13 · BE · Refuse another school's student: bulk generation
- **Finding:** F-19. **Depends on:** FIN-1.12.
- **Files:** `resolveBulkStudent`, `bulk-invoice-generate.worker.ts`.
- **Change:** the student is skipped with reason `student_not_in_school` in the job result.
- **Tests:** worker spec.

### FIN-1.14 · BE · Refuse another school's student: enrollment webhook and credit notes
- **Finding:** F-19. **Depends on:** FIN-1.12.
- **Files:** `webhooks/enrollment-billing.service.ts`, `credit-notes.service.ts:create`.
- **Tests:** a unit test for each.

### FIN-1.15 · BE · Academics honours `schoolId` on student lookup
- **Finding:** F-19 root cause. **Depends on:** FIN-1.12–1.14 deployed (finance no longer relies on it).
- **Files:** academics `students` controller and service `GET :id`.
- **Change:** list every caller first. A mismatched `schoolId` returns 404, except where the student
  transferred from that school: the old school's statements and receipts must still resolve.
- **Acceptance:** cross-school → 404; a transferred student's old-school statement still renders.
- **Tests:** academics spec, including the transfer case.

### FIN-1.16 · BE · Reconciliation check `ACCOUNT_SCHOOL_MISMATCH`
- **Finding:** F-19 (3 accounts on internal-dev). **Depends on:** none.
- **Files:** `scripts/operations/finance-balance-reconciliation.ts` + spec.
- **Change:** flags a student with billing accounts at more than one school, and an account whose school
  differs from the academics snapshot passed in.
- **Acceptance:** the internal-dev run reports exactly the 3 known accounts; a disposition is recorded
  in FIN-9.7.

---

# Sprint 2 — Billing correctness (E2)

**Demo (local, then internal-dev):** the invoice preview refuses:
- a discount larger than the fee;
- a trailing-space duplicate of an already-billed period;
- a monthly fee with no period;
- a deleted-and-recreated fee billed twice.

Also: cancelling a part-paid invoice is refused with guidance, and the bulk wizard's total equals what
is invoiced for a 13% taxed fee.

### FIN-2.0 · FE · One amount sanitiser for every amount input
- **Finding:** F-05/F-06 (prerequisite for the tighter BE validation). **Depends on:** none.
- **Files:** `apps/finance/src/utils/amount.ts` (new); used by `routes/billing/payments/record.tsx`,
  `RecordPaymentDrawer.tsx`, `RefundPaymentDialog` (`routes/billing/payments/index.tsx`), and the
  invoice modal in `routes/billing/invoices/index.tsx`. The duplicate is removed.
- **Change:** two decimals, no exponent, no negatives; computed amounts (refund prefill, allocation) are
  rounded in paisa.
- **Tests:** vitest table.

### FIN-2.1 · BE · Manual discount cannot exceed the line subtotal
- **Finding:** F-08 (live preview: −3,000). **Depends on:** FIN-2.0 deployed.
- **Files:** `invoices.service.ts:1832-1866` (`buildInvoiceLines`).
- **Change:** 400 `DISCOUNT_EXCEEDS_LINE` when `discount > amount × quantity` (a preview blocker).
- **Contract / deploy:** service-only, no publish. Deploy `tenant-template-stack-basic`.
- **Acceptance:** fee 2,000 with discount 5,000 → `DISCOUNT_EXCEEDS_LINE`, nothing written; discount
  exactly 2,000 → line total 0, allowed.
- **Tests:** unit + integration preview.
- **Rollback:** revert.

### FIN-2.2 · BE · No negative line or total is saved or issued
- **Finding:** F-08 defence. **Depends on:** FIN-2.1.
- **Files:** the `generate` save paths, `issueDraft` (`invoices.service.ts:3425`).
- **Change:** 400 `INVOICE_TOTAL_NEGATIVE`.
- **Tests:** unit on generate and issue.

### FIN-2.3 · BE · Pro-rating applies on every generation path
- **Finding:** #505 (links). **Depends on:** none.
- **Files:** extract the primitive from `enrollment-billing.service.ts:138-170` into
  `common/services/pro-rate.service.ts`; call it from `planInvoice` (manual, preview, bulk).
- **Change:** a fee with `proRateOnMidTermEntry`, for a student enrolled after term start, is pro-rated
  on any path.
- **Acceptance:** #505's table (MIDTERM student, 2,800 tuition, enrolled 2026-08-20) bills the
  pro-rated amount on the manual path.
- **Tests:** unit for each path.

### FIN-2.4 · BE · Pro-rating and rule discounts combine
- **Finding:** F-09. **Depends on:** FIN-2.3.
- **Files:** `invoices.service.ts:1355-1385` (`applySiblingRuleDiscounts` overwrites `li.discount`).
- **Change:** pro-rating lowers the base; rule discounts are computed on the pro-rated base and added to
  any manual discount, capped at the base.
- **Acceptance:** annual 12,000, half-year entry, 10% sibling rule → 5,400 (not 10,800).
- **Tests:** unit + enrollment webhook spec.

### FIN-2.5 · BE · Normalised billing-period key for the duplicate guard
- **Finding:** F-10 (live: trailing space bypasses the guard). **Depends on:** none.
- **Files:** `invoices.service.ts` duplicate guard (`:544-570`, `findBulkDuplicate :5247`), invoice entity.
- **Change:**
  - `billingPeriodKey = normalise(billingPeriod)`: trim, collapse whitespace, case-fold, Devanagari
    digits → ASCII.
  - Stored on new invoices. Legacy rows fall back to `normalise(billingPeriod)` at read time.
- **Acceptance:** "Computer Lab - Shrawan 2082 " and "computer lab - shrawan 2082" → `DUPLICATE_PERIOD`
  against the existing "Computer Lab - Shrawan 2082".
- **Tests:** unit + integration preview.

### FIN-2.6 · BE · Backfill `billingPeriodKey`
- **Finding:** F-10. **Depends on:** FIN-2.5 deployed.
- **Files:** `scripts/operations/finance-backfill-billing-period-key.ts`.
- **Change:** dry-run by default; idempotent; reconciliation check `BILLING_PERIOD_KEY_MISSING`.
- **Acceptance:** after apply, the check reports 0.

### FIN-2.7 · FE · Billing period required for monthly and quarterly fees
- **Finding:** F-10. **Depends on:** none.
- **Files:** single-invoice modal (`routes/billing/invoices/index.tsx`), bulk wizard
  `Step3InvoiceDetails.tsx`.
- **Change:** a required field with a hint when any selected fee is monthly or quarterly.
- **Tests:** vitest + Playwright mocked.

### FIN-2.8 · BE · Refuse a blank period for monthly and quarterly fees
- **Finding:** F-10. **Depends on:** FIN-2.7 deployed.
- **Change:** 400 `BILLING_PERIOD_REQUIRED` on generate, preview and bulk.
- **Tests:** unit + bulk worker spec.

### FIN-2.9 · BE · Fee structures are always soft-deleted
- **Finding:** F-10.3. **Depends on:** none.
- **Files:** `fee-structures.service.ts:521-541` (v1 hard-delete branch).
- **Change:** `delete` sets `isActive = false` and `deletedAt`; the hard-delete branch is removed.
- **Acceptance:** after a v1 delete, the row is present and inactive; a re-created fee with the same
  name and type is still matched by the fee-family guard.
- **Tests:** unit + integration.

### FIN-2.10 · BE · Generation refuses inactive, superseded or other-year fee structures
- **Finding:** audit §3; sprint plan parking lot. **Depends on:** FIN-2.9.
- **Files:** `planInvoice` (`invoices.service.ts:1601-1611`), bulk worker `:4758-4767`.
- **Change:** 400 `FEE_STRUCTURE_NOT_BILLABLE` with the reason.
- **Tests:** unit per reason.

### FIN-2.11 · BE · Enrollment invoices store the academic-year label
- **Finding:** F-10.4. **Depends on:** none.
- **Files:** `enrollment-billing.service.ts:183`.
- **Acceptance:** an admission fee billed at enrollment blocks a manual re-bill for the same year.
- **Tests:** unit.

### FIN-2.12 · FE · Send `Idempotency-Key` on single invoice create
- **Finding:** F-10.2. **Depends on:** none.
- **Files:** invoice create modal; `packages/finance-services/src/services/invoices.service.ts`.
- **Change:** a key derived from the payload signature (the `record.tsx` pattern).
- **Tests:** vitest: same payload → same key.

### FIN-2.13 · BE · `@Idempotent()` on `POST invoices`
- **Finding:** F-10.2. **Depends on:** FIN-2.12 deployed (the interceptor rejects requests without a
  key: `idempotent.interceptor.ts:136-141`).
- **Acceptance:** a double submit creates one invoice.
- **Tests:** controller spec.
- **Rollback:** revert.

### FIN-2.14 · BE · Invoice header totals are sums of rounded lines
- **Finding:** F-05 (live: line discount 0.005 → header 0.01). **Depends on:** FIN-0.8.
- **Files:** `invoices.service.ts` totals in `planInvoice` / `generate`.
- **Acceptance:** subtotal − discountTotal + taxTotal = grandTotal exactly, for 0.005 discounts and 13%
  tax lines.
- **Tests:** unit.

### FIN-2.15 · BE · Issue never posts without a ledger entry
- **Finding:** F-15. **Depends on:** none.
- **Files:** `issueDraft` (`invoices.service.ts:3433-3500`).
- **Change:** read the account with `ConsistentRead`; if it is absent, call `getOrCreate` before
  building the transaction.
- **Acceptance:** an account that is missing at first enrollment is created, and the invoice posts its
  debit.
- **Tests:** unit + integration auto-issue.

### FIN-2.16 · BE · A posted invoice with no account is an error, not a skip
- **Finding:** F-15 (cancel path `invoices.service.ts:3294-3311`). **Depends on:** FIN-0.10.
- **Change:** 500 `ACCOUNT_MISSING_FOR_POSTED_INVOICE`, plus a metric and alarm. The cancel is not
  written.
- **Tests:** unit.

### FIN-2.17 · BE · Bulk invoice numbers use the reserved month
- **Finding:** F-10.5. **Depends on:** none.
- **Files:** `sequence.service.ts:288-315`, `bulk-invoice-generate.worker.ts:345-395`.
- **Acceptance:** a job reserving in 2611 and formatting after a UTC month change still emits
  `…-2611-…`.
- **Tests:** unit with fake timers.

### FIN-2.18 · BE · Invoice-number uniqueness sentinel on new invoices
- **Finding:** F-10.5. **Depends on:** FIN-2.17.
- **Change:** the draft save becomes a TransactWrite with `INVOICE_NUMBER#{schoolId}#{number}`
  `attribute_not_exists`.
- **Tests:** integration (a duplicate number is refused).

### FIN-2.19 · BE · Backfill invoice-number sentinels; check `DUPLICATE_INVOICE_NUMBER`
- **Depends on:** FIN-2.18 deployed.
- **Change:** a dry-run backfill plus a reconciliation check.
- **Acceptance:** the internal-dev check reports 0, or the duplicates found are listed.

### FIN-2.20 · FE · Bulk wizard shows server-computed totals
- **Finding:** F-14 (bulk preview ignores tax and sibling rules). **Depends on:** none.
- **Files:** `components/billing/bulk/Step4Review.tsx`, `compute.ts:12-15,122-183`.
- **Change:** totals come from `POST invoices/bulk-preview` detail; the stale "bulk always bills full
  price" path is deleted.
- **Tests:** vitest with a 13% tax fee.

### FIN-2.21 · BE · Refuse discount-rule types the evaluator ignores
- **Finding:** audit §3 (scholarship, staff-child and early-payment rules stored, never applied).
  **Depends on:** none.
- **Files:** `discount-rules.service.ts` create/update; `invoices.service.ts:1233`.
- **Change:** 400 `DISCOUNT_RULE_TYPE_NOT_SUPPORTED` for non-sibling conditions; existing rows are listed
  by the impact report (FIN-0.9).
- **Tests:** unit.

### FIN-2.22 · BE · Refuse cancelling an invoice that holds payments
- **Finding:** F-18 (live: 400 kept on a cancelled invoice). **Decision:** D-2.
  **Depends on:** FIN-2.23 deployed.
- **Files:** `invoices.service.ts:3216-3312` (`update`).
- **Change:** `→ cancelled` while `amountPaid > 0` returns 409 `INVOICE_HAS_PAYMENTS` ("void or refund
  the payments first"). Write-off follows D-9 (FIN-5.10).
- **Acceptance:** a part-paid invoice → 409 and nothing written; after voiding its payments, cancel
  succeeds and the books hold.
- **Tests:** unit + integration with `assertBooks`.

### FIN-2.23 · FE · Cancel dialog shows held payments and blocks the cancel
- **Finding:** F-18. **Depends on:** none.
- **Files:** both `CancelInvoiceDialog` copies (`components/billing/invoice-detail/CancelInvoiceDialog.tsx`,
  `routes/billing/invoices/index.tsx:798`), consolidated into one; `invoice-detail-utils.ts:9-13`.
- **Change:** shows the amount paid with links to those payments; confirm is disabled while
  `amountPaid > 0`.
- **Tests:** vitest + Playwright mocked.

### FIN-2.24 · BE · Spike: agreement per-student lines (U-7)
- **Depends on:** none.
- **Change:** an integration test of an agreement billed tuition-first, then transport.
- **Acceptance:** the result is written up; a follow-up task is filed if the defect is confirmed.

### FIN-2.25 · BE · Spike: bulk job outliving the operator token (U-8)
- **Depends on:** none.
- **Change:** an executed test of a worker job whose JWT has expired.
- **Acceptance:** the result is written up; a follow-up task is filed if jobs fail.

---

# Sprint 3 — Payment integrity (E3, part of E8)

**Demo:**
- In a browser set to America/Chicago, the account page shows one balance.
- The record-payment drawer, after a forced timeout and an edited amount, shows the true amount or a
  clear refusal.
- A future `paidDate` is refused.
- A retried refund posts once.
- 50.10 + 50.20 refunds of a 100.30 payment succeed.

### FIN-3.1 · FE · "Today" is the school's day, not the browser's
- **Finding:** F-17 (live: 1,04,698 vs 69,698 on one screen). **Depends on:** none.
- **Files:** `components/billing/student-account/statement-periods.ts` (`localIsoDate`),
  `routes/billing/accounts/$studentId.tsx:92`, `StatementDownload.tsx:64`, the record-payment date
  default; `useFinanceSettings().timezone`. Link `edforge-saas-frontend#371`.
- **Change:** `schoolIsoDate(timezone)` replaces `localIsoDate()` in finance.
- **Acceptance:** Given a Chicago browser at 19:00 UTC, When the account page loads, Then the ledger
  request ends on the school's date and both balances match.
- **Tests:** vitest with fake timers; Playwright with `timezoneId: 'America/Chicago'`.

### FIN-3.2 · FE · Payment date cannot be in the future
- **Finding:** F-06. **Depends on:** FIN-3.1.
- **Files:** `components/billing/record-payment/PaymentPanel.tsx:209-214`, `RecordPaymentDrawer.tsx:374`.
- **Change:** max = the school's today, with a JS validation message.
- **Tests:** vitest.

### FIN-3.3 · BE · `paidDate` must be a real date, not in the future
- **Finding:** F-06 (live: "not-a-date" stored). **Decision:** D-4 (window).
  **Depends on:** FIN-3.2 deployed.
- **Files:** `payment.schema.ts:419`; `payments.service.ts:259-306,723-783`.
- **Change:**
  - `paidDate` is a `YYYY-MM-DD` date; anything else is a 400.
  - The service returns `PAYMENT_DATE_IN_FUTURE` for a date after the school's today.
  - The optional backdating window is a tenant setting, default off.
  - Existing mixed `paidAt` formats in sort keys are left as they are.
- **Acceptance:** "not-a-date" → 400; 2099-01-01 → 400; today → 201.
- **Tests:** schema + service unit; characterization `F-06 paidDate` flips.

### FIN-3.4 · BE · Idempotent replay must match the original request
- **Finding:** F-11 (live: key reused with 300 replayed 500). **Depends on:** none.
- **Files:** `payments.service.ts:131-134,379-393,858-873,3021-3116`; payment sentinel entity.
- **Change:**
  - The sentinel stores `requestHash`: canonical JSON of amount, gateway, targets and `paidDate`.
  - A replay whose hash differs → 409 `IDEMPOTENCY_KEY_REUSED`.
  - Old sentinels without a hash count as a match.
- **Acceptance:** same key + same body → replay; same key + different amount → 409.
- **Tests:** unit + integration.

### FIN-3.5 · FE · Record-payment drawer: request-bound key and truthful success panel
- **Finding:** F-11 UI (live browser: "600 recorded", truly 1,000). **Depends on:** none.
- **Files:** `components/billing/invoice-detail/RecordPaymentDrawer.tsx:106-176`.
- **Change:**
  - The key is cached by `JSON.stringify(dto)`.
  - The success panel shows the amount, receipt and remaining due from the **response**.
  - Server error codes and messages are shown, including `IDEMPOTENCY_KEY_REUSED` and
    `PAYMENT_IDEMPOTENCY_KEY_VOIDED`.
- **Acceptance:** Given the first submit times out after the server commits, When the cashier edits the
  amount and resubmits, Then a new key is sent and the panel shows the server's amount.
- **Tests:** vitest; Playwright mocked spec replicating the route-abort scenario.

### FIN-3.6 · BE · Refund accepts an optional idempotency key
- **Finding:** F-11 (live: two identical refunds both posted). **Depends on:** none.
- **Files:** `createRefundSchema` (`payment.schema.ts:527-530`); `refundAtomically`
  (`payments.service.ts:2754-2848`).
- **Change:** a sentinel Put inside the refund transaction; a replay returns the same payment state; a
  different body → 409.
- **Acceptance:** two identical calls with one key → one refund.
- **Tests:** unit + integration.

### FIN-3.7 · FE · Refund dialog: remaining amount, reasons, key, consequence
- **Finding:** §14.3 UI (prefill 500 vs max 400); F-01 interim copy; F-11. **Depends on:** FIN-3.6
  deployed.
- **Files:** `routes/billing/payments/index.tsx:75-286` (`RefundPaymentDialog`), `usePayments.ts:536-548`.
- **Change:**
  - Pre-fill `amount − Σ completed refunds` and say why submit is disabled.
  - Send an `idempotencyKey`; map `PAYMENT_REFUND_*` codes to messages; refresh the payment on error.
  - Show the line "The refunded amount becomes due again on the invoice" until FIN-5.7 ships.
- **Tests:** vitest.

### FIN-3.8 · BE · Refund idempotency key required
- **Depends on:** FIN-3.7 deployed and 7 days of logs with no refund lacking a key.
- **Change:** schema `idempotencyKey` required.
- **Rollback:** revert to optional.

### FIN-3.9 · BE · Idempotency interceptor: body hash and release on 4xx
- **Finding:** F-11. **Depends on:** none.
- **Files:** `common/interceptors/idempotent.interceptor.ts:150-353`.
- **Change:** store a body hash, and a mismatch returns 409. A 4xx thrown before commit releases the
  claim instead of leaving it `pending` for 24 h.
- **Tests:** interceptor spec cases.

### FIN-3.10 · BE · Ledger and account arithmetic in paisa
- **Finding:** F-05 (live preview + characterization). **Depends on:** FIN-0.8.
- **Files:** `student-accounts.service.ts:896-897,1020-1059`.
- **Change:** balance and `totalPaid` are accumulated with `money.ts`.
- **Acceptance:** characterization "balance of exactly zero" flips.
- **Tests:** unit + integration.

### FIN-3.11 · BE · Refund ceiling and payment leftover in paisa
- **Finding:** F-05. **Depends on:** FIN-0.8.
- **Files:** `payments.service.ts:202-206,2650-2656,2714-2715`; `refunds.service.ts:364-368`.
- **Acceptance:** characterization "100.30 refunded as 50.10 then 50.20" flips.

### FIN-3.12 · BE · Opening-settlement ceiling in paisa
- **Finding:** F-05. **Depends on:** FIN-0.8.
- **Files:** `payments/opening-settlement.ts`, `payments.service.ts:198-204,700-718`.
- **Tests:** unit with paisa amounts.

### FIN-3.13 · BE · Two-decimal amounts: payment and refund schemas
- **Finding:** F-06. **Depends on:** FIN-2.0 deployed.
- **Files:** `packages/shared-types/src/schemas/finance/payment.schema.ts` (`moneyAmount()` helper).
- **Change:** service-only consumers, so no publish. The FE pin bump comes later (FIN-8.11).
- **Acceptance:** 10.005 → 400; 10.01 → ok.
- **Tests:** schema spec; characterization `F-06 amounts` flips (partly).

### FIN-3.14 · BE · Two-decimal amounts: invoice, discount and custom-line schemas
- **Depends on:** FIN-3.13. **Files:** `invoice.schema.ts:216,234-238`.
- **Tests:** schema spec.

### FIN-3.15 · BE · Two-decimal amounts: fee-structure and opening-balance schemas
- **Depends on:** FIN-3.13. **Files:** `common.ts:133`, `student-account.schema.ts:135`.
- **Tests:** schema spec; characterization `F-06 amounts` flips fully.

### FIN-3.16 · BE · School-local "today" on the server
- **Finding:** F-07 (live: the school's today rejected after local midnight). **Depends on:** none.
- **Files:**
  - `student-accounts.service.ts:629`;
  - `student-account.schema.ts:142` (move the future check to the service);
  - `overdue-detection.service.ts:97-112`.
- **Acceptance:** characterization `F-07` flips; at 00:45 Kathmandu, overdue uses the Kathmandu date.
- **Tests:** unit with fake timers.

### FIN-3.17 · FE · Amount in words keeps paisa
- **Finding:** §14 frontend audit (1,250.50 → "…Fifty One Rupees"). **Depends on:** none.
- **Files:** `utils/amount-in-words.ts:48` and its test.
- **Change:** "… Rupees and Fifty Paisa Only", plus the Nepali form.
- **Tests:** cases 0.40, 1,250.50, 1,00,00,000.

### FIN-3.18 · BE · Reconciliation checks `PAID_AT_INVALID` and `SUB_PAISA_STORED`
- **Finding:** F-06, F-05. **Depends on:** none.
- **Files:** `finance-balance-reconciliation.ts` + spec.
- **Acceptance:** internal-dev reports the 2 known AUDIT rows for `PAID_AT_INVALID` and 0 for sub-paisa.

---

# Sprint 4 — Audit trail (E4)

**Demo:** after a payment, multi-target payment, void, refund, issue, cancel and opening-balance change,
`GET …/finance/schools/:id/audit?entityId=` lists each one with actor, reason and amounts; each audit
row was written in the same transaction as the ledger change.

### FIN-4.1 · BE · Audit row design + `buildAuditPut` + single-invoice payment
- **Finding:** S-04 (live: zero audit rows for money movements). **Decision:** D-12.
  **Depends on:** FIN-0.1.
- **Files:** `common/entities/finance-audit-event.entity.ts`, `common/services/finance-audit.service.ts`,
  `payments.service.ts:395-407`.
- **Change:**
  - Key `AUDIT#FIN#{entityType}#{entityId}#{ts}#{uuid}`.
  - An entity query via the existing student and school GSIs (no new GSI); document the design.
  - `buildAuditPut()` returns a conditional Put that is appended to the payment TransactWrite.
- **Acceptance:** one audit row per single-invoice payment, in the same transaction (a forced
  cancellation writes neither).
- **Tests:** unit asserts the Put is in the items; integration counts the rows.

### FIN-4.2 · BE · Audit rows for multi-target and family payments
- **Depends on:** FIN-4.1.
- **Files:** `recordMultiTargetManualPayment` (`payments.service.ts:796-885`).
- **Acceptance:** a 20-leg payment stays within 100 transaction items, asserted.
- **Tests:** unit + integration.

### FIN-4.3 · BE · Audit rows for void and refund
- **Depends on:** FIN-4.1.
- **Files:** `voidAtomically`, `refundAtomically`.
- **Tests:** unit + integration.

### FIN-4.4 · BE · Audit rows for issue, cancel and write-off
- **Depends on:** FIN-4.1.
- **Files:** `issueDraft`, `update` (`invoices.service.ts`).
- **Tests:** unit + integration.

### FIN-4.5 · BE · Opening-balance audit inside the transaction
- **Depends on:** FIN-4.1.
- **Files:** `student-accounts.service.ts:778-834` (replaces the best-effort `emit`).
- **Tests:** unit.

### FIN-4.6 · BE · Durable audit rows for refund requests, credit notes, fee structures and discount rules
- **Finding:** S-04 (these are CloudWatch-only today). **Depends on:** FIN-4.1.
- **Files:** `refunds.service.ts`, `credit-notes.service.ts`, `fee-structures.service.ts`,
  `discount-rules.service.ts`.
- **Tests:** a unit test per service.

### FIN-4.7 · BE · Audit query service
- **Depends on:** FIN-4.1. **Files:** `audit/` service + controller method.
- **Change:** paginated query by `entityType` and `entityId`; finance-staff guard.
- **Tests:** service + controller spec.

### FIN-4.8 · BE · Register the audit query route
- **Depends on:** FIN-4.7 deployed in `tenant-template-stack-basic`.
- **Change:** route files + `openapi:generate`; deploy `shared-infra-stack`.
- **Acceptance:** the route answers 401/403 unauthenticated, never "Missing Authentication Token".

### FIN-4.9 · FE · Activity panel on invoice and receipt pages
- **Depends on:** FIN-4.8. **Files:** `InvoiceActivityTimeline.tsx`, `routes/billing/payments/receipt.tsx`.
- **Tests:** vitest with MSW.

### FIN-4.10 · BE · Decide and record ledger and audit immutability
- **Finding:** S-04. IAM `LeadingKeys` cannot restrict sort-key prefixes. **Decision:** D-12.
- **Files:** `docs/finance/decisions/ledger-immutability.md`.
- **Change:** an ADR choosing between a separate audit table with no Update/Delete grant for the service
  role, and DynamoDB Streams → S3 Object Lock for `LEDGER#` and audit rows. Implementation is filed as a
  follow-up.
- **Acceptance:** owner sign-off.

### FIN-4.11 · BE · Per-function log retention
- **Finding:** S-04 (one month, all functions: `lambda-service.ts:111`). **Decision:** D-12.
- **Change:** a retention prop per function; finance set per D-12.
- **Acceptance:** `cdk diff` shows only the retention change.

---

# Sprint 5 — Corrections done right (E5)

**Demo:** the sample statement's stationery case, replayed. A 4,000 invoice is paid in full, the price
is reduced by 1,000, and it is refunded **with adjustment** → the invoice reads 3,000 charged, paid,
balance unchanged; the statement shows the adjustment line; the cancel reason appears in the history.

### FIN-5.1 · FE · Cancel sends `reason`, not `notes`
- **Finding:** S-06 (live: notes overwritten). **Depends on:** none.
- **Files:** `packages/finance-services/src/services/invoices.service.ts:116-125`; activity timeline.
- **Change:** send `reason`; the activity timeline shows it.
- **Tests:** vitest on the payload.

### FIN-5.2 · BE · Cancel and write-off reason goes into the status history
- **Finding:** S-06. **Depends on:** none.
- **Files:** `updateInvoiceSchema` (`invoice.schema.ts:377-385`), `invoices.service.ts:3255-3272`.
- **Change:** an optional `reason` stored in the status-history entry. `notes` is changed only when
  `notes` is sent.
- **Tests:** unit.

### FIN-5.3 · BE · Reason required for cancel and write-off
- **Depends on:** FIN-5.1 deployed + 7 days of logs.
- **Change:** 400 `STATUS_CHANGE_REASON_REQUIRED`.
- **Rollback:** revert to optional.

### FIN-5.4 · BE · `amountCredited` on invoices, read default 0
- **Finding:** F-01 foundation. **Depends on:** FIN-3.10.
- **Files:**
  - invoice entity and mapper;
  - `invoice.schema.ts` response;
  - every `amountDue` computation: `buildApplyPaymentTransactItem :3606-3608`,
    `deriveReversalOutcome :3712`, cancel reversal `:3306`.
- **Change:** `amountDue = max(0, grandTotal − amountPaid − amountCredited)`.
- **Acceptance:** existing rows behave exactly as before (golden specs pass unchanged).
- **Tests:** unit per site.

### FIN-5.5 · BE · Charge adjustment: service and transaction
- **Finding:** F-01. **Depends on:** FIN-5.4, FIN-4.1.
- **Files:** `invoices.service.ts` new `adjustCharge()`.
- **Change:**
  - New values computed in the application.
  - One transaction: invoice update (version + status condition, `amountCredited += x`), a ledger
    `adjustment` with a **negative debit**, one account update, and an audit Put.
  - Refuse when `x > amountDue`.
  - Behind the flag `FINANCE_CHARGE_ADJUSTMENTS_ENABLED`, default off.
- **Acceptance:** 4,000 invoice, 1,000 paid, adjust 1,000 → `amountDue` 2,000, balance −1,000,
  `totalPaid` unchanged, `assertBooks` holds.
- **Tests:** unit + integration.

### FIN-5.6 · BE · Charge adjustment: controller and route
- **Depends on:** FIN-5.5 deployed.
- **Change:** `POST …/invoices/:id/adjustments {amount, reason, idempotencyKey}` (finance staff);
  route files + `openapi:generate`; deploy `tenant-template-stack-basic`, then `shared-infra-stack`.
- **Acceptance:** 401/403 unauthenticated; with the flag on, 201 for a Principal (or TenantAdmin) and
  403 `APPROVER_REQUIRED` for an Accountant (Concessions policy, owner 2026-11-13).

### FIN-5.7 · BE · Refund with charge adjustment
- **Finding:** F-01. **Decision:** D-3. **Depends on:** FIN-5.5, FIN-3.6.
- **Files:** `createRefundSchema.adjustCharge?`, `refundAtomically`.
- **Change:**
  - For single-invoice payments only.
  - One transaction: payment update, a **single** invoice update (`amountPaid −= x`,
    `amountCredited += x`, status recomputed: fully paid stays `paid`), ledger refund credit −x and
    adjustment debit −x, one account update, audit.
- **Acceptance:** characterization `F-01` flips. 4,000 paid, refund 1,000 with adjustment → invoice
  `paid`, `amountDue` 0, balance unchanged, `totalPaid` −1,000.
- **Tests:** integration + statement check.

### FIN-5.8 · FE · Refund dialog offers both modes
- **Depends on:** FIN-5.7 deployed, flag on.
- **Change:** a choice between "Price reduced — lower the charge and return the difference" and
  "Return money — the amount becomes due again", each with its consequence spelled out.
- **Tests:** vitest payload per mode; Playwright mocked.

### FIN-5.9 · FE · Invoice detail shows credits and adjustments
- **Depends on:** FIN-5.6. **Files:** `InvoiceSummaryBand.tsx`, `InvoiceActivityTimeline.tsx`, the
  `packages/types` invoice type.
- **Tests:** vitest.

### FIN-5.10 · BE · Write-off of a part-paid invoice's unpaid remainder (only if D-9 approves)
- **Decision:** D-9. **Depends on:** FIN-2.22.
- **Change:** the transition table gains `partially_paid → written_off` (reason required; approver role
  per D-9). Money already held stays held and earned. If D-9 says no, close this as "won't do".
- **Tests:** unit + integration.

### FIN-5.11 · BE · Re-enable credit-note apply (only if FIN-0.1 approves)
- **Finding:** F-01 / sprint plan parking lot. **Decision:** credit-note apply.
  **Depends on:** FIN-5.5.
- **Change:** apply uses FIN-5.5's transaction, with the same-student, `amountDue ≥ x` and note-balance
  checks; `CREDIT_NOTE_APPLY_DISABLED` is removed. If not approved → Later.
  Controls (owner, 2026-11-13): create needs a Principal or TenantAdmin; apply needs `billing:manage`
  and a required `idempotencyKey` (replay checked before the note's status and balance); the note's
  effective and expiry dates against the school's today; same currency; V1 types scholarship, grant,
  fee_waiver.
- **Tests:** integration; reconciliation `CREDIT_NOT_REFLECTED` and `ADJUSTMENTS_VS_CREDITED` clean.

---

# Sprint 6 — Opening balances (E6)

**Demo:**
- Set 2,000 as of a past date and collect 1,500.
- A revision to 1,000 is refused.
- A revision down to 1,800 posts a negative-debit adjustment with `totalPaid` unchanged.
- The statement shows the previous dues with their as-of date.

### FIN-6.1 · BE · A revision cannot go below what was collected
- **Finding:** F-04 (executed). **Depends on:** none.
- **Files:** `student-accounts.service.ts:714-802`.
- **Change:**
  - 409 `OPENING_BALANCE_BELOW_SETTLED`.
  - The account update condition compares `openingBalanceSettled <= :newAmount` as a value (no
    arithmetic in a condition).
- **Tests:** characterization `F-04` flips; an integration race with a concurrent payment.

### FIN-6.2 · BE · A downward revision posts a negative debit
- **Finding:** F-04. **Depends on:** none.
- **Files:** `student-accounts.service.ts:762-769`.
- **Acceptance:** `totalPaid` and `lastPaymentDate` are untouched by a downward revision.
- **Tests:** unit + integration.

### FIN-6.3 · BE · Guard against stacking an opening balance on EdForge history
- **Finding:** F-13 (executed). **Decision:** D-10. **Depends on:** FIN-0.1.
- **Change:** 409 `OPENING_BALANCE_HAS_HISTORY` (or require `confirmExistingHistory: true`, per D-10)
  when the account has issued invoices or payments.
- **Tests:** unit; the characterization policy test is updated.

### FIN-6.4 · BE · Ledger entries carry an effective date
- **Depends on:** none.
- **Files:** `ledger-entry.entity.ts`, `setOpeningBalance`, `statements.service.ts` lines.
- **Change:** an optional `effectiveDate`; opening balance sets it to `asOf`; the statement line
  exposes it.
- **Tests:** unit.

### FIN-6.5 · BE · Backfill `effectiveDate` on existing opening-balance entries
- **Depends on:** FIN-6.4 deployed.
- **Change:** a script copies `account.openingBalanceAsOf` onto the entry. This adds an attribute only;
  amounts are untouched. Dry-run by default.
- **Acceptance:** a reconciliation check counts entries missing it → 0.

### FIN-6.6 · FE · Opening-balance editor: history warning, stable key, school today
- **Depends on:** FIN-6.3, FIN-3.1.
- **Files:** academics `components/students/EditStudentModal.tsx:273-285`;
  `packages/finance-services/src/services/student-accounts.service.ts:40`.
- **Tests:** vitest.

### FIN-6.7 · BE · Reconciliation check `OPENING_REVISION_AS_CREDIT`
- **Finding:** F-04. **Depends on:** none.
- **Acceptance:** internal-dev reports its one known revision; the disposition is recorded.

---

# Sprint 7 — Controls (E7)

**Demo:** with refund approval on for the internal-dev school, a refund above the threshold without an
approved request is refused; the requester cannot approve their own request; a refund made from an
approved request completes that request.

### FIN-7.1 · BE · Approval cannot be given by the requester
- **Finding:** S-05 (live: self-approval). **Depends on:** none.
- **Files:** `refunds.service.ts:270-297`.
- **Change:** 403 `SELF_APPROVAL`.
- **Tests:** unit.

### FIN-7.2 · BE · Refund tied to its request
- **Finding:** S-05; #536 ("one refund can close two requests"). **Depends on:** FIN-4.3.
- **Files:** `refund()` takes an optional `refundRequestId`; `refunds.service.complete`.
- **Change:** when given, the request must be approved, for the same payment, with amount ≥ the refund;
  it is completed **in the same transaction**. `complete()` counts only refunds tied to the request.
- **Tests:** unit + integration.

### FIN-7.3 · BE · Approval enforcement per tenant
- **Finding:** S-05. **Decision:** threshold (FIN-0.1). **Depends on:** FIN-7.2.
- **Change:**
  - `REFUND_APPROVAL_ENABLED` (per-tenant setting, default **off**) and `refundApprovalThreshold`.
  - When on and the amount is above the threshold, a refund without an approved request → 403
    `REFUND_APPROVAL_REQUIRED`.
  - The approver must differ from both the requester and the refunder.
- **Acceptance:** setting on with threshold 1,000: a 500 refund passes; a 1,500 refund without a request
  is refused; with an approved request from another user it passes.
- **Tests:** unit + integration.
- **Rollback:** setting off.

### FIN-7.4 · FE · Create a refund request from the refund dialog
- **Depends on:** FIN-7.3 deployed. **Tests:** vitest.

### FIN-7.5 · FE · Approvals list for approvers
- **Depends on:** FIN-7.4. **Tests:** vitest + Playwright mocked.

### FIN-7.6 · FE · Execute a refund from an approved request
- **Depends on:** FIN-7.5. **Tests:** vitest + Playwright mocked.

### FIN-7.7 · BE · Authorizer GetApiKey grant names the API key (added 2026-11-14)
- **Finding:** every authorizer cold start logs `AccessDenied` on GetApiKey and returns an empty
  `usageIdentifierKey`. **Depends on:** none.
- **Files:** `server/lib/shared-infra/api-gateway.ts`.
- **Change:** grant `apigateway:GET` on the three tier keys' `arn:aws:apigateway:<region>::/apikeys/<id>`,
  not `execute-api`. No user-visible change: no API-B method requires an API key.
- **Tests:** CDK assertion. **Deploy:** `shared-infra-stack`, inline policy only.

---

# Sprint 8 — Statements and screens tell one story (E9, part of E8)

**Demo:**
- The 1–11 Nov sample statement is regenerated: gross receipts, voids, refunds, write-offs and
  adjustments appear as separate lines.
- Previous dues carry their as-of date and the statement date is the school's.
- Dates follow DD/MM/YYYY.
- The payments page tiles equal the server totals.

### FIN-8.1 · BE · Statement breakdown fields
- **Finding:** F-12. **Depends on:** none.
- **Files:** `AccountStatement` (shared-types), `statements.service.ts:132-205`.
- **Change:** `grossCharges`, `adjustments`, `writeOffs`, `grossReceipts`, `voids`, `refunds`, which add
  up to the existing period totals.
- **Tests:** statements spec + property test.

### FIN-8.2 · BE · Statement PDF: breakdown rows
- **Depends on:** FIN-8.1. **Files:** `packages/pdf-renderer/src/documents/StatementPdf.tsx`.
- **Tests:** pdf-renderer spec (EN).

### FIN-8.3 · BE · Statement PDF: wording, EN and NE
- **Finding:** F-12. **Decision:** D-11. **Depends on:** FIN-8.2.
- **Files:** `i18n/{en,ne}/statement.json`.
- **Change:** "Balance brought forward"; "Previous dues not yet paid"; a negative closing printed as
  "Credit".
- **Tests:** snapshot EN and NE.

### FIN-8.4 · BE · Statement date in the school's timezone; effective dates on lines
- **Finding:** F-07, F-12. **Depends on:** FIN-6.4, FIN-8.2.
- **Tests:** spec with a Kathmandu just-after-midnight case.

### FIN-8.5 · BE · Publish pdf-renderer and shared-types; bump the backend consumers
- **Depends on:** FIN-8.1–8.4 merged.
- **Change:** publish; bump `server/application/package.json` and `server/package.json`; check that the
  published renderer resolves the intended shared-types (it pins `^0.65.0`).
- **Validation:** `npm ls`; a render canary.

### FIN-8.6 · FE · Finance dates follow the tenant format
- **Finding:** §14.3 UI (MM/DD/YYYY shown). **Depends on:** none.
- **Files:** `utils/format-date.ts`; replace `toLocaleDateString()` in the finance app with
  `useFinanceSettings().dateFormat`.
- **Tests:** vitest per format.

### FIN-8.7 · BE · Payments summary service
- **Finding:** F-14 (live: "Cancelled 0+", page-only "Collected"). **Depends on:** none.
- **Change:** completed, voided and refunded counts and amounts; `partially_refunded` net included; an
  exhaustive paginated read.
- **Tests:** service spec.

### FIN-8.8 · BE · Payments summary route
- **Depends on:** FIN-8.7 deployed.
- **Change:** `GET …/payments/summary?from=&to=`; route files + deploy order.
- **Acceptance:** 401/403 unauthenticated.

### FIN-8.9 · FE · Payments page tiles from the server
- **Finding:** F-14; links `edforge-saas-frontend#374`. **Depends on:** FIN-8.8.
- **Files:** `routes/billing/payments/index.tsx:598-606,752-756`.
- **Tests:** vitest with MSW.

### FIN-8.10 · BE · Dashboard: truncation flag and outstanding definition
- **Finding:** F-14. **Depends on:** none.
- **Files:** `dashboard.service.ts:147,511-539`.
- **Change:** `truncated` and `outstandingSource`; the FE labels "Invoiced outstanding" and "Account
  balances (incl. previous dues)" separately.
- **Tests:** service spec.

### FIN-8.11 · FE · Bump `@aibrains/shared-types` in the finance app
- **Depends on:** FIN-8.5 published.
- **Files:** `apps/finance/package.json:16` (`^0.86.0` → current).
- **Validation:** `pnpm turbo typecheck && lint && vitest`; a smoke render of every finance route.

### FIN-8.12 · FE · Finance types come from shared-types
- **Finding:** contract drift (`opening_balance` missing). **Depends on:** FIN-8.11.
- **Files:** `packages/types/src/billing.ts:318,530`, `payment.ts`.
- **Tests:** typecheck.

### FIN-8.13 · FE · Ledger panel uses the server breakdown
- **Depends on:** FIN-8.1 deployed, FIN-8.11.
- **Files:** `components/billing/student-account/ledger-rows.ts:157-169`, `AccountLedger.tsx`.
- **Tests:** vitest.

### FIN-8.14 · BE · Dashboard "invoiced" keyed on the issue date
- **Finding:** F-14 (draft-time `issuedDate`). **Depends on:** none.
- **Change:** issue sets `issuedDate` to the school's day of issue (or the dashboard uses the ledger
  date). Existing rows keep theirs; documented.
- **Tests:** unit.

---

# Sprint 9 — Operations and data hygiene (E10)

**Demo:** the scheduled reconciliation runs locally against DynamoDB Local and, after the gate, on
internal-dev, publishing `FinanceReconciliationViolations` = 0 after remediation; a seeded violation in
DynamoDB Local fails the check; scheduled-job failures show as metrics.

### FIN-9.1 · BE · Remediate the internal-dev reconciliation baseline (9 rows)
- **Finding:** §14.1. Pilot rows are tracked in #507 (link; not duplicated). **Depends on:** FIN-0.1.
- **Files:** `scripts/operations/finance-remediate-cancelled-invoices.ts`.
- **Change:** dry-run by default; touches only rows the reconciliation reports; writes compensating
  entries only.
- **Acceptance:** after `--apply` on internal-dev (owner approval), reconciliation = 0.
- **Rollback:** compensating script `--undo`.

### FIN-9.2 · BE · Make `reconcile()` a bundlable module
- **Depends on:** none.
- **Files:** move `reconcile()` from `scripts/operations/` to `server/lib/finance-reconciliation/` (or a
  workspace package); the script imports it.
- **Tests:** the existing 54 specs move with it and stay green.

### FIN-9.3 · BE · Scheduled read-only reconciliation with metric
- **Depends on:** FIN-9.2.
- **Change:** a scheduled entry runs per tenant daily and emits an EMF metric per check.
- **Validation:** `cdk diff`; a local run.

### FIN-9.4 · BE · Reconciliation alarm
- **Depends on:** FIN-9.3.
- **Change:** a CloudWatch alarm (> 0) to the ops topic.
- **Validation:** `cdk diff`; the alarm fires on a seeded metric in a test.

### FIN-9.5 · BE · Scheduled finance jobs report failure
- **Finding:** F-16. **Depends on:** none.
- **Files:** `overdue-detection.service.ts:178-183`, `payment-sweep.service.ts`,
  `billing-reconciliation.service.ts`, `scheduled.ts`.
- **Change:** return `ran: false` plus a metric; rename or merge the misleading "billing reconciliation".
- **Tests:** a unit test per job.

### FIN-9.6 · BE · Register finance domain events — tracked by #469
- **Change:** link #469 (not duplicated); add a guard test that fails on an unregistered `eventType`.

### FIN-9.7 · BE · Dispositions for cross-school accounts and invalid `paidAt` rows
- **Finding:** F-19, F-06, F-20. **Depends on:** FIN-1.16, FIN-3.18.
- **Change:** a script that normalises or annotates; a recorded disposition per row.
- **Acceptance:** both checks are explained or 0.

### FIN-9.8 · BE · Online payments stay off
- **Finding:** F-02 (latent). **Depends on:** none.
- **Files:** `gateway-adapter-registry.service.ts:22-25`, `server/lib/tenant-template/finance-schedules.ts:61`.
- **Change:** a spec asserts that no adapter is registered and the sweep schedule is disabled;
  `initiatePayment` returns `GATEWAY_NOT_ENABLED`.
- **Tests:** the spec.

### FIN-9.9 · BE · Draft invoice hygiene report
- **Finding:** §14.1 (1,281 of 1,667 invoices are drafts). **Depends on:** none.
- **Change:** a per-school report of drafts by age; runbook guidance for bulk-cancel-drafts.
- **Validation:** internal-dev output.

### FIN-9.10 · BE · Finance error-rate alarm and post-deploy monitor runbook
- **Depends on:** FIN-0.10.
- **Change:** an alarm on 5xx and on `FinanceDomainError` spikes; `docs/operations/finance-post-deploy-monitor.md`.
- **Validation:** `cdk diff`.

### FIN-9.11 · BE · Cashier runbook for the new refusals
- **Depends on:** S2–S7 error codes.
- **Files:** `docs/operations/finance-cashier-guide.md`.
- **Change:** for each new code, what the cashier sees and what to do instead.
- **Validation:** owner review.

---

# Sprint 10 — Production gate (E11)

**Demo:** a recorded full-term rehearsal with reconciliation 0, an accountant's sign-off, and a security
verification report.

### FIN-10.1 · BE · Term rehearsal script: setup through collection
- **Files:** `scripts/smoke-tests/finance-term-rehearsal.ts` (tag-gated).
- **Change:** fees → bulk bill → collect (cash, cheque, family), with `reconcile()` after every step.
- **Validation:** local run, then internal-dev after the gate; a sanitised summary in
  `docs/deploys/INDEX.md` and `lint:deploy-evidence`.

### FIN-10.2 · BE · Term rehearsal script: corrections and statements
- **Depends on:** FIN-10.1, S5, S6.
- **Change:** adjust → refund (both modes) → void → write-off → opening balance → statements.

### FIN-10.3 · BE · Security verification
- **Depends on:** S-H, S1.
- **Change:** with test-user tokens: self attribute update, cross-tenant read, Parent write routes,
  cross-school student — all refused. `simulate-principal-policy` for the tenant role against another
  tenant's partition key returns implicitDeny.
- **Validation:** the report is attached to the gate PR.

### FIN-10.4 · BE · Accountant review of statements
- **Validation:** a school accountant reconciles three rehearsal statements against an independent
  spreadsheet; findings are filed; sign-off is recorded.

### FIN-10.5 · BE · Go-live checklist
- **Files:** `docs/operations/finance-go-live-checklist.md`.
- **Change:** every item of audit §13 with an evidence link; kill-switch states; rollback plan.
- **Validation:** owner sign-off.

---

# Sprint AG — Family Financial Agreements (E12, supplemental)

**Why:** spike #893 (child of #555), which extends FIN-2.24 (#615, closed; unit-level) and follow-up #753.
Evidence:
- [current state](FINANCE_AGREEMENTS_CURRENT_STATE.md), [audit](FINANCE_AGREEMENTS_AUDIT.md),
  [billing rules](FINANCE_AGREEMENTS_BILLING_RULES.md), [test matrix](FINANCE_AGREEMENTS_TEST_MATRIX.md),
  [UX review](FINANCE_AGREEMENTS_UX_REVIEW.md);
- ADRs AG-1 … AG-4 in `decisions/agreement-*.md` (Proposed).

**Epic E12, Agreements:** an active agreement prices every covered invoice exactly once per term. Every
agreement-priced invoice proves the approved terms that priced it. The agreement is discoverable from the
student account without changing the balance before an invoice is issued. Findings AG-01 … AG-17.

**Placement:**
- A supplemental sprint after Sprint 11. No existing ticket is renumbered or reopened.
- **AG.0–AG.9, AG.10–AG.11 and AG.18 gate go-live** (see "Gate impact").
- AG.12–AG.17 can follow go-live.
- FIN-2.24 stays closed. #753 is absorbed by FIN-AG.5 and closes with it.

**Demo:** local first, then internal-dev after the human gate. A covered student is billed tuition by the
agreement once and transport monthly by the fee structure. The account card shows "billed 12,000 / not yet
billed 0". The invoice proves "Terms v1, hash verified". A BS-typed date is refused.

### FIN-AG.0 · FE · Interim restriction until AG.5–AG.8 are deployed
- **Finding:** AG-03, AG-04. **Decision:** owner approves the restriction. **Depends on:** none.
- **Files:** `apps/finance/src/components/billing/AgreementActiveDialog.tsx`, `OneStudent.tsx`; cashier guide.
- **Change:**
  - hide "Override & generate" when the 409 carries `existingInvoiceId`;
  - the guide tells staff to bill covered and uncovered fees on separate invoices after the first agreement
    invoice of the term.
- **Contract / deploy:** FE only.
- **Acceptance:** Given an already-priced term, When the 409 dialog opens, Then only "View existing invoice"
  and "Keep agreement" are offered.
- **Tests:** vitest + Playwright mocked. **Rollback:** revert the FE.

### FIN-AG.1 · BE · Refuse implausible agreement dates
- **Finding:** AG-01. **Decision:** AG-D8. **Depends on:** FIN-AG.2 deployed (frontend first).
- **Files:**
  - `packages/shared-types/src/schemas/finance/billing-agreement.schema.ts`: `termDatesInvariant`;
  - `agreements.service.ts`: `assertAgreementInvariants`, applied on create, update, activate and version;
  - `common/errors/finance-errors.ts`.
- **Change:** 400 `AGREEMENT_DATE_OUT_OF_RANGE` when:
  - a date cannot be converted to BS (`gregorianToBs` throws, i.e. outside 1943-04-14..2034-04-13);
  - or a date is outside the school's today ±2 years;
  - or the term is longer than 400 days.

  Activation re-checks **stored** rows, so mis-dated drafts cannot activate. Already-active rows are not
  touched (they are reported by FIN-AG.3). The error counts in the EMF metric (FIN-0.10).
- **Contract / deploy:**
  - shared-types minor bump + backend pins in the same PR;
  - the frontend pin follows (FIN-8.11 pattern);
  - deploy `tenant-template-stack-basic`.
- **Acceptance:**
  - 2083-07-23..2083-12-30 → 400 and nothing written;
  - 2026-09-01..2027-06-30 → 201;
  - an existing mis-dated draft → activate 400.
- **Tests:** schema unit; service unit; matrix T26 (I). **Rollback:** revert + redeploy.

### FIN-AG.2 · FE · Agreement dates in the school's calendar
- **Finding:** AG-01. **Depends on:** none.
- **Files:** `components/billing/agreements/Step2Terms.tsx`, `Step3Review.tsx`; uses `@edforge/date-utils`
  `BSDateInput`.
- **Change:**
  - BS input when `calendarSystem = bikram_sambat`, AD echoed beside it, AD ISO sent;
  - shows the term length;
  - blocks the AG-D8 window client-side.
- **Acceptance:** Given a PABSON tenant, When the operator picks Kartik 23 2083, Then the payload carries
  2026-11-08 (the AD equivalent) and the review shows both calendars.
- **Tests:** vitest; Playwright mocked under `ne-NP`. **Rollback:** revert the FE.

### FIN-AG.3 · BE · Agreements data report (read-only)
- **Finding:** AG-01, AG-04, AG-05. **Depends on:** none.
- **Files:** `scripts/operations/finance-agreements-report.ts` (tag-gated, dry by design); a reconciliation
  check registered with the existing `reconcile()` module.
- **Change:** per school, list:
  - `AGREEMENT_DATE_OUT_OF_RANGE` rows;
  - active agreements that have never priced an invoice;
  - live catalog lines for a covered fee type issued to a covered student within the term
    (`CATALOG_LINE_UNDER_AGREEMENT`);
  - activation locks without a live active agreement.

  Output is sanitised counts plus ids for the operator only.
- **Acceptance:** on DynamoDB Local fixtures S4, S5 and S6, each is reported once.
- **Tests:** I (T34). **Rollback:** none needed (read-only).

### FIN-AG.4 · Ops · Pilot agreement remediation (owner-approved, no agent writes)
- **Finding:** AG-01. **Decision:** ADR-AG-3 rule 4; owner approval recorded on the PR.
  **Depends on:** AG.1–AG.3 deployed; FIN-AG.3 run on the pilot with owner approval.
- **Files:** `docs/operations/finance-agreements-remediation.md` (runbook).
- **Change:** for each mis-dated agreement:
  1. take a read-only snapshot;
  2. cancel it (frees its locks), with reason "dates entered in BS";
  3. recreate it with the AD dates converted from the BS ones, and have a second person activate it;
  4. list covered students' live catalog invoices for covered fees in the term;
  5. the school decides per invoice: cancel if unpaid, or charge adjustment (Concessions approver);
  6. run `reconcile()` before and after.

  **Nothing is migrated in place.**
- **Acceptance:** the report shows 0 out-of-range active agreements and 0 `CATALOG_LINE_UNDER_AGREEMENT`, or
  each remaining one is signed off. Reconciliation is 0.
- **Rollback:** the recreated agreement is cancelled; the original cancelled rows remain as evidence.

### FIN-AG.5 · BE · Already-priced covered fees are dropped, not refused (#753)
- **Finding:** AG-02. **Decision:** ADR-AG-1 rules 2–3, AG-D2. **Depends on:** FIN-AG.18 (tests first).
- **Files:**
  - `invoices.service.ts`: `planAgreementPricing`, `findExistingAgreementInvoice`, `persistInvoice`,
    `generateForBulkWorker`;
  - `billing-agreement.entity.ts`: term-lock key;
  - `bulk-generate-result.ts`.
- **Change:**
  - work out the priced (chain, feeType) set from live agreement invoices;
  - drop already-priced covered structures, with notice `ALREADY_PRICED_BY_AGREEMENT`;
  - price only unpriced `per_student` lines;
  - the term lock becomes per fee type (`ALL` for `fixed_total`), with the legacy key still checked;
  - refuse only when nothing is left to bill.
- **Contract / deploy:** additive notice code (shared-types). Deploy `tenant-template-stack-basic`.
- **Acceptance:** T05, T06, T07 pass; the FIN-2.24 `it.failing` flips to `it`.
- **Tests:** unit + I with `assertBooks`. **Rollback:** revert; legacy lock rows stay valid.

### FIN-AG.6 · BE+FE · Override cannot double-bill
- **Finding:** AG-03. **Decision:** AG-D4, ADR-AG-1 rule 5. **Depends on:** FIN-AG.0.
- **Files:**
  - `invoices.service.ts` (`planAgreementPricing` override branch, `:1949`, `:1979`);
  - `invoices.controller.ts`;
  - FE `AgreementActiveDialog.tsx`.
- **Change:**
  - an override when the chain already priced that fee type this term → 409 `AGREEMENT_ALREADY_PRICED`;
  - overrides run the period and annual guards;
  - the dialog states the consequence.
- **Acceptance:** T10 refused with nothing written; T11 bills the catalog price with a durable bypass row.
- **Tests:** unit, I, C, vitest. **Rollback:** revert.

### FIN-AG.7 · BE · Drafts in the activation conflict check; issuing a covered standard draft is refused
- **Finding:** AG-04. **Decision:** ADR-AG-1 rule 6. **Depends on:** none.
- **Files:** `agreements.service.ts` (`OPEN_INVOICE_STATUSES`, `findConflictingOpenInvoices`);
  `invoices.service.ts` `issue()` / `issueDraft()`.
- **Change:**
  - activation lists draft conflicts (flag `isDraft`);
  - issuing a catalog-priced draft whose covered fee types fall under an active agreement on its issue date →
    409 `AGREEMENT_COVERS_DRAFT` (bypass: `overrideAgreement` under AG.6 rules);
  - bulk issue reports these drafts as skipped.
- **Acceptance:** T12.
- **Tests:** unit + I. **Rollback:** revert.

### FIN-AG.8 · BE · Duplicate guards see agreement-priced fees
- **Finding:** AG-05. **Decision:** AG-D3. **Depends on:** FIN-AG.5.
- **Files:** `invoices.service.ts` `billedFeeIds`, `findBilledInYear`, `findDuplicateInvoice`, period claims.
- **Change:**
  - a live agreement line counts as billing its `suppressedFeeStructureIds` for its academic year and
    period;
  - after a cancel, re-billing at catalog → 409 `FEE_PRICED_BY_AGREEMENT`, naming the invoice.
- **Acceptance:** T13.
- **Tests:** unit + I. **Rollback:** revert.

### FIN-AG.9 · BE · Terms version, terms hash and approval on invoices
- **Finding:** AG-07, AG-08, AG-14, AG-15. **Decision:** AG-D5, AG-D6, ADR-AG-2. **Depends on:** FIN-AG.12.
- **Files:**
  - `billing-agreement.entity.ts`: `termsVersion`, `approvedAt`;
  - `agreements.service.ts`: versioning sets `approvedBy`, `approvedAt` and `termsVersion + 1`; maker-checker
    per AG-D6; family re-validated at activation; `getVersionHistory` paginates;
  - invoice entity / schema: `agreementTermsVersion`, `agreementTermsHash`, `agreementApprovedBy`,
    `agreementApprovedAt`;
  - `getProvenance`: pinned title + `verified | mismatch | missing_referent`.
- **Contract / deploy:**
  - new fields optional with read defaults (`termsVersion` derived from chain order; hash computed at read);
  - shared-types bump + backend pins; the frontend pin is a separate PR;
  - deploy `tenant-template-stack-basic`.
- **Acceptance:** T16, T17, T31.
- **Tests:** unit + I. **Rollback:** revert; the new fields are ignored by older readers.

### FIN-AG.10 · BE · Student agreement summary
- **Finding:** AG-06. **Decision:** AG-D7. **Depends on:** FIN-AG.5.
- **Files:**
  - `agreements.controller.ts`: `GET /finance/students/{studentId}/agreements/summary?schoolId=`;
  - `agreements.service.ts`;
  - `tenant-api-prod.json`, `route-map.json`, `npm run openapi:generate`.
- **Change:** a read-side summary per applicable or this-year agreement:
  - id, title, status, covered types;
  - this student's allocation or lines;
  - billed, paid and outstanding (from the chain's live invoices);
  - not yet billed.

  Permission per AG-D7 (redacted at `billing:view`). No posting and no stored state.
- **Contract / deploy:** handler (`tenant-template-stack-basic`) before route (`shared-infra-stack`). Expect
  401/403, never "Missing Authentication Token".
- **Acceptance:** T30, plus balance unchanged before issue.
- **Tests:** unit, C (authz-coverage row), I. **Rollback:** revert both stacks in reverse order.

### FIN-AG.11 · FE · Agreement card on the Student Account
- **Finding:** AG-06. **Depends on:** FIN-AG.10 deployed.
- **Files:**
  - `routes/billing/accounts/$studentId.tsx` → `components/billing/student-account/AccountAside.tsx`
    (+ new `AccountAgreementCard.tsx`);
  - `packages/finance-services` (service, hook, URL guard test).
- **Change:** UX review §3.2.
- **Acceptance:** T30 UI; no change to account figures.
- **Tests:** vitest + Playwright mocked; render-path smoke `dev:finance`. **Rollback:** revert the FE.

### FIN-AG.12 · BE · Durable audit rows for the agreement lifecycle
- **Finding:** AG-09. **Depends on:** none.
- **Files:** `agreements.service.ts` (inject `FinanceAuditService`; audit put in each transaction);
  `module-wiring.spec.ts`.
- **Change:**
  - `finance.agreement.created | updated | activated | versioned | cancelled` rows, with actor and
    before/after terms for financial changes;
  - included in the audit query (FIN-4.7).
- **Tests:** unit + I. **Rollback:** revert.

### FIN-AG.13 · FE · Out-of-range dates are never shown as BS 2000/01/01
- **Finding:** AG-10. **Depends on:** none.
- **Files:** `packages/date-utils/src/converter.ts` (`adToBS` returns `null` out of range; callers handle
  it); `apps/finance/src/utils/format-date.ts`.
- **Change:** AD date + "outside the supported calendar range" marker. Applies to every finance date.
- **Acceptance:** T27.
- **Tests:** vitest table. **Rollback:** revert.

### FIN-AG.14 · FE · Defined "Students covered" and version rows in the list
- **Finding:** AG-11. **Depends on:** none (uses the dashboard `agreementCoverage`).
- **Change:**
  - KPI "Students on active agreements" from the server;
  - superseded rows behind "Show history".
- **Acceptance:** T28. **Tests:** vitest. **Rollback:** revert.

### FIN-AG.15 · BE · Agreement detail: resolved students and related invoices
- **Finding:** AG-12. **Depends on:** FIN-AG.10.
- **Change:**
  - `GET …/agreements/:id` adds `students[]` (name, number, grade, `atSchool`), resolved through the student
    directory at read time, with unresolved ids marked as unresolved;
  - `GET …/invoices?agreementChainId=` filter;
  - list `search` also matches payer and title.
- **Tests:** unit + C. **Rollback:** revert.

### FIN-AG.16 · FE · Agreement detail redesign
- **Finding:** AG-12. **Depends on:** FIN-AG.15 (and FIN-AG.9 for terms and approver).
- **Change:** UX review §3.1, including an amend action that creates a version.
- **Tests:** vitest + Playwright mocked (T29). **Rollback:** revert.

### FIN-AG.17 · BE · Applicability date is the school's day
- **Finding:** AG-13. **Decision:** AG-D1 (whether the billing period should drive applicability).
  **Depends on:** none.
- **Change:**
  - D = `issuedDate`, or the school-local today (FIN-3.16 util), on `generate` and the bulk worker;
  - the preview explains when an agreement starts after D.
- **Tests:** unit with fake timers; T18. **Rollback:** revert.

### FIN-AG.18 · BE · Agreements billing integration suite
- **Finding:** all; the brief's "a mocked unit test alone is insufficient". **Depends on:** none (lands first;
  failing rows as `it.failing`).
- **Files:** `server/application/test/integration/finance-agreements-billing.integration.spec.ts`.
- **Change:** matrix T01–T34 on DynamoDB Local, with `assertBooks()` after every money step. Run by the
  finance-tests CI job (FIN-0.5).
- **Rollback:** none (test only).

## Sprint AG execution plan (owner decisions 2026-11-15)

### Decisions recorded
| ID | Decision | Status |
|---|---|---|
| AG-D6 | Activating an agreement, and every financial re-version, is **TenantAdmin only**. New `ConcessionAction` `agreement_activate`, enforced server-side. The rule is documented in ADR-AG-3 as deliberately strict and **open to revisiting** (the policy review's Principal-or-TenantAdmin option is the recorded alternative). Draft create/edit stays at `billing:manage`; cancel needs `billing:manage` plus a reason | Owner decision |
| AG-D9 | Read-only pilot checks are authorised, and done (Deployer Part B, 2026-11-15) | Closed |
| AG-D11 | No external accountant for now; best engineering judgement. V1 **refuses activating an agreement that covers a fee type whose school fee structure carries a non-zero tax rate**. Education fees are treated as untaxed (VAT Schedule 1, secondary sources). So the 0% outcome stands only where it is already true, and nothing is silently stripped of tax. Agreement lines keep 0% | Owner decision (best judgement) |
| AG-D3, D4, D5 | Adopted as the policy review recommends: no catalog re-billing while an agreement invoice covers the fee and period; no override once the term is priced, and every override carries a typed reason; a `termsVersion` and terms hash are pinned on invoices | Engineering decision |
| AG-D2, D7, D8 | Adopted as the policy review modifies them: every agreement line carries its fee type, and a multi-fee fixed total needs an operator split; the summary is visible to finance staff with `billing:view`, full terms at `billing:manage`; hard date rules (BS-convertible, from < to, ≤ 400 days, not already ended), with ±2 years a warning only | Engineering decision |
| AG-D1, D10 | **Pending the pilot questionnaire** (Appendix A of the policy review). Interim: bill once per agreement window, and one active agreement per student. Neither interim choice can double-bill | Pending school |

### Waves
Each wave runs: **local gates → Deployer full gate → internal-dev deploy and smoke → owner go → prod (same stack, same tree) → post-deploy checks.**

**Wave 1: stop new damage and make the data visible**
- AG.18 integration-suite skeleton. Lands first; known-bad rows are `it.failing`.
- AG.1: the backend refuses implausible dates (the D8 rules).
- AG.2: BS date input in the wizard.
- AG.13: no silent BS 2000/01/01 anywhere.
- AG.0: the interim override restriction.
- AG.3: the read-only data report and reconcile check.

**Wave 1b: pilot data correction (FIN-AG.4, owner-run, after Wave 1 is live)**
1. AG.3 report on the pilot, read-only, as a snapshot.
2. For each of the six active mis-dated agreements: cancel with reason "dates entered in BS". Recreate with AD dates converted by `bsToGregorian` from the stored BS values. The recreated agreement is activated by the **TenantAdmin**.
3. The one agreement already billed at catalog (one invoice, three covered lines): the school decides whether to cancel and re-bill if unpaid, or to apply a charge adjustment. The runbook records the decision.
4. AG.3 report and `reconcile()` again. Target: 0 out-of-range active agreements, and every `CATALOG_LINE_UNDER_AGREEMENT` signed off.

Until step 2 is done, the school should not generate invoices for the covered students.

**Wave 2: billing correctness**
- AG.5: drop already-priced fees instead of refusing; closes #753.
- AG.6: override cannot double-bill, and needs a reason.
- AG.7: drafts are in the conflict check.
- AG.8: duplicate guards see agreement-priced fees.
- AG.9: `termsVersion`, terms hash and approver recorded on invoices.
- TenantAdmin-only activation (D6).
- Taxed-fee-type refusal (D11).
- AG.17: applicability uses the school's day.
- AG.18 must be fully green, with no `it.failing`.

**Wave 3: visibility and UX**
- AG.10: student agreement summary endpoint.
- AG.11: agreement card on the Student Account, with "billed / not yet billed" and no effect on the balance.
- AG.14: defined counts (active-only "Students covered").
- AG.15 / AG.16: detail page with resolved names, links and related invoices.
- AG.12: durable lifecycle audit rows.

**After the school's answers:** AG-D1 instalments and AG-D10 multiple agreements, only if needed.

### Verification per wave
| Layer | What runs |
|---|---|
| Unit | Resolver, planner, date rules, approver guard and tax guard, with table tests |
| Integration (DynamoDB Local) | `finance-agreements-billing.integration.spec.ts`: matrix T01–T34. `assertBooks()` after every money step. Every generation path (single, preview, bulk preview, bulk worker, enrollment) gives the same result |
| API / contract | `lint:routes`, `openapi:check` for any new route. Shared-types schemas for the summary, `termsVersion` and the date errors. 400/409 codes are asserted |
| Security | Parent, Student and Staff cannot read terms. A non-TenantAdmin activation gets 403. Cross-school student references get 400. Cursor and id tampering get 400 |
| Frontend | Vitest + MSW for the wizard BS input, the 409 dialog, the account card and the detail page. A Playwright spec covers create → activate → preview → issue → account card, mocked |
| Internal-dev smoke (Deployer) | Scripted rerun of Part A: a BS-typed date is refused; with correct dates the preview is agreement-priced; issue one invoice; the account card shows "billed"; the AG.3 report is clean; `reconcile()` = 0. Cleanup cancels the test agreement |
| Pilot | Read-only only: the AG.3 report before and after Wave 1b. Signed-in UI check that each repaired agreement shows correct AD and BS dates and that the account card appears (Wave 3) |
| Gate | The FIN-10.5 checklist risk row "AG-01–AG-06" closes when Waves 1–3 are verified and AG.4 is signed off |

## Gate impact (FIN-10.5)

Agreements are on (`BILLING_AGREEMENTS_ENABLED = "true"`) and in pilot use, so the go-live checklist gains a
§1 risk row: **"AG-01–AG-06 agreement pricing and visibility"**.

**Before production approval, one of these must hold:**
1. **AG.0–AG.9, AG.10–AG.11 and AG.18 are deployed and verified**, AG.4 is signed off for the pilot, and
   the FIN-AG.3 report is clean; **or**
2. **feature restriction:** with owner sign-off, agreements are declared unsupported for go-live. The pilot's
   agreements are cancelled with the school and covered students are billed by the fee structure with manual
   concessions. Nothing new is activated.

   Turning `BILLING_AGREEMENTS_ENABLED` off alone is **not** sufficient. It stops agreement pricing but
   leaves agreement-priced invoices and the school's expectation in place.

Also:
- The checklist's §4.2 (`it.failing`) counts the agreement `it.failing` cases until FIN-AG.5–AG.8 land.
- Can follow go-live: AG.12–AG.17.

**Cross-module dependencies:**
- Platform Core: payer/guardian identity (ADR-AG-4; nothing scheduled).
- Academics: the student directory for name resolution (already used by #892 search).

**Owner decisions needed:** AG-D1 … AG-D10 ([billing rules §7](FINANCE_AGREEMENTS_BILLING_RULES.md#7-open-policy-decisions-owner)).

**Pending policy review:** AG-D1 … AG-D11 are reviewed in
[FINANCE_AGREEMENTS_POLICY_DECISION_REVIEW.md](FINANCE_AGREEMENTS_POLICY_DECISION_REVIEW.md) (proposed, not
approved). The tickets above are unchanged until the owner decides.

---

# Later (roadmap, not scheduled)

| Item | Note |
|---|---|
| Credit on account, advance payments (D-1) | Unlocks cancelling paid invoices and overpayment |
| Online gateways | Prerequisites: transactional sweep completion (F-02), Khalti `pidx` bound to its session, refunds through the gateway, a scoped Parent pay permission |
| Chart of accounts, GL / ERP export | Ledger entry types already map to journals (§4.5) |
| Cheque clearing and dishonour (D-5) | Today: record as completed, void on bounce |
| Period close (D-4) | |
| Withdrawal and transfer billing (D-7) | Only drafts are cancelled today |
| Late fees, recurring billing, VAT numbering (D-6, D-8) | |
| Integer-paisa storage | S0/S3 round at every accumulation |
| Structured billing-period picker | Needs a canonical key that also maps legacy free-text periods |
| Refund method and voucher | §4.3 |
| Implementing the immutability ADR (FIN-4.10) | |

---

## Review applied (revision 2)

- Demos run locally, then on internal-dev only after the human gate (that tenant is on the production
  stack).
- S-01 moved to a hotfix sprint, with a forensic check.
- The JWT check was rewritten: no admin group exists; it is phased warn → backfill → enforce.
- Frontend-first rollout for every newly required field; the idempotency interceptor already requires
  its header.
- Corrected shared-types publish order; new routes deploy the handler before the route.
- Infeasible tasks rewritten: fee-structure delete is now always soft; invoice-number uniqueness is
  split into three tasks; a missing account on the cancel path is an error; adjustment conditions are
  computed in the app.
- The staff guard became an allowlist; already-gated routes dropped; FIN-1.3 extends the existing
  authz-coverage gate instead of a new reflection spec.
- Large tasks split (audit rows, money, amounts, adjustments, PDF, approvals, scheduled reconciliation,
  rehearsal).
- Added:
  - pilot impact report;
  - random-sequence invariant test;
  - unsupported discount-rule refusal;
  - U-7 and U-8 spikes;
  - immutability ADR;
  - backfills with checks;
  - kill switches;
  - an error-code metric;
  - a cashier runbook;
  - the payments summary including `partially_refunded`;
  - dashboard date keying.
- F-18 moved to S2.
- The audit trail lands before the correction flows.
- Credit-note apply and part-paid write-off are conditional on decisions.
- The structured period picker moved to Later.
- Existing issues are linked, not duplicated: #469, #505, #507, #536, `edforge-saas-frontend#371`,
  `edforge-saas-frontend#374`.
