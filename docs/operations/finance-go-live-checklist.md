# Finance go-live checklist (FIN-10.5)

**Plan:** [production readiness plan](../finance/FINANCE_PRODUCTION_READINESS_PLAN.md), Sprint 10.
**Source of the items:** [finance audit §13](../finance/EDFORGE_FINANCE_MODULE_AUDIT.md#13-next-engineering-steps).
Every item there appears below.
**Decisions:** [finance-policy-v1](../finance/decisions/finance-policy-v1.md).
**Validation:** owner sign-off at the end of this file.

**State as written:** 2026-11-14. In production (main == prod) are Sprint H and Sprints 0–6. Not deployed:
- Sprint 8: deploy PRs #851 and #852;
- Sprint 9: PRs #854–#861, #863, #865, #867 and #869; deploy PRs #871–#873;
- Sprint 10: #862, #864, #866, #868, #870 and the review fixes;
- Sprint 7: **parked**; the owner intends to defer it to a future release. Drafted: #834 (FIN-7.1),
  #836 (FIN-7.2), #837 (FIN-7.3), #841 (review fixes), #839 (deploy), #853 (FIN-7.1 standalone), and
  #833 (FIN-7.7, the authorizer `GetApiKey` grant).

Before sign-off, update each status, and each kill-switch's live value, from the deployed state.

Status values: **done** (in production, with evidence), **pending** (work or a run is still needed;
the next step is named), **accepted-risk** (the owner accepts it for go-live; it needs a signature in
the sign-off table).

Evidence numbers are PRs and issues in `shoaibrain/edforge` unless marked FE
(`shoaibrain/edforge-saas-frontend`). A deploy PR is the deploy record; its entry date in
[docs/deploys/INDEX.md](../deploys/INDEX.md) is where a sanitised summary goes.

---

## 1. The five most significant verified risks (audit §13)

| # | Risk | Status | Evidence | Next step / note |
|---|---|---|---|---|
| 1.1 | S-01 | done; verification pending | FIN-H.1 #712, forensics #713/#721, deploy #714 (Sprint H, in prod since 2026-11-13). Defence in depth: FIN-1.6/1.8 #701/#703 (in #710), behind `AUTH_CLAIM_CHECK` | Owner verifies S-01 separately; run the IAM and API checks of FIN-10.3 (#866) and attach [the report](finance-security-verification-report.md). Forensics outcome is recorded by the owner |
| 1.2 | S-02 Parents can create discount rules, fee structures, credit notes, refund requests | done; verification pending | FIN-1.1/1.2 #695/#696, FIN-1.9 #709 (Parent loses `billing:create`), FE FIN-1.10; deploys #710, #711 | FIN-10.3 "parent" check over every staff write route (#866) |
| 1.3 | F-01 A refund cannot reduce a charge | done | FIN-5.4 #808, 5.5 #809, 5.7 #811, route 5.6 #814; deploys #816, #817; switch on #825 | Exercised by the rehearsal (#864), in both refund modes |
| 1.4 | F-08 / F-09 Negative and over-billed invoices | done | FIN-2.1 #757, 2.2 #759, 2.3 #735, 2.4 #736; deploys #758, #765 | — |
| 1.5a | S-04 No durable audit record | done (rows); immutability pending | FIN-4.1–4.7 #793–#799, retention 7 years #802, deploys #804/#805; ADR #801 | Implementing the immutability ADR is #800 (roadmap: "Later") |
| 1.5b | S-05 The refund approval workflow gates nothing; no segregation of duties | **deferred to a future release (owner decision pending sign-off)** | Sprint 7 parked: #834 (7.1), #836 (7.2), #837 (7.3), #841 (review fixes), #839 (deploy), #853 (7.1 standalone), all drafted | **V1 mitigation:** refund requests and their approval are not used in the UI. A refund is recorded directly by finance staff, with an audit row in the same transaction naming the actor (FIN-4.3 #795, deployed #804), and is listed in the audit query (FIN-4.8 #803). Self-approval of a refund request is still not refused, so the request routes stay unused. Sign below |
| 1.5c | S-06 Cancel and write-off need only `billing:edit` and no reason | done | FIN-5.2 #807, 5.3 #815, 5.10 #812; approver rule (Concessions policy); deploys #816, #827 | The rehearsal (#864) checks an Accountant is refused a write-off |

## 2. Invariants EdForge must always enforce (audit §13)

"Checked by" names the reconciliation check (`scripts/operations/finance-balance-reconciliation.ts`)
and the test helpers: `assertBooks` (FIN-0.4 #687) and the property test (FIN-0.7 #690).

| # | Invariant | Status | Enforced by | Checked by | Next step |
|---|---|---|---|---|---|
| 2.1 | `balance = Σ(ledger debit − credit)` | done | Version-checked transactions; FIN-3.10 #776 (paisa) | `LEDGER_VS_BALANCE`, `assertBooks` | A sustained zero from the scheduled run (FIN-9.3 #855; see 4.4) |
| 2.2 | `balance = Σ amountDue(live posted) + opening remaining` | done | FIN-5.4 #808 (`amountCredited`), FIN-2.22 #762 (no cancel with money) | `DOCUMENTS_VS_BALANCE`, `assertBooks` | As 2.1 |
| 2.3 | `amountDue = max(0, grandTotal − amountPaid − amountCredited)`; 0 when dead | done | FIN-5.4 #808, FIN-5.5 #809 | `INVOICE_IDENTITY`, `ADJUSTMENTS_VS_CREDITED`, `CREDIT_NOT_REFLECTED` | — |
| 2.4 | `0 ≤ openingBalanceSettled ≤ openingBalance`; counter = Σ previous-balance legs | done | FIN-3.12 #777, FIN-6.1 #818 | `OPENING_COUNTER`, `OPENING_LEGS_VS_COUNTER` | — |
| 2.5 | `payment.amount = Σ applications`; `Σ refunds ≤ payment.amount` | done | FIN-3.11 #775, FIN-3.6 #774, FIN-3.4 #772 | Unit and integration specs; `assertBooks` | — |
| 2.6 | `totalPaid = Σ completed − voids − refunds`; never moved by a non-cash event | done; historical rows pending | FIN-3.10 #776, FIN-6.2 #819 (a downward revision is a negative debit) | `assertBooks` TOTAL_PAID; `OPENING_REVISION_AS_CREDIT` (#822) | Dispositions for rows written before FIN-6.2: FIN-9.7 #865 |
| 2.7 | One `invoice` debit per live issued invoice; every dead posted invoice reversed | done in code; baseline pending | FIN-2.15 #747, FIN-2.16 #749, cancel reversal (#502) | `INVOICE_NOT_POSTED`, `CANCELLED_STILL_OWED`, `REVERSAL_WITHOUT_DEBIT` | Remediate the cancelled-invoice baseline: FIN-9.1 #863 |
| 2.8 | Ledger rows never updated or deleted; every reversal references its original | pending | By code convention; ADR #801 (S3 Object Lock, compliance mode) | Code review; `REVERSAL_WITHOUT_DEBIT` | #800 implements the ADR (roadmap). Until then: **accepted-risk**, with signature below |
| 2.9 | Every amount whole paisa; every line and total ≥ 0 | done (arithmetic); storage accepted-risk | FIN-0.8 #683, FIN-3.10–3.15 #776–#781, FIN-2.2 #759, FIN-2.14 #742 | `SUB_PAISA_STORED` (#783) | Integer-paisa **storage** is on the roadmap ("Later"); amounts are stored as two-decimal rupees |
| 2.10 | A statement's closing = invariant 2.1 at its end date; regenerating gives the same figures | pending | FIN-8.1–8.4 #842–#845 (deploys #851, #852, not deployed) | The rehearsal checks every statement after every correction, including a regenerated copy (#864); accountant review FIN-10.4 (#868) | Deploy Sprint 8, run the rehearsal on internal-dev, complete FIN-10.4 |
| 2.11 | Every ledger row has an audit record naming the actor; no financial row is readable or writable outside its tenant | done (audit); isolation verification pending | FIN-4.1–4.7 #793–#799; tenant id from the token only (audit §8) | Audit query FIN-4.8 #803; FIN-10.3 cross-tenant, cross-school and IAM checks (#866) | Run FIN-10.3 |

## 3. Necessary architectural changes (audit §13)

| # | Change | Status | Evidence |
|---|---|---|---|
| 3.1 | Charge-adjustment field on invoices | done | FIN-5.4 #808 (`amountCredited`, read default 0), FIN-5.5 #809 (`adjustments[]`) |
| 3.2 | Integer money | done (arithmetic); storage accepted-risk | FIN-0.8 #683 (`money` in whole paisa), FIN-3.10–3.12 #776, #775, #777. Storage stays two-decimal rupees (roadmap) |
| 3.3 | Durable audit rows | done | Sprint 4, #793–#799, deploys #804/#805 |
| 3.4 | A credit balance (only if D-1 is yes) | accepted-risk (not needed in V1) | D-1 deferred to Later (finance-policy-v1). Overpayment is refused today |

## 4. Evidence required before real school money (audit §13)

| # | Evidence | Status | Evidence link | Next step |
|---|---|---|---|---|
| 4.1 | Deployed identity configuration inspected and S-01 closed | done; verification pending | #714 (deployed 2026-11-13; forensics #713/#721 run at that deploy) | Attach the FIN-10.3 report (#866) |
| 4.2 | All `it.failing` markers removed, with the tests passing | pending: 1 left | `finance-audit-characterization.integration.spec.ts`: only **F-02** (an online payment confirmed by the sweep) is still `it.failing` | F-02 matters only with online gateways on. Go-live with gateways off (§5), and sign F-02 as accepted-risk until the gateway prerequisites (roadmap) are done |
| 4.3 | Finance unit and integration suites green in CI on every change | pending | Workflows exist: FIN-0.3 #688, FIN-0.5 #689 (`.github/workflows/finance-tests.yml`) | GitHub Actions is blocked by account billing (owner). Until then the evidence is the local gates in each PR and the Deployer's full run on the deploy tree |
| 4.4 | Reconciliation zero on non-production for a sustained period, with an explanation for every historical row | pending | Script with all checks (Sprints 0–6); scheduled read-only run FIN-9.3 #855 (default off: `CDK_PARAM_FINANCE_RECONCILIATION_SCHEDULE`); baseline FIN-9.1 #863; dispositions FIN-9.7 #865; Sprint 9 deploy PRs #871–#873. Known: `PAID_AT_INVALID` = 2 at the CP6 deploy | Land Sprint 9, enable the schedule for internal-dev, record the dispositions, and agree the length of "sustained" (owner) |
| 4.5 | A full term rehearsed on a non-production tenant (bill, collect, refund, adjust, write off, year-end), with statements checked by a school accountant against an independent spreadsheet | pending | Rehearsal scripts FIN-10.1 #862, FIN-10.2 #864 (passing on DynamoDB Local); accountant materials FIN-10.4 #868 | After Sprint 8 is deployed: run the rehearsal on internal-dev (owner), add its summary to `docs/deploys/INDEX.md`, then complete [the accountant review](finance-accountant-review.md). **Year-end:** no period close in V1 (D-4), and the rehearsal does not cover a year rollover. Sign it as accepted-risk, or add a year-end step first |
| 4.6 | Written answers to D-1 … D-12 | done | [finance-policy-v1](../finance/decisions/finance-policy-v1.md), accepted 2026-11-12 (#693), amended 2026-11-13 (Concessions) | — |

## 5. Kill switches

Read each live value from the deployed configuration before sign-off. "In repo" is `main` as written.

| Switch | Where | In repo | Go-live state | Flip |
|---|---|---|---|---|
| `FINANCE_CHARGE_ADJUSTMENTS_ENABLED` | Finance function env, `server/service-info.txt` | `"true"` (#825, live 2026-11-13) | on | Set `"false"`, deploy `tenant-template-stack-basic`. Adjustments, price-reduced refunds and credit-note apply then answer 404 `CHARGE_ADJUSTMENTS_DISABLED`. Rows already written stay valid |
| `PUBLIC_FINANCE_CHARGE_ADJUSTMENTS` (FE) | Vercel build env | owner-set | on with the API flag | Unset it and redeploy the FE, *before* turning the API flag off |
| `AUTH_CLAIM_CHECK` (`off` / `warn` / `enforce`) | Service env (`libs/auth`, FIN-1.6/1.8) | not set, so `off` | owner decision: plan is warn → backfill (FIN-1.7 #702) → enforce | Set `CDK_PARAM_AUTH_CLAIM_CHECK` in the operator `.env` and deploy `tenant-template-stack-basic` ([runbook](../alpha-launch/tenant-isolation-enforce-rollout.md#production-switch-to-enforce-runbook)). Back to `warn` or `off` the same way |
| `CDK_PARAM_AUTHORIZER_ISSUER_CHECK` (`warn` / `enforce`) | Operator `.env`, `shared-infra-stack` (FIN-H.3 #728) | default `warn` | owner decision: `enforce` once the mismatch count has stayed at 0 | Change `.env`, deploy `shared-infra-stack` |
| Refund approval (`REFUND_APPROVAL_ENABLED`, per tenant) | Sprint 7 (FIN-7.3 #837) | **not in main** (Sprint 7 parked) | n/a until Sprint 7 ships | See 1.5b |
| Online gateways | `DISABLE_PAYMENT_SWEEP=true` in `service-info.txt`; the sweep schedule is DISABLED; FIN-9.8 #860 pins the adapters unregistered (Sprint 9) | off | **off** | Must stay off at go-live: F-02 is open, and its prerequisites are on the roadmap. Do not enable a school's gateway (`PUT …/payment-gateways/:gateway`) |
| `CDK_PARAM_FINANCE_RECONCILIATION_SCHEDULE` | Operator `.env`, `tenant-template-stack-basic` (FIN-9.3 #855; Sprint 9, not deployed) | not `true`, so the daily schedules synthesize DISABLED | on, after Sprint 9 is deployed | Set `true` (or unset to turn off) in `.env`, deploy `tenant-template-stack-basic`. Read-only: off loses only the metric |
| `CDK_PARAM_FINANCE_RECONCILIATION_TENANTS` | Operator `.env` (FIN-9.3 #855) | empty, so no schedules | internal-dev first, then the pilot tenant | A comma-separated tenant list in `.env` (never committed), deploy `tenant-template-stack-basic` |
| `CDK_PARAM_FINANCE_ALARMS` | Operator `.env` (FIN-9.4 #857, FIN-9.10 #861) | not `true`, so no alarm is created | **owner decision**: the account's alarm budget (10) is full | Free or buy alarm slots, set `true`, deploy `tenant-template-stack-basic`. Unset it to remove the alarms |
| `CDK_PARAM_OPERATOR_TOPIC_ARN` | Operator `.env` | owner-set | the ops topic, so alarms and job failures (FIN-9.5) notify | `.env`, deploy `tenant-template-stack-basic` |
| Refund idempotency key | FIN-3.8 #784 (deploy #791) | required (no toggle) | required | — |
| `BILLING_AGREEMENTS_ENABLED` | Finance function env, `server/service-info.txt` | `"true"` | on (owner to confirm) | `"false"` makes generation take the standard fee path (agreement pricing is skipped; existing invoices keep their lines). Deploy `tenant-template-stack-basic` |
| `DISABLE_RECURRING_BILLING`, `DISABLE_OVERDUE_DETECTION`, `DISABLE_BILLING_RECONCILIATION` | `server/service-info.txt` (`"true"`); the scheduled function's copy is forced to `"false"` (`server/lib/tenant-template/finance-schedules.ts`) | in-process timers off; the EventBridge schedules run the jobs (`enabled: true`) | jobs run on their schedules | These flags do **not** stop the scheduled jobs. To stop one, disable its schedule in `FinanceSchedules` and deploy `tenant-template-stack-basic`. Disabling it in the console is an emergency step only, with owner approval, and the code must follow |
| `DISABLE_STALE_JOB_SWEEPER` | Finance function env | not set, so the sweeper runs | on | Set `"true"` in `service-info.txt`, deploy `tenant-template-stack-basic`. Stale `running` bulk jobs are then left as they are |
| `JOBS_TRANSPORT` | `server/service-info.txt` | `"sqs"`; the worker function always uses `sqs` | `sqs` | Any other value runs bulk jobs in process with the in-memory school lock. Do not change it in production without a bulk-ops test; deploy `tenant-template-stack-basic` |

## 6. Rollback plan

1. **Flag first.** Most new behaviour is behind a switch in §5. Turning a switch off is the first
   rollback, and the fastest, since it is one stack deploy.
2. **Code rollback = redeploy the current `main` sha at rollback time**, through `scripts/deploy.sh`.
   Never redeploy a branch head. `main` == prod after every merged deploy PR, so this returns to the
   last validated state.
3. **Order.** Roll back in the reverse of the deploy order. A route is removed (`shared-infra-stack`)
   before its handler (`tenant-template-stack-basic`). For Sprint H, analytics goes first, then
   shared-infra.
4. **Data.** Ledger rows are never edited; a correction is a compensating entry. New fields ship with
   read defaults (for example `amountCredited` reads 0), so older code reads newer rows. A rollback
   needs no data migration. Run the reconciliation script for the tenant after any rollback.
5. **Shared packages.** A published `@aibrains/shared-types` / `@aibrains/pdf-renderer` version cannot
   be withdrawn. Roll back by pinning consumers to the previous version.
6. **Triggers.** Any of these starts a rollback discussion with the owner:
   - a reconciliation check that was 0 becomes non-zero;
   - a `FinanceDomainError` or 5xx spike after a deploy (FIN-9.10 #861 runbook);
   - a statement shown to be wrong;
   - a FIN-10.3 check failing in production.
7. **Who.** The owner approves every production deploy and rollback (CLAUDE.md human gate). On-call
   follows [saraswati-oncall.md](saraswati-oncall.md).

## 7. Sign-off

Every row must be **done**, or **accepted-risk** with the owner's initials. The accepted-risk
candidates as written:
- S-05 (1.5b), deferred to a future release with the V1 mitigation;
- ledger immutability (2.8);
- integer-paisa storage (2.9, 3.2);
- a credit balance (3.4);
- F-02 while gateways are off (4.2);
- year-end (4.5).

| Item | Decision | Owner initials | Date |
|---|---|---|---|
| 1.5b S-05 deferred to a future release (refund requests unused in the UI; refunds audited) | ____ | ____ | ____ |
| 2.8 Ledger immutability by convention until #800 | ____ | ____ | ____ |
| 2.9 / 3.2 Two-decimal rupee storage | ____ | ____ | ____ |
| 3.4 No credit balance (D-1 deferred) | ____ | ____ | ____ |
| 4.2 F-02 open while online gateways stay off | ____ | ____ | ____ |
| 4.3 CI restored, or local-gate evidence accepted | ____ | ____ | ____ |
| 4.4 Reconciliation zero for ____ days on internal-dev | ____ | ____ | ____ |
| 4.5 Term rehearsal on internal-dev (INDEX entry date ____) | ____ | ____ | ____ |
| 4.5 Accountant sign-off ([review](finance-accountant-review.md)) | ____ | ____ | ____ |
| 4.5 Year-end not rehearsed (no period close in V1) | ____ | ____ | ____ |
| FIN-10.3 security verification report attached | ____ | ____ | ____ |
| Kill-switch live values confirmed (§5) | ____ | ____ | ____ |
| **Go-live approved** | ____ | ____ | ____ |
