# Finance policy decisions — V1

**Status:** ACCEPTED by the owner on 2026-11-12. The owner confirms or changes each row in review; the PR that merges this file
is the decision record.
**Context:** [production readiness plan](../FINANCE_PRODUCTION_READINESS_PLAN.md) task FIN-0.1;
evidence in [the finance audit](../EDFORGE_FINANCE_MODULE_AUDIT.md) §12.

Each decision gives today's behaviour, the proposed V1 rule, and the plan tasks that implement it.
"Later" means the behaviour stays as it is today and the item moves to the roadmap.

## Decided for V1

### D-2 — Cancelling an invoice that has payments

- **Status:** Accepted (owner, 2026-11-12).
- **Today:** a part-paid invoice can be cancelled. The unpaid remainder is reversed and the money already
  collected stays with the school, with no credit and no warning (audit F-18). A paid invoice cannot be
  cancelled.
- **Proposed:** an invoice holding payments (`amountPaid > 0`) cannot be cancelled. The cashier voids or
  refunds the payments first, then cancels. This needs no credit-balance feature.
- **Implements:** FIN-2.22 (backend), FIN-2.23 (frontend).

### D-3 — Two refund modes

- **Status:** Accepted (owner, 2026-11-12).
- **Today:** a refund only undoes a payment, so the refunded amount becomes due again (audit F-01).
- **Proposed:** two explicit modes.
  - **Price reduced:** lower the charge and return the difference. The balance is unchanged.
  - **Return money:** the charge stands and the amount becomes due again.
  - The cashier chooses the mode; the dialog states the consequence of each.
