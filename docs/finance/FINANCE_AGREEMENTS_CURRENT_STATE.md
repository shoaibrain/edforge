# Family Financial Agreements — current state

**Spike:** issue #893 (child of #555). **Investigation only; no code changed.**
**Companions:** [audit](FINANCE_AGREEMENTS_AUDIT.md) · [billing rules](FINANCE_AGREEMENTS_BILLING_RULES.md) ·
[test matrix](FINANCE_AGREEMENTS_TEST_MATRIX.md) · [UX review](FINANCE_AGREEMENTS_UX_REVIEW.md) ·
plan section "Sprint AG" in [the readiness plan](FINANCE_PRODUCTION_READINESS_PLAN.md).
Design history: [EPIC-FB](../family-billing/family-billing-agreements-epic.md) and its
[operator runbook](../family-billing/operator-runbook.md).

## 0. What was analysed

| Repo | Ref | Note |
|---|---|---|
| Backend | `main` at `fb88eefb` | All line references below are on this commit |
| Backend | PR #892 (`claude/fin-s11-phase2-be`) | Adds `search` (student name/number) to `GET …/agreements`, and fills pages to `limit` (`queryGSIMatches`). **No change to pricing, lifecycle or versioning** |
| Frontend | `main` at `b88d53e9` | |
| Frontend | PR edforge-saas-frontend#497 | Agreements table uses the server search; the KPI tiles are still computed from the loaded rows. **No change to agreement semantics** |

Runtime evidence:
- A throwaway repro ran the real `AgreementsService`, `AgreementResolverService`, `InvoicesService`,
  `FeeStructuresService` and `StudentAccountsService` against DynamoDB Local. It called `assertBooks()` after
  every money step. Scenarios S1–S6 are in the [audit](FINANCE_AGREEMENTS_AUDIT.md#3-local-reproduction); the
  code is not committed.
- The three owner screenshots: the internal-dev list, the internal-dev detail and the pilot list.
- No AWS or API call was made. Live read-only checks are listed for the Deployer in
  [the audit §6](FINANCE_AGREEMENTS_AUDIT.md#6-read-only-live-checks-for-the-deployer-internal-dev-only).

## 1. What an agreement is, financially

An agreement is a **negotiated price list** for named students, covering named fee types, over a term. It is
**not** a receivable, a discount rule or a posting.

| Concept | Where it lives | Moves the student balance? |
|---|---|---|
| Agreement (contractual terms) | `AGREEMENT#{schoolId}#{agreementId}` row | **No.** Create, activate, edit, version and cancel write only agreement, pointer and lock rows. Repro S1 shows zero billing accounts after activation |
| Invoice priced by the agreement | `INVOICE#…` with `feeOverrideMode: 'agreement'`, `agreementId`, `agreementVersion`, `agreementChainId` and agreement lines | **No while it is a draft.** `generate()` always saves a draft (`invoices.service.ts:2367`) |
| Receivable | Ledger debit plus the account update, written when the invoice is issued (`issueDraft`, `invoices.service.ts:3794`) | **Yes, when issued.** This matches the pilot's rule: activation does not change the balance; issuing the agreement-based invoice does |
| Payment, receipt, statement | Unchanged by agreements. Payments apply to invoices. The FB-4 family payment splits one payment over many invoices | Yes (payments) |

The terms come in two types (`billing-agreement.schema.ts:83-137`):
- **`fixed_total`:** a family total split into one allocation per student. Each allocation must equal the
  student's share, and the shares must sum to the total.
- **`per_student`:** one line per (student, fee type). Every pair in students × covered fee types must have a
  line.

Owner decision 2026-07-05 (epic, deviation 9) sets the billing basis:
- Amounts are **per-term totals**, billed **once per term per student per version chain**.
- `billingFrequency` is descriptive only. Instalments are partial payments against that one invoice.
- Agreement lines carry 0% tax (D-8, [finance-policy-v1](decisions/finance-policy-v1.md)).

## 2. Data model (finance table, no new GSI)

| Row | Key | Purpose |
|---|---|---|
| Agreement | SK `AGREEMENT#{schoolId}#{agreementId}`; GSI1 `TENANT#…#SCHOOL#…` / `AGREEMENT#{status}#{effectiveFrom}` | Terms, status, `version`, `versionParentId`, `approvedBy`, `statusHistory`, payer snapshot, optional `familyId` (`billing-agreement.entity.ts:48-77`) |
| Member pointer | SK `AGREEMENT_MEMBER#{schoolId}#{studentId}#{agreementId}`; GSI2 `TENANT#…#STUDENT#…` / `AGREEMENT#{status}#{effectiveTo}` | "Agreement for student". The resolver re-hydrates the agreement and never trusts the pointer alone |
| Activation lock | SK `AGREEMENT_ACTIVE_LOCK#{schoolId}#{studentId}`, TTL = effectiveTo + 30 days | At most **one active agreement per student per school**, whatever the window or fee types |
| Term lock | SK `AGREEMENT_TERM_LOCK#{schoolId}#{studentId}#{agreementChainId}` | Written in the same transaction as an agreement-priced invoice. Makes "once per term per chain" atomic (BH-1.1). Deleted when that invoice is cancelled or written off |

`effectiveFrom` and `effectiveTo` are stored as AD `YYYY-MM-DD`. BS is display-only. The only date validation
is `dateSchema` (`packages/shared-types/src/schemas/common.ts:90-102`): format, parseable, year 1900–2100,
and `from < to`.

## 3. Lifecycle

`draft → active → cancelled | superseded`. `expired` is never stored: the mapper shows an active row past
`effectiveTo` as expired (`billing-agreement.mapper.ts:18-21`).

| Step | Implementation | Validation | Data written |
|---|---|---|---|
| Create (draft) | `agreements.service.ts:236` | School exists. Currency equals the tenant currency. Term invariants. Each student is known at the school (academics lookup with `schoolId`). Optional family membership. Advisory window overlap (`:1084`) | Agreement row + one pointer per student, one transaction |
| Edit draft | `update()` (`:458`) | Body `version` must match. Invariants checked on the merged row | In place, `version + 1` |
| Activate ("approval") | `activate()` (`:667`) | Version match. Invariants re-checked. Term not already ended. Enrolment re-checked. **Open issued, part-paid or overdue standard invoices** for covered fee types in the term → 409 `CONFLICTING_OPEN_INVOICES`, unless acknowledged (`:702`). Drafts are not checked (`:212`) | Row `version + 1`, `approvedBy` = the activating user (`:730-731`), pointers, per-student activation locks. **No posting** |
| Non-financial edit of an active agreement (title, payer, notes, family) | `update()` | — | In place, **`version + 1`** (`:931`) |
| Financial edit of an active agreement (`FINANCIAL_FIELDS`, `:188`) | `versionActiveAgreement()` | Invariants, enrolment. **No conflict check and no re-approval**. The new row inherits the old `approvedBy` | New agreement row (new id, `version + 1`, `versionParentId` = chain root). Old row → `superseded`, version unchanged. Pointers and locks re-targeted |
| Cancel | `cancel()` | Version match; legal transition | Row `cancelled`, `version + 1`, history with reason. Activation locks freed. **Issued invoices are not touched** |

What `version` means:
- `version` is the **optimistic-concurrency counter**. Every write bumps it. It is not a terms revision.
- Draft v1 → activate gives **v2**, and the versions endpoint returns **one row**. This explains the
  internal-dev example: "Version 2", one item in Versions (screenshot 2, repro S1).
- A cancelled agreement shows v3 (draft 1 → active 2 → cancelled 3).
- The versions endpoint lists the **chain of agreement rows** (`getVersionHistory`, `:809`). In-place bumps
  are not snapshots.
- Financial terms of a given `agreementId` never change after activation. So **`agreementId` identifies the
  priced terms**. The `agreementVersion` stamped on an invoice can stop matching every stored row after a
  title edit (repro S3: the invoice pins v2, the only row is v3).

Audit:
- Agreement events go to `AuditLoggerService`, which writes CloudWatch lines (`AGREEMENT_CREATED`,
  `…UPDATED`, `…ACTIVATED`, `…VERSIONED`, `…CANCELLED`).
- They are **not** durable, queryable `FinanceAuditService` rows. Only `finance.agreement.bypassed` is.
- EventBridge events are published, fire-and-forget.

## 4. Applicability and billing

Every generation path calls one hook, `planAgreementPricing` (`invoices.service.ts:934`):

| Path | Entry | Uses the hook |
|---|---|---|
| Manual single invoice | `generate()` → `planInvoice()` (`:1794`) | yes |
| Single preview | `previewInvoice()` → `planInvoice('preview')` | yes; the conflict becomes a blocker |
| Bulk preview | `bulkPreview()` (`:4692`) | yes (`billingSource`, `agreementAmount`, `agreementBlocked`) |
| Bulk generation (SQS worker) | `generateForBulkWorker()` (`:5459`) | yes; `AGREEMENT_ACTIVE` → skip `agreement_blocked` |
| Enrollment webhook | `generate()` with `enrollmentId`, `autoIssue` | yes; the duplicate-period guards are skipped, the agreement guard is not |
| Scheduled "recurring billing" | `recurring-billing.service.ts` | **does not create invoices**; it only reports pending periods |
| Issuing a draft | `issueDraft()` | **does not re-check agreements**; the draft's lines are posted as they are |

The rule, in order:
1. If `BILLING_AGREEMENTS_ENABLED` is `false`, use standard pricing.
2. Billing date **D = `dto.issuedDate` or today in UTC** (`:1904`, `:5508`). It is not the billing period,
   and not the school-local day.
3. The resolver (`agreement-resolver.service.ts:66-153`) runs a GSI2 query with
   `sk >= AGREEMENT#active#{D}`. It then hydrates the row and requires all of the following:
   - status `active`;
   - same school;
   - `effectiveFrom ≤ D ≤ effectiveTo`;
   - the student is a member.

   If more than one agreement matches, it picks the earliest `effectiveFrom` and logs a WARN.
4. If `overrideAgreement` is true (`billing:manage`), use standard fees, emit a durable bypass audit row, and
   **skip the period and annual duplicate guards** (`:1949`, `:1979`).
5. Split the requested fee structures by `feeType ∈ coveredFeeTypes`. If none are covered, use standard
   pricing with no agreement fields.
6. Once-per-term guard (`:1003`). Any live (not cancelled, not written off) invoice of the same chain for this
   student → **409 `AGREEMENT_ACTIVE` for the whole request**, including uncovered fees.
7. Suppress the covered structures and add replacement lines (`agreementReplacementLines`, `:436`):
   - `fixed_total`: **one line at the full allocation**, however many covered types were requested;
   - `per_student`: one line per matching (student, feeType).

   Lines carry `agreementId`, `agreementVersion` and `suppressedFeeStructureIds`, with 0 tax and 0 discount.
   Uncovered fees bill normally on the same invoice. Sibling rules never touch agreement lines.
8. The invoice header gets `feeOverrideMode: 'agreement'`, `agreementId`, `agreementVersion` and
   `agreementChainId` (`:2389-2395`). The term lock goes in the same transaction (`:1612`).

## 5. Student account, invoice and reporting surfaces

| Surface | Agreement information today |
|---|---|
| Student account page (FE `routes/billing/accounts/$studentId.tsx` → `components/billing/student-account/*`) | **None.** No component, hook or API call mentions agreements |
| `GET /finance/students/{studentId}/agreements` | Exists, registered in API Gateway, needs `billing:manage`. **No frontend caller** |
| Single-invoice generator (`OneStudent.tsx`) | Per-fee "covered by agreement" badge (`getBillableFees`, `invoices.service.ts:2545-2604`). A 409 dialog offers an override |
| Invoice detail | Provenance card: "via agreement {title} v{n}", using the agreement's **current** title. No link to the agreement |
| Invoice list | `billingSource=agreement` filter on the API |
| Dashboard | `agreementCoverage`: distinct students on **date-valid active** agreements (`dashboard.service.ts:463`) |
| Agreements list (FE) | KPI "Students covered" = distinct student ids across **loaded rows of any status** (`routes/billing/agreements/index.tsx:75-82`) |
| Agreement detail (FE) | Students as truncated UUIDs, with no names and no links. No related invoices. No edit or amend UI (no PATCH caller) |
| Statement, receipt | Unchanged. Agreement lines appear as invoice lines ("… (family agreement)") |

## 6. Identity and relationships

- **Payer:** a free-text snapshot (`name`, optional `phone` ≤ 20 chars, optional `email`). It has no link to a
  guardian or user.
- **`familyId`:** optional. It is checked against academics family membership at create and edit. It is not
  re-checked at activation, although the epic design (§3.2) says it should be.
- The internal-dev examples differ legitimately. The cancelled FB-drill agreement was created from a family;
  the active example is standalone. Both are valid.
- **Students:** each must be known at the school at create, edit and activate. The academics lookup honours
  `schoolId` (FIN-1.15). At billing, `generate()` refuses a student who is not at the school (F-19).
- **School isolation:** the school id is in the row SK, and the resolver filters pointers by school. A
  student's agreement at school X never prices at school Y.
- **Authorization:** every route needs `billing:manage` (FB-2.0b). Writes also pass `FinanceStaffGuard`.
  The Accountant and Principal roles have it; the Vice-Principal does not.

## 7. Existing tests

- Unit (mocked):
  - `agreements.service.spec.ts`, `agreement-resolver.service.spec.ts`, `agreements.controller.spec.ts`;
  - `invoices.service.agreement.spec.ts`, which includes the FIN-2.24 spike and the `it.failing` for #753;
  - `invoices.service.bulkPreviewAgreement.spec.ts`, `…golden.spec.ts`, `…flag-off.spec.ts`;
  - `enrollment-billing.service.agreement.spec.ts`.
- DynamoDB Local: `finance-agreements.integration.spec.ts` covers the **lifecycle and locks only**. No
  integration test generates an agreement-priced invoice or calls `assertBooks()` around one. This spike's
  repro is the first.
- FIN-2.24 (#615, closed) was executed **at unit level**, and confirmed U-7. Its follow-up #753 is open.