- **Amended (owner, 2026-11-13):** "price reduced" is a concession, so it needs a Principal or
  TenantAdmin (see [Concessions](#concessions)). Finance staff keep "return money".
- **Implements:** FIN-3.7 (interim warning), FIN-5.4–5.8.

### D-4 — Posting date, effective date, backdating

- **Status:** Accepted (owner, 2026-11-12).
- **Today:** the ledger is dated the day an entry is keyed. A payment's `paidDate` is free text.
- **Proposed:**
  - Ledger entries stay dated by posting day, in the school's timezone. Statements and periods follow
    posting dates.
  - `paidDate` must be a real date, not in the future. It is shown on receipts.
  - Opening balances also carry an effective (`asOf`) date, shown on statements.
  - A backdating window is a tenant setting, **off** by default.
  - No period close in V1.
- **Implements:** FIN-3.1–3.3, FIN-3.16, FIN-6.4, FIN-8.4.

### D-9 — Write-off

- **Status:** Accepted (owner, 2026-11-12).
- **Today:** only `overdue` invoices can be written off, by anyone with `billing:edit`, with no reason.
- **Proposed:**
  - Write-off is allowed from `overdue` and `partially_paid`, for the unpaid remainder only, with a
    reason.
  - Approvers: Principal or TenantAdmin.
  - Classified as bad debt (`write_off` entry type) until a chart of accounts exists.
- **Amended (owner, 2026-11-13):** the approver rule covers **every** write-off, from any status, not
  only a part-paid one. Cancelling an `overdue` invoice needs the same approver, since it otherwise
  writes off the debt under another name. A void or refund with money on a `written_off` invoice also
  needs it, because that leg lowers the balance too. See [Concessions](#concessions).
- **Implements:** FIN-5.2, FIN-5.3, FIN-5.10.

### D-10 — When an opening balance may be set

- **Status:** Accepted (owner, 2026-11-12).
- **Today:** at any time, on any account, even one with EdForge history (audit F-13).
- **Proposed:**
  - Set freely while the account has no issued invoice or payment.
  - On an account with history, require explicit confirmation (`confirmExistingHistory`) and a note.
  - Never allow a revision below what has already been collected.
- **Implements:** FIN-6.1–6.3, FIN-6.6.

### D-11 — Statement detail shown to parents

- **Status:** Accepted (owner, 2026-11-12).
- **Today:** two net totals ("Charges", "Payments received"), and two figures both called "carry-forward".
- **Proposed:**
  - Show gross charges, adjustments, write-offs, gross receipts, voids and refunds separately.
  - Label "Balance brought forward" and "Previous dues not yet paid".
  - Print a negative closing balance as "Credit".
- **Implements:** FIN-8.1–8.4.

### D-12 — Audit retention and immutability

- **Status:** Accepted (owner, 2026-11-12).
- **Today:** money movements write no audit row. Finance logs are kept for one month.
- **Proposed:**
  - Every ledger-changing operation writes an audit row in the same transaction.
  - Audit rows and finance logs are kept for 7 years (a common requirement for financial records;
    confirm the local legal minimum).
  - The immutability mechanism is chosen in an ADR (FIN-4.10).
- **Reading the rows:** one money action has one row that carries its amount. A price-reduced refund
  (D-3) also writes `invoice.charge_adjusted` on the invoice's own trail, marked
  `after.derivedFrom: 'payment.refunded'`. Its amount is the same money as the `payment.refunded`
  row, so a report that adds up audit amounts skips rows with `derivedFrom`: summing both counts the
  refund twice.
- **Implements:** FIN-4.1–4.11.

### D-13 — A separate non-production stack

- **Status:** Accepted (owner, 2026-11-12).
- **Today:** the internal-dev tenant runs on the production stack.
- **Proposed:**
  - V1 validates locally (DynamoDB Local + integration suites), then on internal-dev after the human
    gate.
  - A separate non-prod stack is a roadmap item; revisit before the second school.
- **Implements:** plan "Rules" §1.

### Finance-staff roles

- **Status:** Accepted (owner, 2026-11-12).
- **Today:** finance write routes deny only Parent and Student; Staff and Teacher can reach some of them
  (audit S-02, S-03).
- **Proposed:**
  - Finance staff = TenantAdmin, Principal, VicePrincipal and Accountant at the school.
  - Everyone else is denied school-wide finance data and finance writes.
  - Parents keep their own child's statement and invoices.
- **Implements:** FIN-1.0–1.5, FIN-1.11.

### Refund approval

- **Status:** Accepted (owner, 2026-11-12).
- **Today:** a refund request can be approved by its requester, and a refund never checks a request
  (audit S-05).
- **Proposed:**
  - Self-approval is always refused.
  - A tenant setting `REFUND_APPROVAL_ENABLED` (default **off**) with a threshold (suggested NPR 5,000);
    when on, larger refunds need a request approved by another finance-staff user.
- **Implements:** FIN-7.1–7.6.
- **Where it lives (FIN-7.3):** workspace settings `policies.refundApprovalEnabled` and
  `policies.refundApprovalThreshold` (tenant currency; absent means 0), changed by a TenantAdmin with
  `PATCH /tenants/:tenantId/settings` and readable by any tenant user at `GET /tenants/my/settings`.
  - Finance re-reads it within a minute.
  - The threshold counts per payment: the refunds already made on the payment without a request, plus
    this one. Ten refunds of 5,000 on one payment cannot pass a 5,000 threshold.
  - When identity cannot answer, finance uses the last value it read for the tenant (up to 24 hours
    old, logged as `refund_approval_policy.stale`). With no value in that instance, refunds up to
    NPR 5,000 on the payment go through and larger ones are refused with 503
    `REFUND_APPROVAL_POLICY_UNAVAILABLE`.
  - The approver must differ from the requester and from the user who makes the refund, whether the
    setting is on or off.
  - A refund for less than the approved amount still completes the request. The rest is not
    refundable from that request; a further refund needs a new request.
  - A request refunded without its id is closed by `POST /refunds/:id/complete`. That claims one refund
    on the payment, made without a request, that covers it, so one refund closes at most one request.
    An approval whose money was already returned this way cannot be used to refund again.
  - Before the setting is switched on for a tenant, the owner runs
    `scripts/operations/finance-close-legacy-refund-requests.ts` (dry run first, then `--apply`) to
    close that tenant's requests refunded before FIN-7.2.
- **Accepted V1 gaps (owner to confirm):**
  - Splitting across payments: the threshold is per payment, so refunds on several payments of one
    family are not added together.
  - Voids are not covered: voiding a payment returns its full amount without a refund request. Voids
    keep their own controls (the concession rule on written-off invoices).

### Credit-note apply

- **Status:** Accepted (owner, 2026-11-12); amended (owner, 2026-11-13).
- **Today:** disabled by owner decision on 2026-11-10.
- **Proposed:** stays disabled until `amountCredited` exists (FIN-5.4). Re-enable in Sprint 5 only if
  confirmed here.
- **Amended (owner, 2026-11-13):** re-enabled with controls, behind `FINANCE_CHARGE_ADJUSTMENTS_ENABLED`.
  - Create: Principal or TenantAdmin (a concession). V1 types only: `scholarship`, `grant`, `fee_waiver`.
  - Apply: `billing:manage` (Accountant, Principal, TenantAdmin), with a required `idempotencyKey`. A
    retry replays, checked before the note's status and balance.
  - The note applies only between its `effectiveDate` and `expiryDate` (the school's today), and only
    to an invoice in its own currency.
  - The switch is flipped as soon as these controls are deployed, with no watch period.
- **Implements:** FIN-5.11.

### Concessions

- **Status:** Accepted (owner, 2026-11-13).
- **Today:** a part-paid write-off needs a Principal (D-9). Every other way of lowering what a family
  owes is open to any finance-staff user.
- **Rule:** any reduction of what a family owes **without cash** needs a Principal at the school or a
  TenantAdmin, whatever the amount:
  - every write-off, from any status;
  - every charge adjustment;
  - a `price_reduced` refund;
  - creating a credit note;
  - cancelling an `overdue` invoice;
  - a void or refund with a leg on a `written_off` invoice.
- **Finance staff keep:** payments; voids and refunds on live invoices; `return_money` refunds;
  cancelling an issued, not-yet-due invoice; applying a credit note that a Principal created.
- **Refusal:** 403 `APPROVER_REQUIRED`, with `params.action` naming the concession (`write_off`,
  `cancel_overdue`, `charge_adjustment`, `price_reduced_refund`, `credit_note_create`,
  `reversal_on_written_off`). Refusals count in the `FinanceDomainError` metric.
- **Implements:** the Sprint 5 review fixes (FIN-5.5–5.11).

## Deferred to Later (today's behaviour stands)

**Status:** deferral accepted (owner, 2026-11-12).

| Decision | Today | Later work |
|---|---|---|
| D-1 Credit on account, advance payments | A payment above invoice + previous dues is refused | Credit balance as a liability |
| D-5 Cheques | Recorded as completed on receipt; a bounced cheque is voided | Pending → cleared → dishonoured lifecycle |
| D-6 Gapless numbering | Numbers can be consumed by drafts and rolled-back payments | Required only if VAT invoices are issued |
| D-7 Withdrawal and transfer | Only drafts are cancelled | Pro-rating or cancellation rules for issued invoices |
| D-8 Accounting basis and tax | Accrual at issue; agreement lines carry 0% tax | Chart of accounts, VAT treatment |
